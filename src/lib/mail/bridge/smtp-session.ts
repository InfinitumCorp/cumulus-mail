/**
 * Local SMTP submission for the bridge (RFC 6409 subset). A desktop mail client sends to 127.0.0.1, the
 * bridge checks its own password and hands the message to the server's `/api/bridge/submit`, which files
 * it in Sent and sends it the way the web app does (submit.ts on the server).
 *
 * STARTTLS is required before AUTH (PLAIN or LOGIN with the bridge password), AUTH before MAIL. Failed
 * AUTHs count in the same LoginGuard as IMAP LOGIN. Commands run one at a time, in order.
 */
import { BridgeApiError, type BridgeApi } from "./client.ts";
import { LoginGuard, sameSecret } from "./imap-session.ts";
import type { Wire } from "./imap-connection.ts";

/** Longest command line accepted (RFC 5321 says 512; clients with long AUTH lines need more). */
export const MAX_LINE = 4096;
export const MAX_RECIPIENTS = 100;
export const DEFAULT_MAX_MESSAGE = 25 * 1024 * 1024;

export type SmtpOptions = {
  api: BridgeApi;
  password: string;
  guard: LoginGuard;
  /** The listener can run STARTTLS; when it can, AUTH waits for it. */
  tls: boolean;
  maxMessage?: number;
  host?: string;
};

const CRLF = "\r\n";

/** A binary string (one char per octet) to bytes. */
export function binaryToBytes(value: string): Uint8Array {
  const out = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) out[i] = value.charCodeAt(i) & 0xff;
  return out;
}

function base64Utf8(value: string): string | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** `<a@b>` (with optional ESMTP parameters after it) to the address, or null. `<>` gives "". */
export function pathAddress(rest: string): { address: string; params: string } | null {
  const match = /^\s*<([^<>\s]*)>\s*(.*)$/.exec(rest);
  if (!match) return null;
  const address = match[1]!;
  if (address && !/^[^\s@<>()",;:]+@[^\s@<>()",;:]+$/.test(address)) return null;
  return { address, params: match[2] ?? "" };
}

/** An SMTP reply for a server answer that was not OK. */
export function replyForError(error: unknown): string {
  if (!(error instanceof BridgeApiError)) return "451 4.3.0 The mail server could not be reached; try again later";
  const { status, code } = error;
  if (status === 401) return "535 5.7.8 The app password was refused by the server; make a new one in the web app";
  if (code === "submit_off" || code === "not_allowed") return "554 5.7.1 Sending through the bridge is off on this server; send from the web app";
  if (code === "forbidden" || status === 403 && !code) return "554 5.7.1 This app password cannot send; make one with write access";
  if (code === "not_own_address") return "553 5.7.1 From must be one of your own Cumulus addresses";
  if (code === "bcc_unsupported") return "554 5.7.1 Bcc is not supported through the bridge; send it from the web app";
  if (code === "bad_recipients") return "554 5.5.4 The recipients must be exactly the To and Cc addresses";
  if (code === "bad_message") return "554 5.6.0 The message could not be read";
  if (code === "too_large" || status === 413) return "552 5.3.4 Message too large";
  if (code === "mailbox_full" || status === 507) return "452 4.2.2 Your mailbox is full, so the sent copy cannot be kept";
  if (status === 429) return "451 4.7.0 Sending too fast; try again in a minute";
  if (status === 404) return "554 5.7.1 The bridge is off on this server";
  return "451 4.3.0 The mail server could not take the message; try again later";
}

type Auth = { kind: "plain" } | { kind: "login-user" } | { kind: "login-pass" };

/** Serve one SMTP connection. Returns the function to feed received octets (binary string) into. */
export function serveSmtp(options: SmtpOptions, wire: Wire): (chunk: string) => void {
  const host = options.host ?? "localhost";
  const max = options.maxMessage ?? DEFAULT_MAX_MESSAGE;
  let secure = false;
  let helo = false;
  let authed = false;
  let failures = 0;
  let closed = false;
  let auth: Auth | null = null;
  let mail: { from: string } | null = null;
  let rcpts: string[] = [];
  // DATA mode: collected octets, and whether the message already went over the cap.
  let data: { parts: string[]; size: number; over: boolean } | null = null;
  let buffer = "";
  let queue = Promise.resolve();
  let epoch = 0;

  const say = (...lines: string[]) => {
    if (!closed) wire.write(lines.map((line) => line + CRLF).join(""));
  };
  const close = (...lines: string[]) => {
    say(...lines);
    closed = true;
    wire.end();
  };
  const reset = () => {
    mail = null;
    rcpts = [];
    data = null;
  };

  const checkPassword = (offered: string): string => {
    if (options.guard.blocked()) return "454 4.7.0 Too many failed logins; wait a minute";
    if (failures >= 5 || !sameSecret(offered, options.password)) {
      failures += 1;
      options.guard.failed();
      return "535 5.7.8 Wrong bridge password";
    }
    authed = true;
    return "235 2.7.0 Authentication successful";
  };

  const ehlo = (): string[] => {
    const lines = [host, `SIZE ${max}`, "8BITMIME", "ENHANCEDSTATUSCODES"];
    if (options.tls && !secure) lines.push("STARTTLS");
    else if (!authed) lines.push("AUTH PLAIN LOGIN");
    lines.push("HELP");
    return lines.map((line, i) => `250${i === lines.length - 1 ? " " : "-"}${line}`);
  };

  const finishData = async () => {
    const current = data!;
    const recipients = rcpts;
    reset();
    if (current.over) return say("552 5.3.4 Message too large");
    if (!options.api.submit) return say("554 5.7.1 Sending is not available in this bridge");
    try {
      const answer = await options.api.submit(binaryToBytes(current.parts.join("")), recipients);
      say(`250 2.0.0 OK ${answer.duplicate ? "already sent" : "queued"} as ${answer.messageId}`);
    } catch (error) {
      if (error instanceof BridgeApiError && error.status === 401) return close(replyForError(error));
      say(replyForError(error));
    }
  };

  const command = async (line: string): Promise<void> => {
    if (auth) {
      const step = auth;
      auth = null;
      if (line.trim() === "*") return say("501 5.7.0 Authentication cancelled");
      const decoded = base64Utf8(line.trim());
      if (decoded === null) return say("501 5.5.2 Cannot decode response");
      if (step.kind === "login-user") {
        auth = { kind: "login-pass" };
        return say("334 UGFzc3dvcmQ6");
      }
      if (step.kind === "login-pass") return say(checkPassword(decoded));
      return say(checkPassword(decoded.split("\u0000")[2] ?? ""));
    }
    const match = /^([A-Za-z]{4,8})(?:\s+(.*))?$/.exec(line);
    const verb = match?.[1]?.toUpperCase() ?? "";
    const rest = match?.[2] ?? "";
    switch (verb) {
      case "EHLO":
        helo = true;
        reset();
        return say(...ehlo());
      case "HELO":
        helo = true;
        reset();
        return say(`250 ${host}`);
      case "STARTTLS":
        if (!options.tls || !wire.startTls) return say("502 5.5.1 STARTTLS not available");
        if (secure) return say("503 5.5.1 TLS already active");
        say("220 2.0.0 Ready to start TLS");
        // Octets sent before the handshake in plaintext must not run as commands (RFC 3207 §4.2).
        secure = true;
        helo = false;
        reset();
        buffer = "";
        epoch += 1;
        wire.startTls();
        return;
      case "AUTH": {
        if (!helo) return say("503 5.5.1 Send EHLO first");
        if (authed) return say("503 5.5.1 Already authenticated");
        if (options.tls && !secure) return say("530 5.7.0 Must issue a STARTTLS command first");
        const [mechanism = "", initial] = rest.trim().split(/\s+/);
        const mech = mechanism.toUpperCase();
        if (mech === "PLAIN") {
          if (initial === undefined) {
            auth = { kind: "plain" };
            return say("334 ");
          }
          const decoded = initial === "=" ? "" : base64Utf8(initial);
          if (decoded === null) return say("501 5.5.2 Cannot decode response");
          return say(checkPassword(decoded.split("\u0000")[2] ?? ""));
        }
        if (mech === "LOGIN") {
          if (initial !== undefined) {
            auth = { kind: "login-pass" };
            return say("334 UGFzc3dvcmQ6");
          }
          auth = { kind: "login-user" };
          return say("334 VXNlcm5hbWU6");
        }
        return say("504 5.5.4 Use AUTH PLAIN or AUTH LOGIN");
      }
      case "MAIL": {
        if (!authed) return say("530 5.7.0 Authentication required");
        if (mail) return say("503 5.5.1 Nested MAIL command");
        const path = /^FROM:(.*)$/i.exec(rest);
        const parsed = path ? pathAddress(path[1]!) : null;
        if (!parsed) return say("501 5.5.4 Syntax: MAIL FROM:<address>");
        const size = /(?:^|\s)SIZE=(\d+)/i.exec(parsed.params);
        if (size && Number(size[1]) > max) return say("552 5.3.4 Message too large");
        mail = { from: parsed.address };
        return say("250 2.1.0 OK");
      }
      case "RCPT": {
        if (!mail) return say("503 5.5.1 Need MAIL first");
        const path = /^TO:(.*)$/i.exec(rest);
        const parsed = path ? pathAddress(path[1]!) : null;
        if (!parsed || !parsed.address) return say("501 5.1.3 Syntax: RCPT TO:<address>");
        if (rcpts.length >= MAX_RECIPIENTS) return say("452 4.5.3 Too many recipients");
        rcpts.push(parsed.address);
        return say("250 2.1.5 OK");
      }
      case "DATA":
        if (!mail || rcpts.length === 0) return say("503 5.5.1 Need RCPT first");
        data = { parts: [], size: 0, over: false };
        return say("354 End data with <CR><LF>.<CR><LF>");
      case "RSET":
        reset();
        return say("250 2.0.0 OK");
      case "NOOP":
        return say("250 2.0.0 OK");
      case "VRFY":
        return say("252 2.5.0 Cannot verify; send the message");
      case "HELP":
        return say("214 2.0.0 EHLO STARTTLS AUTH MAIL RCPT DATA RSET NOOP QUIT");
      case "QUIT":
        return close("221 2.0.0 Bye");
      default:
        return say("502 5.5.2 Command not recognized");
    }
  };

  const takeData = (line: string): boolean => {
    // One line of the message, CRLF included. Returns true at the lone "." that ends it.
    const current = data!;
    if (line === ".\r\n" || line === ".\n") return true;
    const unstuffed = line.startsWith(".") ? line.slice(1) : line;
    current.size += unstuffed.length;
    if (current.size > max) {
      current.over = true;
      current.parts = [];
    } else current.parts.push(unstuffed);
    return false;
  };

  say(`220 ${host} Cumulus bridge ESMTP`);
  return (chunk) => {
    if (closed) return;
    buffer += chunk;
    const arrived = epoch;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl + 1);
      buffer = buffer.slice(nl + 1);
      if (data) {
        if (takeData(line)) queue = queue.then(() => (arrived === epoch ? finishData() : undefined));
        continue;
      }
      if (line.length > MAX_LINE) {
        queue = queue.then(() => close("500 5.5.6 Line too long"));
        return;
      }
      const text = line.replace(/\r?\n$/, "");
      queue = queue.then(() => (arrived === epoch && !closed ? command(text) : undefined));
    }
    if (data && buffer.length > max) {
      // A message line with no end yet, already past the cap: keep reading to the final ".", store nothing.
      data.over = true;
      data.parts = [];
      buffer = "";
    } else if (!data && buffer.length > MAX_LINE) {
      buffer = "";
      queue = queue.then(() => close("500 5.5.6 Line too long"));
    }
  };
}
