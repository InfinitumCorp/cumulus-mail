/**
 * "cumulus-enc-v2": 512-bit at-rest protection built only from standard primitives.
 *
 * There is no standard AES-512. This format uses 512 bits of key material as two independent 256-bit
 * keys and encrypts with a cascade: AES-256-GCM first, then ChaCha20-Poly1305 over that output. Each
 * layer has its own key and its own random 96-bit nonce. Both authentication tags are verified on open.
 *
 * Key material: a 64-byte master key (from the server key provider, never from git). Sub-keys come from
 * HKDF-SHA-512 with an info string that names the product, scope and object, so keys never repeat across
 * products, users/orgs or objects.
 *
 * Wire layout (all bytes):
 *   "cumulus-enc-v2\0" (15, the version header; also bound into both tags as additional data)
 *   nonce_aes (12) | nonce_chacha (12)
 *   ChaCha20-Poly1305( key_chacha, nonce_chacha, aad, AES-256-GCM( key_aes, nonce_aes, aad, plaintext ) )
 *
 * Wired in by at-rest.ts: the sealed driver writes this format when MAIL_ENC_KEY_512 is set, and reads both.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const CASCADE_HEADER = new TextEncoder().encode("cumulus-enc-v2\0");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MASTER_BYTES = 64;
const SUBKEY_BYTES = 32;

/** Splits a 64-byte master into two independent sub-keys (AES, ChaCha), per product, scope and object. */
export function deriveCascadeKeys(master: Uint8Array, context: string): { aes: Buffer; chacha: Buffer } {
  if (master.byteLength !== MASTER_BYTES) throw new Error("cascade master key must be 64 bytes (512 bits)");
  if (!context) throw new Error("cascade key context must not be empty");
  const out = Buffer.from(
    hkdfSync("sha512", master, new Uint8Array(64), `cumulus-enc-v2|keys|${context}`, SUBKEY_BYTES * 2),
  );
  return { aes: out.subarray(0, SUBKEY_BYTES), chacha: out.subarray(SUBKEY_BYTES) };
}

function additionalData(context: string): Buffer {
  return Buffer.concat([Buffer.from(CASCADE_HEADER), Buffer.from(`|${context}`, "utf8")]);
}

/** Seals plaintext under the cascade. `context` names the product, scope and object it belongs to. */
export function sealCascade(master: Uint8Array, context: string, plaintext: Uint8Array): Uint8Array {
  const keys = deriveCascadeKeys(master, context);
  const aad = additionalData(context);
  const nonceAes = randomBytes(NONCE_BYTES);
  const nonceChacha = randomBytes(NONCE_BYTES);

  const inner = createCipheriv("aes-256-gcm", keys.aes, nonceAes, { authTagLength: TAG_BYTES });
  inner.setAAD(aad);
  const innerBody = Buffer.concat([inner.update(Buffer.from(plaintext)), inner.final(), inner.getAuthTag()]);

  const outer = createCipheriv("chacha20-poly1305", keys.chacha, nonceChacha, { authTagLength: TAG_BYTES });
  outer.setAAD(aad, { plaintextLength: innerBody.byteLength });
  const outerBody = Buffer.concat([outer.update(innerBody), outer.final(), outer.getAuthTag()]);

  return new Uint8Array(Buffer.concat([Buffer.from(CASCADE_HEADER), nonceAes, nonceChacha, outerBody]));
}

/** Opens a cascade value. Throws if either tag fails, the header is wrong, or the context differs. */
export function openCascade(master: Uint8Array, context: string, sealed: Uint8Array): Uint8Array {
  const headerLength = CASCADE_HEADER.byteLength;
  const minimum = headerLength + NONCE_BYTES * 2 + TAG_BYTES * 2;
  if (sealed.byteLength < minimum) throw new Error("Ciphertext is not a cumulus-enc-v2 value");
  for (let i = 0; i < headerLength; i += 1) {
    if (sealed[i] !== CASCADE_HEADER[i]) throw new Error("Ciphertext is not a cumulus-enc-v2 value");
  }
  const keys = deriveCascadeKeys(master, context);
  const aad = additionalData(context);
  let offset = headerLength;
  const nonceAes = Buffer.from(sealed.subarray(offset, offset + NONCE_BYTES));
  offset += NONCE_BYTES;
  const nonceChacha = Buffer.from(sealed.subarray(offset, offset + NONCE_BYTES));
  offset += NONCE_BYTES;
  const outerBody = Buffer.from(sealed.subarray(offset));

  const outerTag = outerBody.subarray(outerBody.byteLength - TAG_BYTES);
  const outerData = outerBody.subarray(0, outerBody.byteLength - TAG_BYTES);
  const outer = createDecipheriv("chacha20-poly1305", keys.chacha, nonceChacha, { authTagLength: TAG_BYTES });
  outer.setAAD(aad, { plaintextLength: outerData.byteLength });
  outer.setAuthTag(outerTag);
  const innerBody = Buffer.concat([outer.update(outerData), outer.final()]);

  const innerTag = innerBody.subarray(innerBody.byteLength - TAG_BYTES);
  const innerData = innerBody.subarray(0, innerBody.byteLength - TAG_BYTES);
  const inner = createDecipheriv("aes-256-gcm", keys.aes, nonceAes, { authTagLength: TAG_BYTES });
  inner.setAAD(aad);
  inner.setAuthTag(innerTag);
  return new Uint8Array(Buffer.concat([inner.update(innerData), inner.final()]));
}

/** True for a value that starts with the cascade header (does not authenticate it). */
export function isCascadeValue(sealed: Uint8Array): boolean {
  if (sealed.byteLength < CASCADE_HEADER.byteLength) return false;
  return CASCADE_HEADER.every((byte, i) => sealed[i] === byte);
}
