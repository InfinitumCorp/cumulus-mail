import { masterKeyFromEnv, openSeal, sealingKeysFromEnv, type Keys } from "../storage/crypto.ts";
import { tenantKey } from "../storage/crypto.ts";
import {
  inf512MasterFromEnv,
  inf512MasterFromKeys,
  inf512MastersFromEnv,
  isKeyringObject,
  openInf512Gcm,
  sealInf512Gcm,
} from "../crypto/inf512.ts";
import { Inf5Error } from "../../../third_party/inf512-v1/src/format.ts";
import { createHmac } from "node:crypto";

const PREFIX = "cm1.";
/** inf512-v1 envelopes ("INF5" AES-256-GCM, HKDF-SHA-512): written since the inf512 rollout. */
export const INF512_PREFIX = "cm2.";

/**
 * Seal one Postgres field with inf512-v1: a 64-byte master key, an HKDF-SHA-512 subkey per
 * envelope and AES-256-GCM with the tenant bound into the info string (see
 * `src/lib/crypto/inf512.ts`). The stored form is `cm2.` + base64url(INF5 envelope).
 */
export function sealText(tenantId: string, value: string, master?: Keys): string {
  const key = master ?? inf512MasterFromEnv();
  return INF512_PREFIX + Buffer.from(sealInf512(key, tenantId, value)).toString("base64url");
}

function sealInf512(master: Keys, tenantId: string, value: string): Uint8Array {
  if (isKeyringObject(master)) {
    // A keyring seals under its current entry expanded to 64 bytes.
    const current = master.keys.get(master.current);
    if (!current) throw new Error(`Key ${master.current} is not in MAIL_BLOB_KEYS`);
    return sealInf512Gcm(inf512MasterFromKeys(current), "meta", tenantId, new TextEncoder().encode(value));
  }
  return sealInf512Gcm(expandIf32(master), "meta", tenantId, new TextEncoder().encode(value));
}

/** A bare MAIL_BLOB_KEY (32 bytes) becomes the inf512 master through the same expansion as env. */
function expandIf32(master: Uint8Array): Uint8Array {
  if (master.length === 64) return master;
  if (master.length === 32) return inf512MasterFromKeys(master);
  throw new Error("The sealing key must be 32 or 64 bytes");
}


/**
 * Open one field. Reads every stored form:
 *  - `cm2.` — inf512-v1 GCM envelope;
 *  - `cm1.` — the earlier AES-256-GCM layout (keyring v1/v2 bytes);
 *  - anything else — legacy plaintext, returned unchanged.
 * Migration happens on write (`sealText` now emits `cm2.`); nothing is rewritten here.
 */
export function openText(tenantId: string, stored: string | null, master?: Keys): string {
  if (!stored) return "";
  if (stored.startsWith(INF512_PREFIX)) {
    const text = stored.slice(INF512_PREFIX.length);
    const envelope = Buffer.from(text, "base64url");
    // Node ignores unused trailing bits and stray characters, so an altered value could decode to the same
    // bytes. Only the exact form sealText writes is accepted.
    if (envelope.toString("base64url") !== text) throw new Inf5Error("authentication failed");
    return new TextDecoder().decode(openInf512With(tenantId, envelope, master));
  }
  if (!stored.startsWith(PREFIX)) return stored;
  const sealed = Buffer.from(stored.slice(PREFIX.length), "base64url");
  return new TextDecoder().decode(openSeal(withFallbackMaster(tenantId, master), tenantId, sealed, "meta"));
}

function openInf512With(tenantId: string, envelope: Uint8Array, master?: Keys): Uint8Array {
  // Candidates, newest first when defaulted: an explicit single key, a keyring's entries, or
  // every env entry (a pre-rotation value was sealed under an older one).
  const candidates: Uint8Array[] = master === undefined
    ? inf512MastersFromEnv()
    : isKeyringObject(master)
      ? [...master.keys.values()].map((k) => inf512MasterFromKeys(k))
      : [expandIf32(master)];
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      return openInf512Gcm(candidate, "meta", tenantId, envelope);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError instanceof Inf5Error
      ? lastError
      : new Inf5Error("authentication failed")
    : new Inf5Error("authentication failed");
}

/**
 * `openText` on a `cm1.` value needs 32-byte key material for the old layout. When the caller
 * passed only the dedicated 64-byte INF512_MASTER_KEY there is no way back to it, so the old
 * env keys are read again; when nothing is configured at all this throws like before.
 */
function withFallbackMaster(_tenantId: string, master?: Keys): Keys {
  if (master && !isKeyringObject(master) && master.length === 64 && !process.env.MAIL_BLOB_KEY?.trim() && !process.env.MAIL_BLOB_KEYS?.trim()) {
    return master;
  }
  return master ?? sealingKeysFromEnv();
}

/**
 * Equality index for one tenant. The HMAC key is that tenant's blind key,
 * derived from the master and the tenant id. The same address in two
 * mailboxes does not share an index value. Routing does not call this with a
 * master-only key; see `directory.ts`.
 */
export function blindIndex(
  tenantId: string,
  field: string,
  value: string,
  master: Uint8Array = masterKeyFromEnv(),
): string {
  const key = tenantKey(master, tenantId, "blind");
  return createHmac("sha256", key).update(`${field}\0${value.trim().toLowerCase()}`).digest("hex");
}

export function isSealed(stored: string | null | undefined): boolean {
  return Boolean(stored?.startsWith(PREFIX) || stored?.startsWith(INF512_PREFIX));
}
