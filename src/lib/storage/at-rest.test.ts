import assert from "node:assert/strict";
import { test } from "node:test";
import { CASCADE_HEADER, isCascadeValue } from "./cascade.ts";
import { cascadeMasterFromEnv, openAtRest, sealAtRest, upgradeAtRest } from "./at-rest.ts";
import { masterKeyFromEnv, openSeal, seal } from "./crypto.ts";
import { createSealedDriver, type StorageDriver } from "./index.ts";

const V1_KEY = new Uint8Array(32).fill(3);
const MASTER = new Uint8Array(64).fill(9);
const OTHER_MASTER = new Uint8Array(64).fill(10);
const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);

test("MAIL_ENC_KEY_512 must be exactly 64 bytes; unset means no v2 key", () => {
  assert.equal(cascadeMasterFromEnv({}), null);
  assert.equal(cascadeMasterFromEnv({ MAIL_ENC_KEY_512: "  " }), null);
  assert.equal(cascadeMasterFromEnv({ MAIL_ENC_KEY_512: "ab".repeat(64) })!.byteLength, 64);
  assert.equal(cascadeMasterFromEnv({ MAIL_ENC_KEY_512: Buffer.alloc(64, 1).toString("base64") })!.byteLength, 64);
  assert.throws(() => cascadeMasterFromEnv({ MAIL_ENC_KEY_512: "ab".repeat(32) }), /64 bytes/);
});

test("without a 512-bit key, writes stay v1 and still open", () => {
  const sealed = sealAtRest(V1_KEY, null, "ada", bytes("plain v1"));
  assert.equal(isCascadeValue(sealed), false);
  assert.equal(text(openAtRest(V1_KEY, null, "ada", sealed)), "plain v1");
});

test("with a 512-bit key, writes are v2 and round-trip", () => {
  const sealed = sealAtRest(V1_KEY, MASTER, "ada", bytes("cascade body"));
  assert.equal(isCascadeValue(sealed), true);
  assert.deepEqual(Array.from(sealed.subarray(0, CASCADE_HEADER.byteLength)), Array.from(CASCADE_HEADER));
  assert.equal(text(openAtRest(V1_KEY, MASTER, "ada", sealed)), "cascade body");
});

test("a v2 value cannot be opened without the 512-bit key", () => {
  const sealed = sealAtRest(V1_KEY, MASTER, "ada", bytes("x"));
  assert.throws(() => openAtRest(V1_KEY, null, "ada", sealed), /MAIL_ENC_KEY_512 is not set/);
});

test("a v2 value fails under another key, tenant or purpose", () => {
  const sealed = sealAtRest(V1_KEY, MASTER, "ada", bytes("secret"));
  assert.throws(() => openAtRest(V1_KEY, OTHER_MASTER, "ada", sealed));
  assert.throws(() => openAtRest(V1_KEY, MASTER, "grace", sealed));
  assert.throws(() => openAtRest(V1_KEY, MASTER, "ada", sealed, "drive"));
});

test("a flipped bit in a v2 value fails authentication", () => {
  const sealed = sealAtRest(V1_KEY, MASTER, "ada", bytes("tamper check"));
  for (let i = CASCADE_HEADER.byteLength; i < sealed.byteLength; i += 5) {
    const copy = new Uint8Array(sealed);
    copy[i] ^= 0x80;
    assert.throws(() => openAtRest(V1_KEY, MASTER, "ada", copy));
  }
});

test("two seals of the same plaintext never share nonces or ciphertext", () => {
  const a = sealAtRest(V1_KEY, MASTER, "ada", bytes("same"));
  const b = sealAtRest(V1_KEY, MASTER, "ada", bytes("same"));
  const header = CASCADE_HEADER.byteLength;
  assert.notDeepEqual(Array.from(a.subarray(header, header + 24)), Array.from(b.subarray(header, header + 24)));
  assert.notDeepEqual(Array.from(a), Array.from(b));
});

test("migration: a v1 value upgrades to v2 with the same plaintext", () => {
  const v1 = seal(V1_KEY, "ada", bytes("legacy mail"));
  const v2 = upgradeAtRest(V1_KEY, MASTER, "ada", v1);
  assert.equal(isCascadeValue(v2), true);
  assert.equal(text(openAtRest(V1_KEY, MASTER, "ada", v2)), "legacy mail");
  assert.equal(text(openSeal(V1_KEY, "ada", v1)), "legacy mail", "the v1 original still opens");
  assert.equal(upgradeAtRest(V1_KEY, MASTER, "ada", v2), v2, "upgrading a v2 value is a no-op");
});

test("the sealed driver writes v2 and reads both formats", async () => {
  const stored = new Map<string, Uint8Array>();
  const inner: StorageDriver = {
    kind: "filesystem",
    async put(t, b, data) { stored.set(`${t}/${b}`, data); },
    async get(t, b) { return stored.get(`${t}/${b}`)!; },
    async delete(t, b) { stored.delete(`${t}/${b}`); },
    async probe() { return true; },
  };
  const driver = createSealedDriver(inner, V1_KEY, MASTER);
  const blob = "ab".repeat(16);
  await driver.put("ada", blob, bytes("stored"));
  assert.equal(isCascadeValue(stored.get(`ada/${blob}`)!), true);
  assert.equal(text(await driver.get("ada", blob)), "stored");

  const legacy = createSealedDriver(inner, V1_KEY, null);
  await legacy.put("ada", blob, bytes("legacy write"));
  assert.equal(isCascadeValue(stored.get(`ada/${blob}`)!), false);
  assert.equal(text(await driver.get("ada", blob)), "legacy write", "v2 reader opens a v1 blob");
});

test("the existing v1 key path still derives from MAIL_BLOB_KEY", () => {
  assert.equal(masterKeyFromEnv({ MAIL_BLOB_KEY: "cd".repeat(32) }).byteLength, 32);
});
