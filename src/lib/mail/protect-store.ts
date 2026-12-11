import { createHash, randomBytes } from "node:crypto";
import { mailAppHost } from "./domain.ts";
import { sealText, openText } from "./field-crypto.ts";
import type { ProtectedEnvelope } from "./model.ts";
import { withTransaction, type MailQuery } from "./query.ts";

export type ProtectedLinkView = {
  envelope: ProtectedEnvelope;
  readsLeft: number;
  selfDestruct: boolean;
  expiresAt: string;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function parseEnvelope(tenantId: string, stored: string): ProtectedEnvelope | null {
  try {
    const parsed = JSON.parse(openText(tenantId, stored)) as ProtectedEnvelope;
    if (!parsed || typeof parsed.ciphertext !== "string" || typeof parsed.expiresAt !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** The longest a protected link lives. The compose screen offers 7 days; the envelope comes from the client. */
export const PROTECTED_LINK_MAX_MS = 30 * 24 * 60 * 60 * 1000;

export async function issueProtectedLink(
  db: MailQuery,
  tenantId: string,
  sealed: ProtectedEnvelope,
  now = Date.now(),
): Promise<{ token: string; href: string }> {
  const asked = Date.parse(sealed.expiresAt);
  const expires = Math.min(Number.isFinite(asked) ? asked : now, now + PROTECTED_LINK_MAX_MS);
  const envelope: ProtectedEnvelope = { ...sealed, expiresAt: new Date(expires).toISOString() };
  const token = randomBytes(24).toString("hex");
  await db.query(
    `insert into cumulus_mail.protected_links (
       token_hash, tenant_id, envelope_enc, expires_at, reads_left, self_destruct
     ) values ($1,$2,$3,$4,$5,$6)`,
    [
      hashToken(token),
      tenantId,
      sealText(tenantId, JSON.stringify(envelope)),
      envelope.expiresAt,
      envelope.readsLeft,
      envelope.selfDestruct,
    ],
  );
  return { token, href: `https://${mailAppHost()}/p/${token}` };
}

/**
 * Expired links, swept by the scheduled jobs. A protected link's sealed envelope (the message itself)
 * is blanked once the link has expired; the row stays, so an old link still answers "no longer
 * available". A share grant is deleted: its token carries its own expiry, checked before the ledger.
 * Both expiry columns hold toISOString() text, which compares in time order.
 */
export async function sweepExpiredLinks(db: MailQuery, now = Date.now()): Promise<{ shares: number; protected: number }> {
  const at = new Date(now).toISOString();
  const shares = await db.query<{ jti: string }>(
    `delete from cumulus_mail.share_grants where expires_at < $1 returning jti`,
    [at],
  );
  const blanked = await db.query<{ token_hash: string }>(
    `update cumulus_mail.protected_links set envelope_enc = '' where expires_at < $1 and envelope_enc <> '' returning token_hash`,
    [at],
  );
  return { shares: shares.length, protected: blanked.length };
}

export async function readProtectedLink(db: MailQuery, token: string, now = Date.now()): Promise<ProtectedLinkView> {
  const rows = await db.query<{
    tenant_id: string;
    envelope_enc: string;
    expires_at: string;
    reads_left: number;
    self_destruct: boolean;
  }>(
    `select tenant_id, envelope_enc, expires_at, reads_left, self_destruct
     from cumulus_mail.protected_links where token_hash = $1`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) throw new Error("This link does not exist.");
  const expires = Date.parse(row.expires_at);
  if (!Number.isFinite(expires) || expires <= now || row.reads_left <= 0) {
    throw new Error("This password-protected message is no longer available.");
  }
  const envelope = parseEnvelope(row.tenant_id, row.envelope_enc);
  if (!envelope || !envelope.ciphertext) throw new Error("This password-protected message is no longer available.");
  return {
    envelope,
    readsLeft: Number(row.reads_left),
    selfDestruct: row.self_destruct === true,
    expiresAt: row.expires_at,
  };
}

/**
 * One read of a protected link. The row is locked for the read-modify-write, so two opens at the
 * same moment take two reads (without the lock both wrote back the same count and one was lost).
 */
export async function burnProtectedLink(db: MailQuery, token: string): Promise<void> {
  const tokenHash = hashToken(token);
  await withTransaction(db, async () => {
    const rows = await db.query<{ tenant_id: string; reads_left: number; self_destruct: boolean; envelope_enc: string }>(
      `select tenant_id, reads_left, self_destruct, envelope_enc from cumulus_mail.protected_links where token_hash = $1 for update`,
      [tokenHash],
    );
    const row = rows[0];
    if (!row) return;
    const readsLeft = Math.max(0, Number(row.reads_left) - 1);
    if (row.self_destruct || readsLeft === 0) {
      await db.query(`delete from cumulus_mail.protected_links where token_hash = $1`, [tokenHash]);
      return;
    }
    const envelope = parseEnvelope(row.tenant_id, row.envelope_enc);
    // An envelope that no longer opens still loses the read.
    if (!envelope) {
      await db.query(`update cumulus_mail.protected_links set reads_left = $2 where token_hash = $1`, [tokenHash, readsLeft]);
      return;
    }
    envelope.readsLeft = readsLeft;
    await db.query(
      `update cumulus_mail.protected_links set reads_left = $2, envelope_enc = $3 where token_hash = $1`,
      [tokenHash, readsLeft, sealText(row.tenant_id, JSON.stringify(envelope))],
    );
  });
}
