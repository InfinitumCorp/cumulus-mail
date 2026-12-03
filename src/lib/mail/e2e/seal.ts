/**
 * End-to-end mail between Cumulus Mail addresses ("cumulus-e2e-v1").
 *
 * The body, subject and attachments are sealed on the sender's device with a fresh 512-bit
 * message key. That key is wrapped to each recipient device with a hybrid key agreement:
 *   X448 (ephemeral to device) + ML-KEM-1024 (post-quantum), combined by HKDF-SHA-512.
 * The envelope is signed with Ed448 so recipients can verify the sender. The server stores and
 * forwards only the envelope; it never holds a private key.
 *
 * Content encryption reuses the cumulus-enc-v2 cascade (AES-256-GCM then ChaCha20-Poly1305,
 * fresh random nonces). Nothing here claims AES-512.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { openCascade, sealCascade } from "../../storage/cascade.ts";

export const E2E_VERSION = "cumulus-e2e-v1";
const MESSAGE_KEY_BYTES = 64;

/** Public half of a device's key set. Safe to publish in the key directory. */
export interface DevicePublicKeys {
  deviceId: string;
  /** X448 public key, SPKI DER, base64. */
  x448: string;
  /** ML-KEM-1024 public key, base64. */
  mlkem: string;
  /** Ed448 signing public key, SPKI DER, base64. */
  ed448: string;
}

/** Private half. Stays in the OS keystore / secure enclave on the device; never sent to a server. */
export interface DevicePrivateKeys {
  deviceId: string;
  x448: string;
  mlkem: string;
  ed448: string;
}

export interface DeviceKeySet {
  publicKeys: DevicePublicKeys;
  privateKeys: DevicePrivateKeys;
}

export interface WrappedKey {
  deviceId: string;
  /** Sender's one-time X448 public key for this wrap, SPKI DER, base64. */
  ephemeralX448: string;
  /** ML-KEM-1024 ciphertext, base64. */
  mlkemCiphertext: string;
  /** The message key sealed under the derived wrap key, base64. */
  wrapped: string;
}

export interface E2EEnvelope {
  version: typeof E2E_VERSION;
  messageId: string;
  senderDeviceId: string;
  /** Sealed content (cascade), base64. Contains no plaintext. */
  content: string;
  wraps: WrappedKey[];
  /** Ed448 signature over the canonical envelope, base64. */
  signature: string;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const unb64 = (text: string): Buffer => Buffer.from(text, "base64");

/** Generates a device's X448, ML-KEM-1024 and Ed448 keys. */
export function generateDeviceKeys(deviceId: string): DeviceKeySet {
  if (!deviceId) throw new Error("deviceId must not be empty");
  const x = generateKeyPairSync("x448");
  const e = generateKeyPairSync("ed448");
  const kem = ml_kem1024.keygen();
  const xPub = x.publicKey.export({ type: "spki", format: "der" });
  const xPriv = x.privateKey.export({ type: "pkcs8", format: "der" });
  const ePub = e.publicKey.export({ type: "spki", format: "der" });
  const ePriv = e.privateKey.export({ type: "pkcs8", format: "der" });
  return {
    publicKeys: { deviceId, x448: b64(xPub), mlkem: b64(kem.publicKey), ed448: b64(ePub) },
    privateKeys: { deviceId, x448: b64(xPriv), mlkem: b64(kem.secretKey), ed448: b64(ePriv) },
  };
}

/**
 * Safety number: SHA-512 over a device's public keys, shown as hex groups so two people can
 * compare it out of band.
 */
export function safetyNumber(keys: DevicePublicKeys): string {
  const digest = createHash("sha512")
    .update(`cumulus-e2e-v1|fingerprint|${keys.deviceId}|`)
    .update(unb64(keys.x448))
    .update(unb64(keys.mlkem))
    .update(unb64(keys.ed448))
    .digest("hex");
  return digest.slice(0, 64).match(/.{8}/g)!.join(" ");
}

/** Hybrid shared secret -> 64-byte wrap key, bound to the device and message. */
function wrapKey(x448Shared: Uint8Array, kemShared: Uint8Array, info: string): Buffer {
  const ikm = Buffer.concat([Buffer.from(x448Shared), Buffer.from(kemShared)]);
  return Buffer.from(hkdfSync("sha512", ikm, new Uint8Array(64), `${E2E_VERSION}|wrap|${info}`, MESSAGE_KEY_BYTES));
}

function signedBytes(env: Omit<E2EEnvelope, "signature">): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: env.version,
      id: env.messageId,
      from: env.senderDeviceId,
      content: env.content,
      wraps: env.wraps,
    }),
    "utf8",
  );
}

export interface SealInput {
  messageId: string;
  plaintext: Uint8Array;
  sender: DevicePrivateKeys;
  /** Every recipient device, plus the sender's own other devices. */
  recipients: DevicePublicKeys[];
}

/** Seals a message for the given devices. The returned envelope holds only ciphertext and public material. */
export function sealE2E(input: SealInput): E2EEnvelope {
  if (!input.messageId) throw new Error("messageId must not be empty");
  if (input.recipients.length === 0) throw new Error("at least one recipient device is required");
  const messageKey = randomBytes(MESSAGE_KEY_BYTES);
  const contentContext = `${E2E_VERSION}|content|${input.messageId}`;
  const content = b64(sealCascade(messageKey, contentContext, input.plaintext));

  const wraps: WrappedKey[] = input.recipients.map((recipient) => {
    const info = `${recipient.deviceId}|${input.messageId}`;
    const eph = generateKeyPairSync("x448");
    const ephPub = eph.publicKey.export({ type: "spki", format: "der" });
    const peer = createPublicKey({ key: unb64(recipient.x448), format: "der", type: "spki" });
    const x448Shared = diffieHellman({ privateKey: eph.privateKey, publicKey: peer });
    const encap = ml_kem1024.encapsulate(unb64(recipient.mlkem));
    const kek = wrapKey(x448Shared, encap.sharedSecret, info);
    const wrapped = sealCascade(kek, `${E2E_VERSION}|wrap-key|${info}`, messageKey);
    return {
      deviceId: recipient.deviceId,
      ephemeralX448: b64(ephPub),
      mlkemCiphertext: b64(encap.cipherText),
      wrapped: b64(wrapped),
    };
  });

  const unsigned = {
    version: E2E_VERSION as typeof E2E_VERSION,
    messageId: input.messageId,
    senderDeviceId: input.sender.deviceId,
    content,
    wraps,
  };
  const key = createPrivateKey({ key: unb64(input.sender.ed448), format: "der", type: "pkcs8" });
  const signature = b64(sign(null, signedBytes(unsigned), key));
  return { ...unsigned, signature };
}

/**
 * Opens an envelope on a recipient device. Verifies the sender's signature first, then unwraps
 * the message key for this device and opens the content cascade. Throws on any failure.
 */
export function openE2E(env: E2EEnvelope, recipient: DevicePrivateKeys, sender: DevicePublicKeys): Uint8Array {
  if (env.version !== E2E_VERSION) throw new Error("unsupported e2e version");
  const pub: KeyObject = createPublicKey({ key: unb64(sender.ed448), format: "der", type: "spki" });
  const { signature, ...unsigned } = env;
  if (!verify(null, signedBytes(unsigned), pub, unb64(signature))) {
    throw new Error("e2e signature does not verify");
  }
  const wrap = env.wraps.find((w) => w.deviceId === recipient.deviceId);
  if (!wrap) throw new Error("no key wrapped for this device");

  const info = `${recipient.deviceId}|${env.messageId}`;
  const ephPub = createPublicKey({ key: unb64(wrap.ephemeralX448), format: "der", type: "spki" });
  const priv = createPrivateKey({ key: unb64(recipient.x448), format: "der", type: "pkcs8" });
  const x448Shared = diffieHellman({ privateKey: priv, publicKey: ephPub });
  const kemShared = ml_kem1024.decapsulate(unb64(wrap.mlkemCiphertext), unb64(recipient.mlkem));
  const kek = wrapKey(x448Shared, kemShared, info);
  const messageKey = openCascade(kek, `${E2E_VERSION}|wrap-key|${info}`, unb64(wrap.wrapped));
  return openCascade(messageKey, `${E2E_VERSION}|content|${env.messageId}`, unb64(env.content));
}
