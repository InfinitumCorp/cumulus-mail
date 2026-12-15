#!/usr/bin/env node
/**
 * Local IMAP bridge. Listens on 127.0.0.1 only.
 *
 *   MAIL_BRIDGE_PASSWORD=... MAIL_BRIDGE_TOKEN=cmb_... node bridge/cumulus-bridge.mjs
 *
 * MAIL_BRIDGE_URL picks the server (default https://mail.cumuluscloud.app).
 * MAIL_BRIDGE_PASSWORD_COMMAND and MAIL_BRIDGE_TOKEN_COMMAND read either secret from a command instead,
 * such as the system keychain's (docs/imap-bridge.md).
 *
 * The password is the one Thunderbird uses against localhost. The token is an
 * app password from the account dialog. The mailbox key never leaves the browser.
 * MAIL_BRIDGE_TLS_CERT and MAIL_BRIDGE_TLS_KEY (PEM file paths, both or neither) turn on
 * STARTTLS, and then LOGIN is refused until the client has used it. MAIL_BRIDGE_TLS_DIR instead names a
 * folder where the bridge makes its own certificate on first start and reuses it after.
 * SMTP submission is not opened: sending stays in the web app, which can seal mail.
 *
 * Plain JavaScript (types in JSDoc): Node runs .mjs as JavaScript, so TypeScript syntax here is a
 * SyntaxError. The imported .ts module is loaded with Node's built-in type stripping (Node 22.18+ / 23.6+).
 */
import { readFileSync } from "node:fs";
import { bridgeCertificate } from "../src/lib/mail/bridge/cert.ts";
import { bridgeServer, createBridgeMailbox } from "../src/lib/mail/bridge/client.ts";
import { assertLoopback } from "../src/lib/mail/bridge/imap-core.ts";
import { createLocalImapServer } from "../src/lib/mail/bridge/local-server.ts";
import { bridgeSecret } from "../src/lib/mail/bridge/secrets.ts";

const host = process.env.MAIL_BRIDGE_BIND || "127.0.0.1";
const port = Number(process.env.MAIL_BRIDGE_IMAP_PORT || 1143);
assertLoopback(host);

/** @param {string} name */
function secret(name) {
  try {
    return bridgeSecret(process.env, name);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

const password = secret("MAIL_BRIDGE_PASSWORD");
if (password.length < 8) {
  console.error("Set MAIL_BRIDGE_PASSWORD to at least 8 characters.");
  process.exit(1);
}

const token = secret("MAIL_BRIDGE_TOKEN");
if (!token.startsWith("cmb_")) {
  console.error("Set MAIL_BRIDGE_TOKEN to an app password (cmb_...).");
  process.exit(1);
}

const mailbox = createBridgeMailbox({ server: bridgeServer(process.env.MAIL_BRIDGE_URL), token });
let certFile = process.env.MAIL_BRIDGE_TLS_CERT || "";
let keyFile = process.env.MAIL_BRIDGE_TLS_KEY || "";
if (!certFile !== !keyFile) {
  console.error("Set both MAIL_BRIDGE_TLS_CERT and MAIL_BRIDGE_TLS_KEY, or neither.");
  process.exit(1);
}

const tlsDir = process.env.MAIL_BRIDGE_TLS_DIR || "";
if (tlsDir) {
  if (certFile) {
    console.error("Set MAIL_BRIDGE_TLS_DIR or MAIL_BRIDGE_TLS_CERT and MAIL_BRIDGE_TLS_KEY, not both.");
    process.exit(1);
  }
  try {
    const made = bridgeCertificate(tlsDir);
    ({ certFile, keyFile } = made);
    if (made.created) console.log(`Made a new certificate. Trust it in your mail client: ${certFile}`);
    console.log(`Certificate SHA-256 fingerprint: ${made.fingerprint}`);
    if (made.expires.getTime() < Date.now()) {
      console.error(`The certificate has expired. Move the two .pem files out of ${tlsDir} to make a new pair.`);
    }
  } catch (error) {
    console.error(`IMAP bridge could not prepare a certificate: ${error.code ?? error.message}`);
    process.exit(1);
  }
}

let server;
try {
  const tls = certFile ? { cert: readFileSync(certFile), key: readFileSync(keyFile) } : undefined;
  server = createLocalImapServer(mailbox, password, { tls, report: (message) => console.error(message) });
} catch (error) {
  console.error(`IMAP bridge could not use the TLS certificate or key: ${error.code ?? "unreadable"}`);
  process.exit(1);
}
server.on("error", (error) => {
  console.error(`IMAP bridge could not listen on ${host}:${port}: ${error.message}`);
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`IMAP on ${host}:${port}${certFile ? " (STARTTLS required)" : ""}`);
});
