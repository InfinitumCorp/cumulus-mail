import { applyGeoHook, domainOf } from "../geo/hook.ts";
import { sha256Hex, type TenantBlobs } from "../storage/index.ts";
import { authenticateInbound, emptyResolver, parseTrustedAuthResults, type DNSResolver } from "./authenticate.ts";
import { metric } from "../observability/metrics.ts";
import { inboundVerdict, type ResolveA } from "./spam.ts";
import type { TenantStorage } from "./delivery.ts";
import { findTenantByAddress } from "./directory.ts";
import { createBounceHandler } from "./dsn.ts";
import { applyRules } from "./logic.ts";
import { applySieve } from "./sieve.ts";
import { noteNewMessage } from "./bridge/uids.ts";
import { parseMime } from "./mime.ts";
import { fileName } from "./snapshot.ts";
import { sanitizeContentType } from "../storage/adapter.ts";
import type { MailMessage, MailRule } from "./model.ts";
import type { MailQuery } from "./query.ts";
import { limitsFor } from "./plans.ts";
import { insertAttachment, insertMessage, readSettings, storageUsedBytes } from "./records.ts";
import { encryptFor } from "./openpgp.ts";
import { sealHybridText } from "./pqc.ts";
import { attachmentForSealed, headersForSealed } from "./zero-access.ts";
import { feedsEnabled, loadFeeds } from "./spam-feed.ts";

export type InboundEmail = {
  from: string;
  to: string;
  raw: Uint8Array;
  /**
   * The Authentication-Results value the receiving MTA handed over out of band (the Email Worker's
   * `message.headers`). Trusted only when it is Cloudflare's (parseTrustedAuthResults). Never read
   * from the raw message, where a sender can write anything.
   */
  authResults?: string | null;
};

/**
 * Store one inbound message for the local mailbox that owns the envelope
 * recipient. A tenant id in the MIME headers is ignored.
 */
export async function ingestInboundEmail(
  db: MailQuery,
  storageFor: TenantStorage,
  message: InboundEmail,
  resolver: DNSResolver = emptyResolver,
  options: {
    enforceStorage?: boolean;
    spam?: { env?: Record<string, string | undefined>; resolve?: ResolveA };
    /** Opt-in geo annotation switch (INFINITUM_GEO_ENABLED). Unset leaves mail unchanged. */
    geoEnabled?: string;
  } = {},
): Promise<{ stored: string[]; rejected?: "mailbox_full" | "no_mailbox" }> {
  const recipient = message.to.trim().toLowerCase();
  const tenantId = await findTenantByAddress(db, recipient);
  if (!tenantId) {
    metric("mail.inbound.result", { outcome: "no_mailbox" });
    // No mailbox has this address (never made, or closed by account deletion): answered as a refusal so
    // the sender gets a bounce, rather than accepted and lost without a word.
    return { stored: [], rejected: "no_mailbox" };
  }

  const digest = await sha256Hex(message.raw);
  const id = `in-${digest.slice(0, 32)}`;
  const existing = await db.query<{ id: string }>(
    `select id from cumulus_mail.messages where tenant_id = $1 and id = $2 limit 1`,
    [tenantId, id],
  );
  if (existing.length > 0) {
    metric("mail.inbound.result", { outcome: "duplicate" });
    return { stored: [id] };
  }

  // Storage enforcement (docs/plans.md step 7) is off unless the operator turns it on. When on, a
  // message that would take the mailbox over its plan's quota is refused before anything is stored,
  // so the sender gets a "mailbox full" bounce instead of the mail being lost silently.
  if (options.enforceStorage && (await overQuotaWith(db, tenantId, message.raw.byteLength))) {
    metric("mail.inbound.result", { outcome: "rejected", reason: "mailbox_full" });
    return { stored: [], rejected: "mailbox_full" };
  }

  const parsed = parseMime(message.raw);
  const storage: TenantBlobs = storageFor(tenantId);
  const mailboxSettings = await readSettings(db, tenantId);
  const hybrid = mailboxSettings.mailboxKey?.hybrid;
  const mailboxKey = mailboxSettings.mailboxKey?.publicKey;
  // A mailbox with a key is zero-access: the original MIME (which holds the subject, body and every
  // file in the clear) is not kept beside the sealed copy. Its only reader is the "original .eml" in a
  // data export, which such a mailbox goes without.
  const sealing = Boolean(hybrid || mailboxKey);
  const rawKey = sealing ? null : (await storage.put(message.raw)).blobId;

  const headerType = `${parsed.headers["content-type"] ?? ""} ${parsed.contentType}`;
  if (/multipart\/report|message\/delivery-status/i.test(headerType)) {
    await createBounceHandler(db, tenantId).accept(new TextDecoder().decode(message.raw));
  }

  const attachments = [];
  let plainFiles = 0;
  for (const [index, file] of parsed.attachments.entries()) {
    const attachmentId = `a-${id}-${index}`;
    const { bytes, contentType, sealed } = await attachmentForSealed(file.bytes, sanitizeContentType(file.contentType), hybrid);
    if (!sealed) plainFiles += 1;
    const saved = await storage.put(bytes);
    attachments.push({
      id: attachmentId,
      name: fileName(file.name),
      size: bytes.byteLength,
      contentType,
      sha256: saved.sha256,
      objectKey: saved.blobId,
    });
  }

  const from = parsed.from.email
    ? parsed.from
    : { name: message.from.split("@")[0] || message.from, email: message.from };
  const senderIp = "192.0.2.10";
  const auth = await authenticateInbound(
    message.raw,
    { sender: message.from, ip: senderIp, helo: "inbound.example.test" },
    resolver,
    parseTrustedAuthResults(message.authResults),
  );
  metric("mail.inbound.auth", { spf: auth.spf, dkim: auth.dkim, dmarc: auth.dmarc, disposition: auth.disposition });
  // Lists, shared reputation, RBL (off unless configured) and the sender's own DMARC policy.
  const feedDomains = feedsEnabled() ? await loadFeeds() : undefined;
  const verdict = await inboundVerdict(db, tenantId, from.email, auth, { ...options.spam, feedDomains });
  const draft: MailMessage = {
    id,
    threadId: id,
    folder: verdict.folder,
    from,
    to: parsed.to.length ? parsed.to : [{ name: recipient.split("@")[0] || recipient, email: recipient }],
    cc: parsed.cc,
    subject: parsed.subject || "(no subject)",
    body: parsed.text.slice(0, 1_000_000),
    at: new Date().toISOString(),
    unread: true,
    starred: false,
    labels: [],
    attachments: attachments.map(({ objectKey: _objectKey, ...file }) => file),
    auth,
    headers: parsed.headers,
  };
  const ruleRows = await db.query<{ id: string; from_match: string; action: string; label: string | null }>(
    `select id, from_match, action, label from cumulus_mail.rules where tenant_id = $1`,
    [tenantId],
  );
  const rules: MailRule[] = ruleRows
    .filter((row) => row.action === "star" || row.action === "archive" || row.action === "label")
    .map((row) => ({
      id: row.id,
      from: row.from_match,
      action: row.action as MailRule["action"],
      label: row.label ?? undefined,
    }));
  const annotated = await applyGeoHook(
    db,
    tenantId,
    draft,
    { ip: senderIp, domain: domainOf(from.email) },
    { explicitEnv: options.geoEnabled },
  );
  // The person's filters run on the readable message, before it is sealed: a Sieve test on the subject
  // could not match ciphertext. Same order as mail delivered inside Cumulus (delivery.ts copyInto).
  const filed = applySieve(applyRules(annotated, rules), mailboxSettings.sieve, mailboxSettings.folders);
  // Sealed on a copy: a key that fails half way (subject sealed, body not) leaves the message as it arrived.
  let stored = filed;
  if (sealing && !filed.body.includes("-----BEGIN PGP MESSAGE-----") && !filed.body.startsWith("cmh1.")) {
    try {
      const next = { ...filed };
      if (hybrid) {
        next.subject = await sealHybridText(next.subject, hybrid);
        next.body = await sealHybridText(next.body, hybrid);
      } else if (mailboxKey) {
        next.body = await encryptFor(next.body, [mailboxKey]);
      }
      next.headers = headersForSealed(next.headers);
      // Zero-access only when nothing readable is left: with an OpenPGP-only key the subject and any
      // files stay as they arrived (the reader cannot open sealed files without a hybrid key).
      const whole = Boolean(hybrid) && plainFiles === 0;
      next.extra = { ...next.extra, pgp: true, ...(whole ? { zeroAccess: true } : {}) };
      stored = next;
    } catch (error) {
      // A key that cannot encrypt must not drop the message: it is stored as it arrived. Said out loud,
      // so an operator sees a mailbox whose key does not work (docs/ops/alerts.md).
      metric("mail.inbound.seal_failed", { kind: hybrid ? "hybrid" : "openpgp", error: error instanceof Error ? error.name : "Error" });
    }
  }
  await insertMessage(db, tenantId, stored, rawKey);
  for (const file of attachments) await insertAttachment(db, tenantId, id, file);
  metric("mail.inbound.result", { outcome: "stored", folder: filed.folder === "quarantine" ? "quarantine" : "mailbox" });
  // New mail gets its IMAP UID now, so a bridge sees it (and an IDLE wakes) without waiting for the
  // next snapshot write. A no-op unless MAIL_BRIDGE=on.
  await noteNewMessage(db, tenantId, filed.folder, id);
  return { stored: [id] };
}

/** True when storing `incoming` more bytes would take the mailbox over its plan's storage quota. */
export async function overQuotaWith(db: MailQuery, tenantId: string, incoming: number): Promise<boolean> {
  const rows = await db.query<{ plan_id: string; plan_status: string }>(
    `select plan_id, plan_status from cumulus_mail.mailboxes where tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return false;
  const quotaBytes = limitsFor(row.plan_id, row.plan_status).quotaGb * 1e9;
  return (await storageUsedBytes(db, tenantId)) + incoming > quotaBytes;
}

/** `MAIL_ENFORCE_STORAGE=1` (or `true`) turns storage enforcement on. Anything else leaves it off. */
export function storageEnforced(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}
