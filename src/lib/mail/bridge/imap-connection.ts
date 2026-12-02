/**
 * Framing for one bridge connection: collects a complete command from the octet stream, literals
 * included (`{n}` gets a `+` continuation, `{n+}` does not), runs it, and writes the answer. Commands run
 * one at a time, in order.
 */
import { BridgeApiError } from "./client.ts";
import { ImapSession } from "./imap-session.ts";

/** A command (literals included) larger than this closes the connection: a read-only client never needs it. */
export const MAX_COMMAND_OCTETS = 1024 * 1024;

export type Wire = {
  write(data: string): void;
  end(): void;
  /** Switch the connection to TLS (STARTTLS); received octets keep arriving through the same feed. */
  startTls?(): void;
};

export class CommandFramer {
  private buffer = "";
  private pending = "";
  private asked = false;
  private readonly onContinue: () => void;

  private readonly max: number;
  constructor(onContinue: () => void, max = MAX_COMMAND_OCTETS) {
    this.onContinue = onContinue;
    this.max = max;
  }

  /** Drop anything buffered (used when the connection switches to TLS). */
  reset(): void {
    this.buffer = "";
    this.pending = "";
    this.asked = false;
  }

  /** Octets in (as a binary string); complete commands out. Throws when a command grows past the cap. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const done: string[] = [];
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl + 1);
      const literal = /\{(\d{1,9})(\+?)\}\r?\n$/.exec(line);
      if (literal) {
        const size = Number(literal[1]);
        if (this.pending.length + line.length + size > this.max) throw new Error("command too large");
        if (this.buffer.length - line.length < size) {
          // Wait for the literal; ask for it once if the client waits for a continuation.
          if (!literal[2] && !this.asked) {
            this.asked = true;
            this.onContinue();
          }
          break;
        }
        this.asked = false;
        this.pending += line + this.buffer.slice(line.length, line.length + size);
        this.buffer = this.buffer.slice(line.length + size);
        continue;
      }
      this.pending += line.replace(/\r?\n$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      if (this.pending.length > this.max) throw new Error("command too large");
      done.push(this.pending);
      this.pending = "";
    }
    if (this.pending.length + this.buffer.length > this.max) throw new Error("command too large");
    return done;
  }
}

const CRLF = "\r\n";
const out = (lines: string[]) => lines.map((line) => line + CRLF).join("");

/** Serve one connection. Returns the function to feed received octets (binary string) into. */
export function serveConnection(session: ImapSession, wire: Wire, retryMs = 5000): (chunk: string) => void {
  let queue = Promise.resolve();
  let idle: { tag: string; controller: AbortController; loop: Promise<void> } | null = null;
  // Bumped when TLS starts: a command that arrived in plaintext before then is never run.
  let epoch = 0;
  const framer = new CommandFramer(() => wire.write(out(["+ Ready for literal"])), session.maxCommandOctets);
  wire.write(out([session.greeting()]));
  const step = async (command: string) => {
    if (session.closed) return;
    if (idle) {
      // The line after IDLE ends it: DONE, or anything else as a protocol error.
      const { tag, controller, loop } = idle;
      idle = null;
      controller.abort();
      await loop;
      const done = command.trim().toUpperCase() === "DONE";
      wire.write(out([done ? `${tag} OK IDLE terminated` : `${tag} BAD expected DONE`]));
      return;
    }
    const idleMatch = /^(\S+) IDLE$/i.exec(command.trim());
    if (idleMatch) {
      const tag = idleMatch[1]!;
      if (!session.canIdle()) {
        wire.write(out([`${tag} BAD select a mailbox first`]));
        return;
      }
      const controller = new AbortController();
      wire.write(out(["+ idling"]));
      idle = { tag, controller, loop: idleLoop(session, wire, controller.signal, retryMs) };
      return;
    }
    wire.write(out(await session.handle(command)));
    if (session.closed) wire.end();
    else if (session.wantsTls && wire.startTls) {
      // Octets the client sent after STARTTLS in plaintext must not run as commands (RFC 3501 §6.2.1).
      session.wantsTls = false;
      session.secure = true;
      framer.reset();
      epoch += 1;
      wire.startTls();
    }
  };
  return (chunk) => {
    let commands: string[];
    try {
      commands = framer.push(chunk);
    } catch {
      wire.write(out(["* BYE command too large"]));
      wire.end();
      return;
    }
    const arrived = epoch;
    for (const command of commands) {
      queue = queue.then(() => (arrived === epoch ? step(command) : undefined));
    }
  };
}

/** IDLE: long-poll the server until aborted, writing untagged updates as they come; back off on errors. */
async function idleLoop(session: ImapSession, wire: Wire, signal: AbortSignal, retryMs: number): Promise<void> {
  while (!signal.aborted) {
    try {
      const lines = await session.idleRound(signal);
      if (lines.length && !signal.aborted) wire.write(out(lines));
      if (session.closed) {
        wire.end();
        return;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof BridgeApiError && (error.status === 401 || error.status === 403)) {
        session.closed = true;
        wire.write(out(["* BYE the app password was refused by the server; make a new one in the web app"]));
        wire.end();
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryMs);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }
}
