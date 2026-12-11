/**
 * inf512-v1 for Cumulus Mail: 512-bit key material at rest (see third_party/inf512-v1/
 * SECURITY-ENCRYPTION.md). There is no "AES-512": this is a 64-byte master key,
 * AES-256-GCM envelopes (`INF5` layout), HKDF-SHA-512 subkeys per record.
 *
 * The primitives live in the vendored reference implementation
 * (`third_party/inf512-v1/src/`) and are never re-implemented here. This module only:
 *   - derives the 64-byte mail master from the configured key material;
 *   - binds tenant id + field purpose into the info string of every envelope;
 *   - keeps bytes out of this file: seal/open call straight through to the library.
 *
 * Master key material, in order of preference:
 *   1. INF512_MASTER_KEY (64 random bytes, hex or base64) — the dedicated inf512 master;
 *      generate one per org/device with randomInf512Master().
 *   2. MAIL_BLOB_KEYS first entry / MAIL_BLOB_KEY (32 bytes) — expanded to 64 bytes with
 *      HKDF-SHA-512 under a fixed salt so existing deployments gain inf512 without new setup.
 * The expansion is one-way and deterministic: the same env keys always produce the same
 * master, so envelopes stay readable across restarts. No key is ever committed here.
 */
import { hkdfSha512, openGcm, randomMaster, sealGcm } from "../../../third_party/inf512-v1/src/node.ts";
import { Inf5Error, infoString } from "../../../third_party/inf512-v1/src/format.ts";
import type { Keys } from "../storage/crypto.ts";
import type { Keyring } from "../storage/keyring.ts";

export { Inf5Error, randomInf512Master };

/** Exported alias so callers never import the vendored library directly for this. */
const randomInf512Master = randomMaster;

/** Fixed HKDF salt for MAIL_BLOB_KEY -> 64-byte master expansion. Not secret; changes break readability. */
const EXPAND_SALT = new Uint8Array(Buffer.from("63756d756c7573d0bffd6d61696c2d696e663531322d7631", "hex"));

/** The product name bound into every info string. */
export const PRODUCT = "cumulus-mail";

function decodeKey(raw: string): Uint8Array {
  const value = raw.trim();
  if (/^[a-f0-9]+$/i.test(value) && value.length === 128) return new Uint8Array(Buffer.from(value, "hex"));
  if (/^[a-f0-9]+$/i.test(value) && value.length === 64) return new Uint8Array(Buffer.from(value.padEnd(64, "0"), "hex"));
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 64) return new Uint8Array(decoded);
  throw new Error("INF512_MASTER_KEY must be 64 bytes (hex or base64)");
}

/**
 * The 64-byte inf512 master for this deployment. Throws when nothing is configured, like
 * masterKeyFromEnv does today: callers decide between that and their own fallback.
 */
export function inf512MasterFromKeys(master: Keys): Uint8Array {
  if (isKeyringObject(master)) {
    const current = master.keys.get(master.current);
    if (!current) throw new Error(`Key ${master.current} is not in MAIL_BLOB_KEYS`);
    return expandTo64(current);
  }
  return expandTo64(master);
}

function expandTo64(source: Uint8Array): Uint8Array {
  if (source.length === 64) return source;
  if (source.length === 32) return hkdfSha512(source, EXPAND_SALT, `${PRODUCT}|inf512-master`, 64);
  throw new Error("The sealing key must be 32 or 64 bytes");
}

export function isKeyringObject(value: unknown): value is Keyring {
  return typeof value === "object" && value !== null && "keys" in value && (value as Keyring).keys instanceof Map;
}

/**
 * One configured key value to bytes: hex when it is a hex string of the right length, base64(url)
 * otherwise. Matches keyring.ts's parser (32-byte sealing keys) and accepts the 64-byte form.
 */
function parseKeyValue(raw: string): Buffer {
  const value = raw.trim();
  const hexLengths = [64, 128];
  if (/^[a-f0-9]+$/i.test(value) && hexLengths.includes(value.length)) return Buffer.from(value, "hex");
  const decoded = Buffer.from(value, "base64");
  if (![32, 64].includes(decoded.length)) throw new Error("Each key must be 32 or 64 bytes");
  return decoded;
}

/**
 * The inf512 masters available in this process, newest first: INF512_MASTER_KEY when set,
 * otherwise every MAIL_BLOB_KEYS entry / MAIL_BLOB_KEY expanded to 64 bytes. Writes use the
 * first; reads try each, so a value sealed before a rotation still opens.
 */
export function inf512MastersFromEnv(env: Record<string, string | undefined> = process.env): Uint8Array[] {
  const dedicated = env.INF512_MASTER_KEY?.trim();
  if (dedicated) return [decodeKey(dedicated)];
  const masters: Uint8Array[] = [];
  if (env.MAIL_BLOB_KEYS?.trim()) {
    for (const entry of env.MAIL_BLOB_KEYS.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const match = /^\s*(\d{1,3}):(.+)$/.exec(trimmed);
      try {
        masters.push(expandTo64(new Uint8Array(parseKeyValue(match ? match[2]! : trimmed))));
      } catch {
        // A bad entry fails when used, not here; keyring.ts reports it on open.
      }
    }
    if (masters.length) return masters;
  }
  const single = env.MAIL_BLOB_KEY?.trim();
  if (!single) throw new Error("MAIL_BLOB_KEY is not set");
  return [expandTo64(new Uint8Array(parseKeyValue(single)))];
}

/** The write master: the first entry from {@link inf512MastersFromEnv}. */
export function inf512MasterFromEnv(env: Record<string, string | undefined> = process.env): Uint8Array {
  return inf512MastersFromEnv(env)[0]!;
}

/** info = "inf512-v1|cumulus-mail|<purpose>|<tenantId>" — id binding lives in the info string. */
export function mailInfo(purpose: string, tenantId: string): string {
  return infoString(PRODUCT, purpose, tenantId);
}

/** Seal bytes into an INF5 AES-256-GCM envelope under this tenant's subkey. */
export function sealInf512Gcm(master: Uint8Array, purpose: string, tenantId: string, plaintext: Uint8Array): Uint8Array {
  return sealGcm(master, mailInfo(purpose, tenantId), plaintext);
}

/** Open an INF5 envelope. Tampered bytes, a wrong key or wrong tenant all fail authentication. */
export function openInf512Gcm(master: Uint8Array, purpose: string, tenantId: string, envelope: Uint8Array): Uint8Array {
  return openGcm(master, mailInfo(purpose, tenantId), envelope);
}
