#!/usr/bin/env node
/**
 * Local IMAP bridge. Listens on 127.0.0.1 only.
 *
 *   MAIL_BRIDGE_PASSWORD=... MAIL_BRIDGE_TOKEN=cmb_... MAIL_BRIDGE_ORIGIN=https://mail.cumuluscloud.app \
 *     node bridge/cumulus-bridge.mjs
 *
 * With a token and an origin the bridge polls POST /api/bridge/sync for every system folder (Inbox, Sent,
 * Drafts, Archive, Trash and Quarantine as Junk) every 60 s (or as the server's Retry-After says) and
 * serves the UID lists it gets, with RFC 6154 special-use flags in LIST. Bodies (S4) are not served yet, so messages
 * show a placeholder subject. Without them the bridge serves an empty INBOX.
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
import { bridgeOrigin, initialFolderSyncs, pollAllFolders, validBridgeToken } from "../src/lib/mail/bridge/client-sync.ts";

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

/** How often the folders are polled when the server has nothing to say about it. */
const POLL_MS = 60 * 1000;
const token = process.env.MAIL_BRIDGE_TOKEN || "";
const originRaw = process.env.MAIL_BRIDGE_ORIGIN || "";
if (token || originRaw) {
  if (!validBridgeToken(token)) {
    console.error("MAIL_BRIDGE_TOKEN must be an app password (cmb_...) from the account dialog.");
    process.exit(1);
  }
  let origin = "";
  try {
    origin = bridgeOrigin(originRaw);
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exit(1);
  }
  let syncs = initialFolderSyncs();
  // Serve the system folders (empty) straight away; each poll swaps in what the server returned.
  folders.splice(0, folders.length, ...syncs.map((sync) => sync.folder));
  const tick = async () => {
    let wait = POLL_MS;
    try {
      const result = await pollAllFolders(syncs, { origin, token });
      syncs = result.states;
      // The IMAP core reads `folders` on every command, so swapping the entries in place is enough.
      folders.splice(0, folders.length, ...syncs.map((sync) => sync.folder));
      for (const { remote, error } of result.errors) console.error(`Sync ${remote}: ${error}`);
      if (result.retryAfterSeconds) wait = Math.max(wait, result.retryAfterSeconds * 1000);
    } catch (error) {
      console.error(`Sync: ${/** @type {Error} */ (error).message}`);
    }
    setTimeout(tick, wait).unref();
  };
  void tick();
}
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
