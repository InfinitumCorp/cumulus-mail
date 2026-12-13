#!/usr/bin/env node
/**
 * Local IMAP bridge. Listens on 127.0.0.1 only.
 *
 *   MAIL_BRIDGE_PASSWORD=... MAIL_BRIDGE_TOKEN=cmb_... node bridge/cumulus-bridge.mjs
 *
 * MAIL_BRIDGE_URL picks the server (default https://mail.cumuluscloud.app).
 *
 * The password is the one Thunderbird uses against localhost. The token is an
 * app password from the account dialog. The mailbox key never leaves the browser.
 * SMTP submission is not opened: sending stays in the web app, which can seal mail.
 *
 * Plain JavaScript (types in JSDoc): Node runs .mjs as JavaScript, so TypeScript syntax here is a
 * SyntaxError. The imported .ts module is loaded with Node's built-in type stripping (Node 22.18+ / 23.6+).
 */
import { bridgeServer, createBridgeMailbox } from "../src/lib/mail/bridge/client.ts";
import { assertLoopback } from "../src/lib/mail/bridge/imap-core.ts";
import { createLocalImapServer } from "../src/lib/mail/bridge/local-server.ts";

const host = process.env.MAIL_BRIDGE_BIND || "127.0.0.1";
const port = Number(process.env.MAIL_BRIDGE_IMAP_PORT || 1143);
const password = process.env.MAIL_BRIDGE_PASSWORD || "";
assertLoopback(host);
if (password.length < 8) {
  console.error("Set MAIL_BRIDGE_PASSWORD to at least 8 characters.");
  process.exit(1);
}

const token = process.env.MAIL_BRIDGE_TOKEN || "";
if (!token.startsWith("cmb_")) {
  console.error("Set MAIL_BRIDGE_TOKEN to an app password (cmb_...).");
  process.exit(1);
}

const mailbox = createBridgeMailbox({ server: bridgeServer(process.env.MAIL_BRIDGE_URL), token });
const server = createLocalImapServer(mailbox, password, { report: (message) => console.error(message) });
server.on("error", (error) => {
  console.error(`IMAP bridge could not listen on ${host}:${port}: ${error.message}`);
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`IMAP on ${host}:${port}`);
});
