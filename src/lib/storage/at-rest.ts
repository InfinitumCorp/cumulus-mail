/**
 * At-rest sealing for stored mail, drive and exchange bytes: the 512-bit "cumulus-enc-v2" cascade
 * (cascade.ts) next to the v1 AES-256-GCM values that exist today (crypto.ts).
 *
 * Writes use v2 only when a 64-byte key is configured in MAIL_ENC_KEY_512 (hex or base64). Without it the
 * app keeps writing v1 exactly as before, so deploying this changes nothing. Reads accept both formats:
 * a v2 value needs the 512-bit key; a v1 value opens with the existing keyring.
 *
 * The AAD context names the purpose and tenant, so a value cannot be moved to another tenant or purpose.
 * There is no AES-512: the cascade is AES-256-GCM then ChaCha20-Poly1305, with HKDF-SHA-512 sub-keys.
 */
import { isCascadeValue, openCascade, sealCascade } from "./cascade.ts";
import { openSeal, seal, type Keys } from "./crypto.ts";

const MASTER_BYTES = 64;

/** The 512-bit master key from MAIL_ENC_KEY_512, or null when it is not set. Never logged. */
export function cascadeMasterFromEnv(env: Record<string, string | undefined> = process.env): Uint8Array | null {
  const raw = env.MAIL_ENC_KEY_512?.trim();
  if (!raw) return null;
  const bytes = raw.length === MASTER_BYTES * 2 && /^[a-f0-9]+$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (bytes.length !== MASTER_BYTES) throw new Error("MAIL_ENC_KEY_512 must be 64 bytes (512 bits), hex or base64");
  return new Uint8Array(bytes);
}

/** The cascade context for one value: purpose and tenant, so values cannot be moved between them. */
export function atRestContext(tenantId: string, purpose = "blob"): string {
  return `${purpose}|${tenantId}`;
}

/** Seals under the v2 cascade. */
export function sealV2(master: Uint8Array, tenantId: string, plaintext: Uint8Array, purpose = "blob"): Uint8Array {
  return sealCascade(master, atRestContext(tenantId, purpose), plaintext);
}

/**
 * Seals with v2 when a 512-bit master is given, else with the v1 path (crypto.ts seal). Callers that
 * have no 512-bit key keep today's behaviour.
 */
export function sealAtRest(
  keys: Keys,
  master512: Uint8Array | null,
  tenantId: string,
  plaintext: Uint8Array,
  purpose = "blob",
): Uint8Array {
  if (master512) return sealV2(master512, tenantId, plaintext, purpose);
  return seal(keys, tenantId, plaintext, purpose);
}

/** Opens either format. A v2 value without its 512-bit key is refused, never guessed. */
export function openAtRest(
  keys: Keys,
  master512: Uint8Array | null,
  tenantId: string,
  sealed: Uint8Array,
  purpose = "blob",
): Uint8Array {
  if (isCascadeValue(sealed)) {
    if (!master512) throw new Error("This value is cumulus-enc-v2 and MAIL_ENC_KEY_512 is not set");
    return openCascade(master512, atRestContext(tenantId, purpose), sealed);
  }
  return openSeal(keys, tenantId, sealed, purpose);
}

/** Returns the value under v2 (unchanged if it already is v2). Used by the migration command. */
export function upgradeAtRest(
  keys: Keys,
  master512: Uint8Array,
  tenantId: string,
  sealed: Uint8Array,
  purpose = "blob",
): Uint8Array {
  if (isCascadeValue(sealed)) return sealed;
  const plain = openSeal(keys, tenantId, sealed, purpose);
  return sealV2(master512, tenantId, plain, purpose);
}
