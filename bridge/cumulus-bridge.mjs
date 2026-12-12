#!/usr/bin/env node
/**
 * Local IMAP bridge. Listens on 127.0.0.1 only.
 *
 *   MAIL_BRIDGE_PASSWORD=... MAIL_BRIDGE_TOKEN=cmb_... node bridge/cumulus-bridge.mjs
 *
 * The password is the one Thunderbird uses against localhost. The token is an
 * app password from the account dialog. The mailbox key never leaves the browser.
 * SMTP submission is not opened: sending stays in the web app, which can seal mail.
 *
 * Plain JavaScript (types in JSDoc): Node runs .mjs as JavaScript, so TypeScript syntax here is a
 * SyntaxError. The imported .ts module is loaded with Node's built-in type stripping (Node 22.18+ / 23.6+).
 */
import net from "node:net";
import { assertLoopback, imapStep } from "../src/lib/mail/bridge/imap-core.ts";

/** An IMAP command line longer than this closes the connection instead of growing the buffer forever. */
const MAX_LINE = 64 * 1024;
/** RFC 3501 §5.4: an idle client may be dropped after at least 30 minutes without a command. */
const IDLE_MS = 30 * 60 * 1000;
/** Mail clients open a handful of connections; anything far beyond that is a runaway local program. */
const MAX_CONNECTIONS = 20;

const host = process.env.MAIL_BRIDGE_BIND || "127.0.0.1";
const port = Number(process.env.MAIL_BRIDGE_IMAP_PORT || 1143);
const password = process.env.MAIL_BRIDGE_PASSWORD || "";
assertLoopback(host);
if (password.length < 8) {
  console.error("Set MAIL_BRIDGE_PASSWORD to at least 8 characters.");
  process.exit(1);
}

/** @type {import("../src/lib/mail/bridge/imap-core.ts").BridgeFolder[]} */
const folders = [{ name: "INBOX", messages: [] }];
const server = net.createServer((socket) => {
  /** @type {import("../src/lib/mail/bridge/imap-core.ts").ImapSession} */
  const session = { authed: false, folder: null };
  // A client that resets the connection must not take the whole bridge down (unhandled 'error').
  socket.on("error", () => socket.destroy());
  socket.setTimeout(IDLE_MS, () => socket.end("* BYE idle timeout\r\n"));
  socket.write("* OK Cumulus Mail bridge\r\n");
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      for (const reply of imapStep(session, line, password, folders)) socket.write(`${reply}\r\n`);
      // LOGOUT or too many wrong passwords: imapStep marks the session closed, so hang up.
      if (session.closed) {
        socket.end();
        buffer = "";
        return;
      }
      nl = buffer.indexOf("\n");
    }
    if (buffer.length > MAX_LINE) {
      socket.end("* BYE line too long\r\n");
      buffer = "";
    }
  });
});
server.maxConnections = MAX_CONNECTIONS;
server.on("error", (error) => {
  console.error(`IMAP bridge could not listen on ${host}:${port}: ${error.message}`);
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`IMAP on ${host}:${port}`);
});
