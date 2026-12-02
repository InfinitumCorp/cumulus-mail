#!/usr/bin/env node
/**
 * Local IMAP bridge. Listens on 127.0.0.1 only and serves the mailbox read-only.
 *
 *   MAIL_BRIDGE_PASSWORD=... MAIL_BRIDGE_TOKEN=cmb_... MAIL_BRIDGE_SERVER=https://mail.cumuluscloud.app \
 *     node --experimental-strip-types bridge/cumulus-bridge.mjs
 *
 * The password is the one the mail client uses against localhost. The token is an app password from
 * the account dialog. The mailbox key never leaves the browser. In Russia use
 * MAIL_BRIDGE_SERVER=https://ru.mail.cumuluscloud.app.
 *
 * MAIL_BRIDGE_SMTP=on (with MAIL_BRIDGE_WRITE=on) also opens SMTP submission on 127.0.0.1:1025
 * (MAIL_BRIDGE_SMTP_PORT): STARTTLS, then AUTH PLAIN or LOGIN with the same bridge password. The server must
 * have MAIL_BRIDGE_SUBMIT=on. Mail sent this way is plain mail (no Bcc); the web app can still seal mail.
 *
 *   MAIL_BRIDGE_TOKEN=cmb_... node bridge/cumulus-bridge.mjs --save-token
 *
 * MAIL_BRIDGE_WRITE=on also lets mail clients MOVE messages between folders and APPEND sent copies to Sent,
 * for an app password made with write access (the server needs MAIL_BRIDGE_WRITE=on as well).
 *
 * stores the app password in the OS keychain (macOS Keychain, Windows DPAPI, Linux Secret Service); later
 * starts read it from there when MAIL_BRIDGE_TOKEN is not set.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { assertLoopback } from "../src/lib/mail/bridge/imap-core.ts";
import { httpBridgeApi } from "../src/lib/mail/bridge/client.ts";
import { ImapSession, LoginGuard } from "../src/lib/mail/bridge/imap-session.ts";
import { MessageCache } from "../src/lib/mail/bridge/imap-folder.ts";
import { serveConnection } from "../src/lib/mail/bridge/imap-connection.ts";
import { serveSmtp } from "../src/lib/mail/bridge/smtp-session.ts";
import { fingerprintOf, makeBridgeCertificate } from "../src/lib/mail/bridge/selfsigned.ts";
import { loadToken, saveToken } from "../src/lib/mail/bridge/keychain.ts";

const home = process.env.MAIL_BRIDGE_HOME || path.join(os.homedir(), ".cumulus-bridge");
if (process.argv.includes("--save-token")) {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    await saveToken(process.env.MAIL_BRIDGE_TOKEN || "", { home });
    console.log("App password saved in the system keychain. Start the bridge without MAIL_BRIDGE_TOKEN from now on.");
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const host = process.env.MAIL_BRIDGE_BIND || "127.0.0.1";
const port = Number(process.env.MAIL_BRIDGE_IMAP_PORT || 1143);
const password = process.env.MAIL_BRIDGE_PASSWORD || "";
const token = process.env.MAIL_BRIDGE_TOKEN || (await loadToken({ home })) || "";
const server = process.env.MAIL_BRIDGE_SERVER || "https://mail.cumuluscloud.app";
// MOVE and APPEND (to Sent) go to the server only when asked for; the token needs write access too.
const writes = (process.env.MAIL_BRIDGE_WRITE || "").trim().toLowerCase() === "on";
// SMTP submission is a write: it opens only with writes on, and the server decides whether it sends.
const smtp = writes && (process.env.MAIL_BRIDGE_SMTP || "").trim().toLowerCase() === "on";
const smtpPort = Number(process.env.MAIL_BRIDGE_SMTP_PORT || 1025);
assertLoopback(host);
if (password.length < 8) {
  console.error("Set MAIL_BRIDGE_PASSWORD to at least 8 characters.");
  process.exit(1);
}
if (!token.startsWith("cmb_")) {
  console.error("Set MAIL_BRIDGE_TOKEN to an app password (cmb_...) from the account dialog, or save one with --save-token.");
  process.exit(1);
}
const api = httpBridgeApi(server, token);
// One message cache for every connection: mail clients open several at once.
const cache = new MessageCache();
// Failed logins count across connections, so reconnecting does not reset a guessing run.
const guard = new LoginGuard();

// The bridge's own certificate, made once per install. STARTTLS is required before LOGIN.
const keyFile = path.join(home, "bridge-key.pem");
const certFile = path.join(home, "bridge-cert.pem");
if (!existsSync(keyFile) || !existsSync(certFile)) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const made = makeBridgeCertificate();
  writeFileSync(keyFile, made.keyPem, { mode: 0o600 });
  writeFileSync(certFile, made.certPem, { mode: 0o644 });
}
const key = readFileSync(keyFile, "utf8");
const cert = readFileSync(certFile, "utf8");
const secureContext = tls.createSecureContext({ key, cert, minVersion: "TLSv1.2" });

/** One local connection: octets go to `serve`'s feed, STARTTLS swaps the socket for TLS in place. */
function accept(socket, serve) {
  socket.setTimeout(30 * 60 * 1000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  let stream = socket;
  const onData = (chunk) => feed(chunk.toString("latin1"));
  const feed = serve({
    write: (data) => {
      if (!stream.destroyed) stream.write(Buffer.from(data, "latin1"));
    },
    end: () => stream.end(),
    startTls: () => {
      socket.removeListener("data", onData);
      const secure = new tls.TLSSocket(socket, { isServer: true, secureContext });
      secure.on("error", () => socket.destroy());
      secure.on("data", onData);
      stream = secure;
    },
  });
  socket.on("data", onData);
}

const listener = net.createServer((socket) =>
  accept(socket, (wire) => serveConnection(new ImapSession(api, password, { tls: true, cache, guard, writes }), wire)),
);
// Mail clients use a handful of connections; more than this is a runaway local process.
listener.maxConnections = 20;
listener.listen(port, host, () => {
  console.log(`IMAP on ${host}:${port}, mailbox at ${new URL(server).host} (${writes ? "MOVE and APPEND on" : "read-only"}, STARTTLS required)`);
  console.log(`Certificate SHA-256 ${fingerprintOf(cert)} (accept this one in the mail client)`);
});
if (smtp) {
  const submission = net.createServer((socket) => accept(socket, (wire) => serveSmtp({ api, password, guard, tls: true }, wire)));
  submission.maxConnections = 10;
  submission.listen(smtpPort, host, () => {
    console.log(`SMTP submission on ${host}:${smtpPort} (STARTTLS, then AUTH with the bridge password)`);
  });
}
