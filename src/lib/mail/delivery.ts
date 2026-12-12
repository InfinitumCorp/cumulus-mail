import { applyGeoHook, domainOf } from "../geo/hook.ts";
import { sha256Hex, type TenantBlobs } from "../storage/index.ts";
import { newId } from "./bytes.ts";
import { findTenantByAddress } from "./directory.ts";
import { sealText } from "./field-crypto.ts";
import { applyRules, isCumulus } from "./logic.ts";
import type { DeliveryHop, MailMessage, MailRule, MessageExtra, Person } from "./model.ts";
import { issueProtectedLink, PROTECTED_LINK_MAX_MS } from "./protect-store.ts";
import { withTransaction, type MailQuery } from "./query.ts";
import { insertAttachment, insertMessage, loadAttachmentMap, readMessages, lockMailbox, readProfile, readSettings, writeDelivery, writeSettings, type StoredAttachment } from "./records.ts";
import { isHeld } from "./schedule.ts";
import { applySieve } from "./sieve.ts";
import { noteAutoReply, shouldAutoReply } from "./settings.ts";
import { createSuppressionList } from "./suppression.ts";
import { mailDomain } from "./domain.ts";
import { currentOutbound } from "./outbound/config.ts";
import { encryptFor } from "./openpgp.ts";
import { sealHybridText } from "./pqc.ts";
import { attachmentForSealed, headersForSealed } from "./zero-access.ts";
import { metric } from "../observability/metrics.ts";
import { autocryptHeader } from "./pgp-keys.ts";
import { buildRawMessage, estimatedRawBytes, MAX_RAW_BYTES, type OutgoingFile } from "./outbound/message.ts";
import { enqueueOutbound, processOutboundQueue, QUEUED } from "./outbound/queue.ts";
import { limitsFromEnv, sendDecision } from "./outbound/limits.ts";
import { outboundSafety, type SafetyDecision } from "./outbound/safety.ts";

export type TenantStorage = (tenantId: string) => TenantBlobs;

const HELD = "Held in the outbox. This preview does not send outside Cumulus.";

/**
 * The most Cumulus mailboxes one message is delivered to (the usual per-message limit of large mail
 * services). Outside recipients have their own cap (outbound/safety.ts). Without one, a single saved
 * message could be copied into every mailbox on the platform, a directory lookup each.
 */
export const MAX_INSIDE_RECIPIENTS = 500;
const TOO_MANY_INSIDE = "Not delivered. This message goes to more people inside Cumulus than one message may. Split it.";

async function copyId(senderTenant: string, messageId: string, destTenant: string): Promise<string> {
  const hex = await sha256Hex(new TextEncoder().encode(`${senderTenant}\n${messageId}\n${destTenant}`));
  return `d-${hex.slice(0, 32)}`;
}

async function rulesFor(db: MailQuery, tenantId: string): Promise<MailRule[]> {
  const rows = await db.query<{ id: string; from_match: string; action: string; label: string | null }>(
    `select id, from_match, action, label from cumulus_mail.rules where tenant_id = $1`,
    [tenantId],
  );
  return rows
    .filter((row) => row.action === "star" || row.action === "archive" || row.action === "label")
    .map((row) => ({
      id: row.id,
      from: row.from_match,
      action: row.action as MailRule["action"],
      label: row.label ?? undefined,
    }));
}

async function alreadyStored(db: MailQuery, tenantId: string, id: string): Promise<boolean> {
  const rows = await db.query<{ id: string }>(
    `select id from cumulus_mail.messages where tenant_id = $1 and id = $2 limit 1`,
    [tenantId, id],
  );
  return rows.length > 0;
}

/**
 * What of the sender's stored message the recipient's copy may carry. The sender's client wrote every other field
 * (snooze, labels, an authentication result, MIME headers such as List-Unsubscribe, geo, schedule or receipt
 * answers): copied as is, a sender could snooze the copy out of the recipient's Inbox until 9999, show a forged
 * "passed" check or plant a one-click unsubscribe target. The arrival time is never later than now.
 */
export function recipientView(message: MailMessage, now = Date.now()): MailMessage {
  const sentAt = Date.parse(message.at);
  const at = Number.isFinite(sentAt) && sentAt <= now ? message.at : new Date(now).toISOString();
  const extra = message.extra;
  const ciphertext = message.body.includes("-----BEGIN PGP MESSAGE-----") || message.body.startsWith("cmh1.");
  const kept: MessageExtra = {
    ...(extra?.protection ? { protection: extra.protection } : {}),
    ...(extra?.cloudLinks ? { cloudLinks: extra.cloudLinks } : {}),
    ...(extra?.autoReply ? { autoReply: true } : {}),
    ...(extra?.readReceipt === "requested" ? { readReceipt: "requested" as const } : {}),
    ...(extra?.pgp && ciphertext ? { pgp: true } : {}),
    ...(extra?.zeroAccess && message.body.startsWith("cmh1.") && message.subject.startsWith("cmh1.") ? { zeroAccess: true } : {}),
  };
  return {
    id: message.id,
    threadId: message.threadId,
    folder: message.folder,
    from: message.from,
    to: message.to,
    cc: message.cc,
    subject: message.subject,
    body: message.body,
    at,
    unread: true,
    starred: false,
    labels: [],
    ...(message.attachments ? { attachments: message.attachments } : {}),
    ...(Object.keys(kept).length ? { extra: kept } : {}),
  };
}

async function copyInto(
  db: MailQuery,
  storageFor: TenantStorage,
  senderTenant: string,
  destTenant: string,
  message: MailMessage,
  files: StoredAttachment[],
): Promise<void> {
  const id = await copyId(senderTenant, message.id, destTenant);
  if (await alreadyStored(db, destTenant, id)) return;
  const rules = await rulesFor(db, destTenant);
  const settings = await readSettings(db, destTenant);
  const copied: MailMessage = {
    ...recipientView(message),
    id,
    folder: "inbox" as const,
    unread: true,
    starred: false,
    delivery: [{ email: message.from.email, status: "inside" as const, detail: "Delivered inside Cumulus." }],
  };
  const routed = await applyGeoHook(db, destTenant, copied, { domain: domainOf(message.from.email) });
  const delivered = applySieve(
    applyRules(routed, rules),
    settings.sieve,
    settings.folders,
  );
  // A protected message keeps its envelope, whose expiry the sender's client chose. Outside mail gets a
  // link capped at 30 days (protect-store.ts); a copy inside Cumulus gets the same cap here.
  if (delivered.extra?.protection) {
    const asked = Date.parse(delivered.extra.protection.expiresAt);
    const capped = Math.min(Number.isFinite(asked) ? asked : Date.now(), Date.now() + PROTECTED_LINK_MAX_MS);
    delivered.extra = { ...delivered.extra, protection: { ...delivered.extra.protection, expiresAt: new Date(capped).toISOString() } };
  }
  let sealed = delivered;
  const hybrid = settings.mailboxKey?.hybrid;
  const recipientKey = settings.mailboxKey?.publicKey;
  const sealing = Boolean(hybrid || recipientKey) && !delivered.body.includes("-----BEGIN PGP MESSAGE-----") && !delivered.body.startsWith("cmh1.");
  if (sealing) {
    try {
      // The recipient's copy is sealed whole: subject, body, the subject headers, and (with a hybrid
      // key) every file. Zero-access is claimed only when nothing readable is left.
      sealed = hybrid
        ? {
            ...delivered,
            subject: await sealHybridText(delivered.subject, hybrid),
            body: await sealHybridText(delivered.body, hybrid),
            headers: headersForSealed(delivered.headers),
            extra: { ...delivered.extra, pgp: true, zeroAccess: true },
          }
        : {
            ...delivered,
            body: await encryptFor(delivered.body, [recipientKey!]),
            headers: headersForSealed(delivered.headers),
            // OpenPGP-only: the subject stays readable, so this copy is not zero-access.
            extra: { ...delivered.extra, pgp: true },
          };
    } catch (error) {
      metric("mail.inbound.seal_failed", { kind: hybrid ? "hybrid" : "openpgp", error: error instanceof Error ? error.name : "Error" });
      sealed = delivered;
    }
  }
  await insertMessage(db, destTenant, sealed, null);
  const sealFiles = sealed !== delivered ? hybrid : undefined;
  for (const [index, file] of files.entries()) {
    const stored = await storageFor(senderTenant).get(file.objectKey);
    if (!stored) continue;
    const attachmentId = `a-${id}-${index}`;
    const kept = await attachmentForSealed(stored.body, file.contentType ?? "application/octet-stream", sealFiles);
    const saved = await storageFor(destTenant).put(kept.bytes);
    await insertAttachment(db, destTenant, id, {
      id: attachmentId,
      name: file.name,
      size: kept.bytes.byteLength,
      contentType: kept.contentType,
      sha256: saved.sha256,
      objectKey: saved.blobId,
    });
  }
}

function uniquePeople(people: Person[]): Person[] {
  const seen = new Set<string>();
  const result: Person[] = [];
  for (const person of people) {
    const email = person.email.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    result.push({ ...person, email });
  }
  return result;
}

/** Read every attachment's bytes, or null if any is missing. */
async function loadOutgoingFiles(storage: TenantBlobs, files: StoredAttachment[]): Promise<OutgoingFile[] | null> {
  const out: OutgoingFile[] = [];
  for (const file of files) {
    const stored = await storage.get(file.objectKey);
    if (!stored) return null;
    out.push({ name: file.name, contentType: file.contentType ?? "application/octet-stream", bytes: stored.body });
  }
  return out;
}

export async function deliverMessage(
  db: MailQuery,
  storageFor: TenantStorage,
  senderTenant: string,
  message: MailMessage,
): Promise<DeliveryHop[]> {
  const suppressions = createSuppressionList(db, senderTenant);
  const files = (await loadAttachmentMap(db, senderTenant)).get(message.id) ?? [];
  // Attachment bytes for SMTP, loaded once per message and only when outbound is on.
  let outgoing: OutgoingFile[] | null | undefined;
  let autocrypt: string[] | undefined;
  let safety: SafetyDecision | undefined;
  const hops: DeliveryHop[] = [];
  const people = uniquePeople([...message.to, ...message.cc]);
  const tooManyInside = people.filter((person) => isCumulus(person.email)).length > MAX_INSIDE_RECIPIENTS;
  if (tooManyInside) metric("mail.inside.held", { reason: "too_many_recipients" });
  for (const person of people) {
    if (tooManyInside && isCumulus(person.email)) {
      hops.push({ email: person.email, status: "inside", detail: TOO_MANY_INSIDE });
      continue;
    }
    if (await suppressions.has(person.email)) {
      const id = newId("bounce");
      await db.query(
        `insert into cumulus_mail.bounces (
           tenant_id, id, message_id, recipient, action, status, diagnostic
         ) values ($1,$2,$3,$4,'failed','5.7.1',$5)`,
        [senderTenant, id, message.id, sealText(senderTenant, person.email), "Recipient is on the suppression list"],
      );
      hops.push({ email: person.email, status: "outbound", detail: "Suppressed. Not delivered." });
      continue;
    }
    if (!isCumulus(person.email)) {
      if (message.extra?.protection) {
        const link = await issueProtectedLink(db, senderTenant, message.extra.protection);
        hops.push({
          email: person.email,
          status: "outbound",
          detail: `Password-protected. ${link.href} External SMTP is not configured.`,
        });
      } else if (currentOutbound()) {
        const sender = await readProfile(db, senderTenant);
        const from = { name: sender?.name ?? message.from.name, email: sender?.email ?? message.from.email };
        const domain = from.email.split("@")[1] || mailDomain();
        // Hold oversized mail from the stored sizes, before reading any attachment bytes into memory.
        if (estimatedRawBytes(message.body.length, files.map((file) => file.size)) > MAX_RAW_BYTES) {
          hops.push({ email: person.email, status: "outbound", detail: "Held in the outbox. Too large to send by SMTP (24 MB limit)." });
          continue;
        }
        outgoing ??= await loadOutgoingFiles(storageFor(senderTenant), files);
        let raw: string | null = null;
        let unencodable = false;
        try {
          if (!autocrypt) {
            autocrypt = [];
            try {
              const senderKey = (await readSettings(db, senderTenant)).mailboxKey?.publicKey;
              if (senderKey) autocrypt = [await autocryptHeader(from.email, senderKey)];
            } catch {
              autocrypt = [];
            }
          }
          raw = outgoing ? buildRawMessage({ ...message, from }, from, domain, new Date(), outgoing, autocrypt) : null;
        } catch {
          unencodable = true;
        }
        if (unencodable) {
          hops.push({ email: person.email, status: "outbound", detail: "Held in the outbox. An address in this message cannot be sent by SMTP." });
          continue;
        }
        if (!raw || raw.length > MAX_RAW_BYTES) {
          hops.push({
            email: person.email,
            status: "outbound",
            detail: !raw ? "Held in the outbox. An attachment could not be read." : "Held in the outbox. Too large to send by SMTP (24 MB limit).",
          });
          continue;
        }
        // Verified account, not paused, warm-up caps: once per message (outbound/safety.ts).
        safety ??= await outboundSafety(db, senderTenant, message, limitsFromEnv());
        if (!safety.allowed) {
          hops.push({ email: person.email, status: "outbound", detail: safety.reason });
          continue;
        }
        const decision = await sendDecision(db, senderTenant, safety.limits);
        if (decision.action === "hold") {
          hops.push({ email: person.email, status: "outbound", detail: decision.reason });
          continue;
        }
        await enqueueOutbound(db, senderTenant, { messageId: message.id, from: from.email, recipient: person.email, raw }, decision.at);
        hops.push({
          email: person.email,
          status: "outbound",
          detail: decision.action === "later" ? `${QUEUED} Hourly sending limit reached; it goes out after ${decision.at.toISOString()}.` : QUEUED,
        });
      } else {
        hops.push({ email: person.email, status: "outbound", detail: HELD });
      }
      continue;
    }
    const dest = await findTenantByAddress(db, person.email);
    if (!dest) {
      hops.push({ email: person.email, status: "inside", detail: "No Cumulus mailbox for this address. Not delivered." });
      continue;
    }
    await copyInto(db, storageFor, senderTenant, dest, message, files);
    hops.push({ email: person.email, status: "inside", detail: "Delivered inside Cumulus." });
    if (!message.extra?.autoReply && dest !== senderTenant) {
      // Claimed under the row lock first, so two deliveries at the same moment send one auto-reply, not two.
      const { claimed, settings } = await withTransaction(db, async () => {
        await lockMailbox(db, dest);
        const current = await readSettings(db, dest);
        if (!shouldAutoReply(current, message.from.email)) return { claimed: false, settings: current };
        const next = noteAutoReply(current, message.from.email);
        await writeSettings(db, dest, next);
        return { claimed: true, settings: next };
      });
      if (claimed) {
        const profile = await readProfile(db, dest);
        if (profile) {
          await insertMessage(
            db,
            senderTenant,
            {
              id: newId("ar"),
              threadId: message.threadId,
              folder: "inbox",
              from: { name: profile.name, email: profile.email },
              to: [{ name: message.from.name, email: message.from.email }],
              cc: [],
              subject: settings.autoReply.subject || "Away",
              body: settings.autoReply.body,
              at: new Date().toISOString(),
              unread: true,
              starred: false,
              labels: ["Auto-reply"],
              extra: { autoReply: true },
            },
            null,
          );
        }
      }
    }
  }
  return hops;
}

export async function deliverPending(db: MailQuery, storageFor: TenantStorage, senderTenant: string): Promise<void> {
  const pending = await db.query<{ id: string }>(
    `select id from cumulus_mail.messages m
     where m.tenant_id = $1 and m.folder = 'sent' and not exists (
       select 1 from cumulus_mail.deliveries d
       where d.sender_tenant = m.tenant_id and d.message_id = m.id
     )`,
    [senderTenant],
  );
  if (pending.length === 0) return;
  const snapshotMessages = await readMessages(db, senderTenant, pending.map((row) => row.id));
  const byId = new Map(snapshotMessages.filter((message) => message.folder === "sent").map((message) => [message.id, message]));
  for (const item of pending) {
    const message = byId.get(item.id);
    if (!message || isHeld(message)) continue;
    if (message.extra?.scheduleAt && Date.parse(message.extra.scheduleAt) > Date.now()) continue;
    const hops = await deliverMessage(db, storageFor, senderTenant, message);
    await writeDelivery(db, senderTenant, message.id, hops);
    await db.query(
      `insert into cumulus_mail.deliveries (sender_tenant, message_id) values ($1, $2) on conflict do nothing`,
      [senderTenant, message.id],
    );
  }
  // With SMTP configured, try this mailbox's due rows now; a scheduled run retries the rest.
  const outbound = currentOutbound();
  if (outbound) await processOutboundQueue(db, outbound, { tenantId: senderTenant });
}

export async function putBytes(storage: TenantBlobs, body: Uint8Array): Promise<{ blobId: string; sha256: string }> {
  return storage.put(body);
}
