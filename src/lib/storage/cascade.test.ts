import assert from "node:assert/strict";
import { test } from "node:test";
import { CASCADE_HEADER, deriveCascadeKeys, isCascadeValue, openCascade, sealCascade } from "./cascade.ts";

const master = (fill: number) => new Uint8Array(64).fill(fill);
const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);
const CTX = "mail:user:ada:message:1";

test("round trip restores the plaintext, including empty input", () => {
  const sealed = sealCascade(master(7), CTX, bytes("hello cumulus"));
  assert.equal(text(openCascade(master(7), CTX, sealed)), "hello cumulus");
  assert.equal(openCascade(master(7), CTX, sealCascade(master(7), CTX, new Uint8Array(0))).byteLength, 0);
});

test("the value carries the version header", () => {
  const sealed = sealCascade(master(7), CTX, bytes("x"));
  assert.equal(isCascadeValue(sealed), true);
  assert.deepEqual(Array.from(sealed.subarray(0, CASCADE_HEADER.byteLength)), Array.from(CASCADE_HEADER));
  assert.equal(isCascadeValue(bytes("not one")), false);
});

test("a single flipped bit anywhere fails authentication", () => {
  const sealed = sealCascade(master(7), CTX, bytes("tamper me please"));
  for (let i = CASCADE_HEADER.byteLength; i < sealed.byteLength; i += 7) {
    const copy = new Uint8Array(sealed);
    copy[i] ^= 0x01;
    assert.throws(() => openCascade(master(7), CTX, copy));
  }
});

test("a truncated or header-damaged value is refused", () => {
  const sealed = sealCascade(master(7), CTX, bytes("abc"));
  assert.throws(() => openCascade(master(7), CTX, sealed.subarray(0, sealed.byteLength - 1)));
  const badHeader = new Uint8Array(sealed);
  badHeader[0] = 0x00;
  assert.throws(() => openCascade(master(7), CTX, badHeader));
});

test("a wrong master key cannot open the value", () => {
  const sealed = sealCascade(master(7), CTX, bytes("private"));
  assert.throws(() => openCascade(master(8), CTX, sealed));
});

test("a value cannot be moved to another user, org or object context", () => {
  const sealed = sealCascade(master(7), CTX, bytes("private"));
  assert.throws(() => openCascade(master(7), "mail:user:bob:message:1", sealed));
  assert.throws(() => openCascade(master(7), "drive:user:ada:message:1", sealed));
});

test("sub-keys differ per context and per layer", () => {
  const a = deriveCascadeKeys(master(7), CTX);
  const b = deriveCascadeKeys(master(7), "mail:user:ada:message:2");
  assert.notDeepEqual(Buffer.from(a.aes), Buffer.from(b.aes));
  assert.notDeepEqual(Buffer.from(a.aes), Buffer.from(a.chacha));
  assert.equal(a.aes.byteLength, 32);
  assert.equal(a.chacha.byteLength, 32);
});

test("keys must be 512-bit master material and a non-empty context", () => {
  assert.throws(() => deriveCascadeKeys(new Uint8Array(32), CTX), /64 bytes/);
  assert.throws(() => deriveCascadeKeys(master(7), ""), /context/);
});

test("nonces are unique across repeated seals of the same plaintext", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i += 1) {
    const sealed = sealCascade(master(7), CTX, bytes("same"));
    const nonces = Buffer.from(sealed.subarray(CASCADE_HEADER.byteLength, CASCADE_HEADER.byteLength + 24)).toString("hex");
    assert.equal(seen.has(nonces), false);
    seen.add(nonces);
  }
});

test("ciphertext does not contain the plaintext", () => {
  const secret = "very-secret-subject-line";
  const sealed = sealCascade(master(7), CTX, bytes(secret));
  assert.equal(Buffer.from(sealed).includes(Buffer.from(secret)), false);
});
