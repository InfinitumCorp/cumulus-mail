#!/usr/bin/env node
/**
 * Local IMAP bridge. Listens on 127.0.0.1 only and serves the mailbox read-only.
 *
 *   MAIL_BRIDGE_PASSWORD=... MAIL_BRIDGE_TOKEN=cmb_... MAIL_BRIDGE_SERVER=https://mail.cumuluscloud.app \
 *     node --experimental-strip-types bridge/cumulus-bridge.mjs
 *
 * The password is the one the mail client uses against localhost. The token is an app password from
 * the account dialog. The mailbox key never leaves the browser. SMTP submission is not opened: sending
 * stays in the web app, which can seal mail. In Russia use MAIL_BRIDGE_SERVER=https://ru.mail.cumuluscloud.app.
 */
import net from "node:net";
import { assertLoopback } from "../src/lib/mail/bridge/imap-core.ts";
import { httpBridgeApi } from "../src/lib/mail/bridge/client.ts";
import { ImapSession } from "../src/lib/mail/bridge/imap-session.ts";
import { serveConnection } from "../src/lib/mail/bridge/imap-connection.ts";

const host = process.env.MAIL_BRIDGE_BIND || "127.0.0.1";
const port = Number(process.env.MAIL_BRIDGE_IMAP_PORT || 1143);
const password = process.env.MAIL_BRIDGE_PASSWORD || "";
const token = process.env.MAIL_BRIDGE_TOKEN || "";
const server = process.env.MAIL_BRIDGE_SERVER || "https://mail.cumuluscloud.app";
assertLoopback(host);
if (password.length < 8) {
  console.error("Set MAIL_BRIDGE_PASSWORD to at least 8 characters.");
  process.exit(1);
}
if (!token.startsWith("cmb_")) {
  console.error("Set MAIL_BRIDGE_TOKEN to an app password (cmb_...) from the account dialog.");
  process.exit(1);
}
const api = httpBridgeApi(server, token);

const listener = net.createServer((socket) => {
  socket.setTimeout(30 * 60 * 1000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  const session = new ImapSession(api, password);
  const feed = serveConnection(session, {
    write: (data) => {
      if (!socket.destroyed) socket.write(Buffer.from(data, "latin1"));
    },
    end: () => socket.end(),
  });
  socket.on("data", (chunk) => feed(chunk.toString("latin1")));
});
listener.listen(port, host, () => {
  console.log(`IMAP on ${host}:${port}, mailbox at ${new URL(server).host} (read-only)`);
});
