import { test } from "node:test";
import assert from "node:assert/strict";
import { generateDeviceKeys, openE2E, sealE2E, safetyNumber, type E2EEnvelope } from "./seal.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function devices() {
  return {
    alice: generateDeviceKeys("alice-phone"),
    bob: generateDeviceKeys("bob-laptop"),
    mallory: generateDeviceKeys("mallory-phone"),
  };
}

test("round trip: recipient device opens the message", () => {
  const d = devices();
  const env = sealE2E({
    messageId: "m1",
    plaintext: enc.encode("Subject and body, end to end"),
    sender: d.alice.privateKeys,
    recipients: [d.bob.publicKeys, d.alice.publicKeys],
  });
  assert.equal(dec.decode(openE2E(env, d.bob.privateKeys, d.alice.publicKeys)), "Subject and body, end to end");
  assert.equal(dec.decode(openE2E(env, d.alice.privateKeys, d.alice.publicKeys)), "Subject and body, end to end");
});

test("tampering with the content, a wrap or the signed header fails", () => {
  const d = devices();
  const env = sealE2E({
    messageId: "m2",
    plaintext: enc.encode("do not change me"),
    sender: d.alice.privateKeys,
    recipients: [d.bob.publicKeys],
  });
  const flip = (b64: string) => {
    const bytes = Buffer.from(b64, "base64");
    bytes[bytes.length - 1] ^= 0x01;
    return bytes.toString("base64");
  };
  const tamperedContent: E2EEnvelope = { ...env, content: flip(env.content) };
  assert.throws(() => openE2E(tamperedContent, d.bob.privateKeys, d.alice.publicKeys));
  const tamperedWrap: E2EEnvelope = { ...env, wraps: [{ ...env.wraps[0], wrapped: flip(env.wraps[0].wrapped) }] };
  assert.throws(() => openE2E(tamperedWrap, d.bob.privateKeys, d.alice.publicKeys));
  const retargeted: E2EEnvelope = { ...env, messageId: "m2-other" };
  assert.throws(() => openE2E(retargeted, d.bob.privateKeys, d.alice.publicKeys));
});

test("a wrong sender key fails the signature check", () => {
  const d = devices();
  const env = sealE2E({
    messageId: "m3",
    plaintext: enc.encode("signed by alice"),
    sender: d.alice.privateKeys,
    recipients: [d.bob.publicKeys],
  });
  assert.throws(() => openE2E(env, d.bob.privateKeys, d.mallory.publicKeys), /signature/);
});

test("a recipient not in the envelope cannot open it", () => {
  const d = devices();
  const env = sealE2E({
    messageId: "m4",
    plaintext: enc.encode("only bob"),
    sender: d.alice.privateKeys,
    recipients: [d.bob.publicKeys],
  });
  assert.throws(() => openE2E(env, d.mallory.privateKeys, d.alice.publicKeys), /no key wrapped/);
});

test("a wrong recipient private key cannot unwrap the message key", () => {
  const d = devices();
  const env = sealE2E({
    messageId: "m5",
    plaintext: enc.encode("bob's keys only"),
    sender: d.alice.privateKeys,
    recipients: [d.bob.publicKeys],
  });
  // Mallory reuses Bob's device id but holds her own private keys.
  const impostor = { ...d.mallory.privateKeys, deviceId: "bob-laptop" };
  assert.throws(() => openE2E(env, impostor, d.alice.publicKeys));
});

test("the envelope holds no plaintext and no private key material", () => {
  const d = devices();
  const secret = "PLAINTEXT-MARKER-7f3a";
  const env = sealE2E({
    messageId: "m6",
    plaintext: enc.encode(secret),
    sender: d.alice.privateKeys,
    recipients: [d.bob.publicKeys],
  });
  const wire = JSON.stringify(env);
  assert.equal(wire.includes(secret), false);
  assert.equal(wire.includes(d.alice.privateKeys.ed448), false);
  assert.equal(wire.includes(d.bob.privateKeys.mlkem), false);
});

test("nonces are fresh: the same plaintext seals differently each time", () => {
  const d = devices();
  const input = {
    messageId: "m7",
    plaintext: enc.encode("same text"),
    sender: d.alice.privateKeys,
    recipients: [d.bob.publicKeys],
  };
  const a = sealE2E(input);
  const b = sealE2E(input);
  assert.notEqual(a.content, b.content);
  assert.notEqual(a.wraps[0].wrapped, b.wraps[0].wrapped);
});

test("key rotation: a new device key set opens new mail, and the old one is no longer wrapped", () => {
  const d = devices();
  const bobNew = generateDeviceKeys("bob-laptop-2");
  const env = sealE2E({
    messageId: "m8",
    plaintext: enc.encode("after rotation"),
    sender: d.alice.privateKeys,
    recipients: [bobNew.publicKeys],
  });
  assert.equal(dec.decode(openE2E(env, bobNew.privateKeys, d.alice.publicKeys)), "after rotation");
  assert.throws(() => openE2E(env, d.bob.privateKeys, d.alice.publicKeys), /no key wrapped/);
});

test("safety number is stable per key set and differs between devices", () => {
  const d = devices();
  assert.equal(safetyNumber(d.bob.publicKeys), safetyNumber(d.bob.publicKeys));
  assert.notEqual(safetyNumber(d.bob.publicKeys), safetyNumber(d.alice.publicKeys));
  assert.match(safetyNumber(d.bob.publicKeys), /^([0-9a-f]{8} ){7}[0-9a-f]{8}$/);
});
