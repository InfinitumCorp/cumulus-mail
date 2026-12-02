/**
 * Bridge SMTP submission: a desktop mail client sends through the local bridge, and the bridge hands the
 * raw message and the SMTP envelope recipients to `POST /api/bridge/submit`.
 *
 * **Off unless `MAIL_BRIDGE_SUBMIT=on`**, on top of `MAIL_BRIDGE=on` and `MAIL_BRIDGE_WRITE=on`, and only
 * for a write-scoped app password. Sending from the web app stays the default because the app can seal
 * mail (OpenPGP, password-protected, zero-access); mail submitted here is sent as plain mail.
 *
 * The message is filed in Sent and then goes through the same path as a send from the app
 * (`deliverPending` → `deliverMessage`): suppression list, verified-account and warm-up checks, hourly
 * limits, DKIM, the outbound queue. Nothing here sends on its own.
 *
 * Deliberately narrow:
 * - From must be one of this mailbox's own addresses.
 * - The envelope recipients must be exactly the To and Cc addresses. Bcc is refused: the app's messages
 *   have no Bcc field, so a blind recipient could not be kept out of the copies other people receive.
 * - The same Message-ID sent twice (a client retrying after a dropped connection) is sent once.
 * - A sent copy the client APPENDs afterwards with the same Message-ID is the same message (write.ts).
 */
import { fileName } from "../snapshot.ts";
import { assertTenantId, sanitizeContentType } from "../../storage/adapter.ts";
import { deliverPending, type TenantStorage } from "../delivery.ts";
import { findTenantByAddress } from "../directory.ts";
import { overQuotaWith } from "../inbound.ts";
import { parseMime } from "../mime.ts";
import type { DeliveryHop, MailMessage } from "../model.ts";
import type { MailQuery } from "../query.ts";
import { insertAttachment, insertMessage, readMessages } from "../records.ts";
import { appendMaxBytes, bridgeWriteEnabled } from "./config.ts";
import { messageIdHeader, submittedId } from "./submit-id.ts";
import { folderState, touchMessage } from "./uids.ts";
import { BridgeWriteError } from "./write.ts";

/** Recipients one submission may name (To and Cc together). */
export const MAX_SUBMIT_RECIPIENTS = 100;

export function bridgeSubmitEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return bridgeWriteEnabled(env) && env.MAIL_BRIDGE_SUBMIT?.trim().toLowerCase() === "on";
}

const ADDRESS = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

export function normalAddress(value: string): string {
  return value.trim().replace(/^<|>$/g, "").trim().toLowerCase();
}

export type SubmitResult = {
  messageId: string;
  /** The same Message-ID was submitted before; nothing was sent again. */
  duplicate: boolean;
  /** Where each recipient's copy went, as the app shows it (delivered inside, queued, or held and why). */
  delivery: DeliveryHop[];
  /** Sent's UIDVALIDITY and the message's UID there. */
  uidvalidity: number;
  uid: number;
};

async function stored(db: MailQuery, tenantId: string, id: string): Promise<{ uid: number } | null> {
  const rows = await db.query<{ uid: number | string | null }>(
    `select u.uid from cumulus_mail.messages m
       left join cumulus_mail.message_uids u on u.tenant_id = m.tenant_id and u.message_id = m.id and u.folder = m.folder and u.expunged = false
      where m.tenant_id = $1 and m.id = $2`,
    [tenantId, id],
  );
  if (!rows[0]) return null;
  return { uid: rows[0].uid == null ? 0 : Number(rows[0].uid) };
}

async function deliveryOf(db: MailQuery, tenantId: string, id: string): Promise<DeliveryHop[]> {
  const message = (await readMessages(db, tenantId)).find((m) => m.id === id);
  return message?.delivery ?? [];
}

export async function submitMessage(
  db: MailQuery,
  storageFor: TenantStorage,
  tenantId: string,
  request: { raw: Uint8Array; recipients: string[] },
  options: { env?: Record<string, string | undefined>; enforceStorage?: boolean; now?: Date } = {},
): Promise<SubmitResult> {
  assertTenantId(tenantId);
  const env = options.env ?? process.env;
  if (!bridgeSubmitEnabled(env)) throw new BridgeWriteError("not_allowed", "Sending through the bridge is off on this server.");
  const max = appendMaxBytes(env);
  if (request.raw.byteLength === 0) throw new BridgeWriteError("bad_message", "Empty message.");
  if (request.raw.byteLength > max) throw new BridgeWriteError("too_large", `Messages over ${max} bytes are refused.`);

  const envelope = [...new Set(request.recipients.map(normalAddress))];
  if (envelope.length === 0 || envelope.length > MAX_SUBMIT_RECIPIENTS || envelope.some((a) => !ADDRESS.test(a))) {
    throw new BridgeWriteError("bad_recipients", `Name between 1 and ${MAX_SUBMIT_RECIPIENTS} valid recipients.`);
  }

  const parsed = parseMime(request.raw);
  const fromAddress = normalAddress(parsed.from.email);
  if (!fromAddress) throw new BridgeWriteError("bad_message", "The message has no From address.");
  if ((await findTenantByAddress(db, fromAddress)) !== tenantId) {
    throw new BridgeWriteError("not_own_address", "Mail can be sent only from one of this mailbox's own addresses.");
  }
  const visible = new Set([...parsed.to, ...parsed.cc].map((p) => normalAddress(p.email)).filter(Boolean));
  if (envelope.some((a) => !visible.has(a))) {
    throw new BridgeWriteError("bcc_unsupported", "Bcc is not supported through the bridge; send it from the web app.");
  }
  if ([...visible].some((a) => !envelope.includes(a))) {
    throw new BridgeWriteError("bad_recipients", "The envelope must name every To and Cc address.");
  }

  const id = submittedId(tenantId, messageIdHeader(parsed.headers), request.raw);
  const state = await folderState(db, tenantId, "sent", options.now);
  const before = await stored(db, tenantId, id);
  if (before) {
    return { messageId: id, duplicate: true, delivery: await deliveryOf(db, tenantId, id), uidvalidity: state.uidvalidity, uid: before.uid };
  }
  if (options.enforceStorage && (await overQuotaWith(db, tenantId, request.raw.byteLength))) {
    throw new BridgeWriteError("mailbox_full", "The mailbox is full.");
  }

  const storage = storageFor(tenantId);
  const rawSaved = await storage.put(request.raw);
  const attachments = [];
  for (const [index, file] of parsed.attachments.entries()) {
    const saved = await storage.put(file.bytes);
    attachments.push({
      id: `a-${id}-${index}`,
      name: fileName(file.name),
      size: file.bytes.byteLength,
      contentType: sanitizeContentType(file.contentType),
      sha256: saved.sha256,
      objectKey: saved.blobId,
    });
  }
  const at = (options.now ?? new Date()).toISOString();
  const message: MailMessage = {
    id,
    threadId: id,
    folder: "sent",
    from: parsed.from,
    to: parsed.to,
    cc: parsed.cc,
    subject: (parsed.subject || "(no subject)").slice(0, 500),
    body: parsed.text.slice(0, 1_000_000),
    at,
    unread: false,
    starred: false,
    labels: [],
    attachments: attachments.map(({ objectKey: _objectKey, ...file }) => file),
    headers: parsed.headers,
  };
  await insertMessage(db, tenantId, message, rawSaved.blobId);
  for (const file of attachments) await insertAttachment(db, tenantId, id, file);
  const uid = await touchMessage(db, tenantId, "sent", id, options.now);
  // The same path as a send from the app: no deliveries row yet, so this delivers it and records it.
  await deliverPending(db, storageFor, tenantId);
  return { messageId: id, duplicate: false, delivery: await deliveryOf(db, tenantId, id), uidvalidity: state.uidvalidity, uid };
}
