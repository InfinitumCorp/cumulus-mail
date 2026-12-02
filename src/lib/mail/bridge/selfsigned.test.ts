import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { test } from "node:test";
import { fingerprintOf, makeBridgeCertificate } from "./selfsigned.ts";

test("the bridge certificate is self-signed for localhost and 127.0.0.1 and verifies", () => {
  const now = new Date("2026-12-02T00:00:00Z");
  const made = makeBridgeCertificate(now, 30);
  const cert = new X509Certificate(made.certPem);
  assert.ok(cert.verify(cert.publicKey));
  assert.equal(cert.checkHost("localhost"), "localhost");
  assert.equal(cert.checkIP("127.0.0.1"), "127.0.0.1");
  assert.equal(cert.ca, false);
  assert.ok(new Date(cert.validFrom) < now && new Date(cert.validTo) > now);
  assert.match(made.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(fingerprintOf(made.certPem), made.fingerprint);
  assert.match(made.keyPem, /BEGIN PRIVATE KEY/);
});

test("dates past 2049 use GeneralizedTime", () => {
  const cert = new X509Certificate(makeBridgeCertificate(new Date("2049-12-30T00:00:00Z"), 10).certPem);
  assert.equal(new Date(cert.validTo).getUTCFullYear(), 2050);
});
