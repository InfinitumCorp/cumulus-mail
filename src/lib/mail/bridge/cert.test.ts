import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { bridgeCertificate } from "./cert.ts";

const root = mkdtempSync(path.join(tmpdir(), "bridge-cert-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("a certificate for this computer is made once and then reused", () => {
  const dir = path.join(root, "made", "once");
  const first = bridgeCertificate(dir);
  assert.equal(first.created, true);
  assert.deepEqual(readdirSync(dir).sort(), ["bridge-cert.pem", "bridge-key.pem"]);
  if (process.platform !== "win32") assert.equal(statSync(first.keyFile).mode & 0o777, 0o600);

  const pem = readFileSync(first.certFile);
  const certificate = new X509Certificate(pem);
  assert.equal(certificate.ca, false);
  assert.ok(certificate.checkPrivateKey(createPrivateKey(readFileSync(first.keyFile))));
  assert.equal(certificate.checkHost("localhost"), "localhost");
  assert.ok(certificate.checkIP("127.0.0.1") && certificate.checkIP("::1"));
  const days = (first.expires.getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 800 && days <= 825, String(days));
  assert.doesNotThrow(() => tls.createSecureContext({ cert: pem, key: readFileSync(first.keyFile), ca: pem }));

  const second = bridgeCertificate(dir);
  assert.deepEqual(second, { ...first, created: false });
  assert.deepEqual(readFileSync(second.certFile), pem);
});

test("half a pair is left alone and refused", () => {
  const dir = path.join(root, "half");
  const made = bridgeCertificate(dir);
  const key = readFileSync(made.keyFile);
  unlinkSync(made.certFile);
  assert.throws(() => bridgeCertificate(dir), /only one of/);
  assert.deepEqual(readFileSync(made.keyFile), key);
});

test("a missing OpenSSL is named and leaves nothing behind", () => {
  const dir = path.join(root, "no-openssl");
  assert.throws(() => bridgeCertificate(dir, path.join(root, "not-openssl")), /OpenSSL was not found/);
  assert.deepEqual(readdirSync(dir), []);
});

const program = fileURLToPath(new URL("../../../../bridge/cumulus-bridge.mjs", import.meta.url));
const nodeArgs = ["--experimental-strip-types", "--no-warnings", program];
// Nothing of the caller's environment: a real token there must not reach these runs.
const env = (more: Record<string, string>) => ({
  PATH: process.env.PATH ?? "",
  SystemRoot: process.env.SystemRoot ?? "",
  MAIL_BRIDGE_PASSWORD: "local password",
  MAIL_BRIDGE_TOKEN: "cmb_not-a-real-token",
  MAIL_BRIDGE_IMAP_PORT: "0",
  ...more,
});

test("the bridge program makes its certificate and requires STARTTLS", { timeout: 60_000 }, async (t) => {
  const dir = path.join(root, "program");
  const child = spawn(process.execPath, nodeArgs, { env: env({ MAIL_BRIDGE_TLS_DIR: dir }), stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let output = "";
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("STARTTLS required")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`bridge exited ${code}: ${output}`)));
  });
  assert.match(output, /Made a new certificate/);
  assert.ok(output.includes(bridgeCertificate(dir).fingerprint), output);
});

test("a certificate folder and certificate files together are refused", () => {
  const run = spawnSync(process.execPath, nodeArgs, {
    encoding: "utf8",
    timeout: 30_000,
    env: env({ MAIL_BRIDGE_TLS_DIR: path.join(root, "both"), MAIL_BRIDGE_TLS_CERT: "a.pem", MAIL_BRIDGE_TLS_KEY: "b.pem" }),
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /MAIL_BRIDGE_TLS_DIR or MAIL_BRIDGE_TLS_CERT and MAIL_BRIDGE_TLS_KEY, not both/);
});
