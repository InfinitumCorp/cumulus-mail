/**
 * The bridge's message read (docs/imap-bridge.md S4): the RFC 822 bytes of messages in one folder, by
 * IMAP UID. Mail that arrived from outside is the stored original (its raw blob); mail written in the app
 * is rebuilt the same way the data export does (data-export.ts rebuildMessage), with its attachments.
 *
 * Read-only by construction: nothing here writes mail. A UID that is expunged, unknown, or another
 * folder's is left out of the answer, never answered with a different message.
 */
import { assertTenantId } from "../../storage/adapter.ts";
import type { TenantBlobs } from "../../storage/index.ts";
import { rebuildMessage } from "../data-export.ts";
import type { MailQuery } from "../query.ts";
import { loadAttachmentMap, previousRawKeys, readMessagesByIds, type StoredAttachment } from "../records.ts";

/** At most this many messages per call, and this many bytes in all: a client asks again for the rest. */
export const FETCH_MAX_UIDS = 50;
export const FETCH_MAX_BYTES = 40 * 1024 * 1024;

export type FetchedMessage = {
  uid: number;
  /** IMAP system flags the mailbox has for it: `\Seen`, `\Flagged`, `\Draft`. */
  flags: string[];
  /** ISO time the message was received or written (IMAP INTERNALDATE). */
  internalDate: string;
  /** The message, base64, so bytes that are not UTF-8 reach the client unchanged. */
  rfc822Base64: string;
};

export type FetchResult = {
  folder: string;
  messages: FetchedMessage[];
  /** UIDs asked for and not answered because the byte budget ran out: ask again for these. */
  more: number[];
};

export async function fetchByUid(
  db: MailQuery,
  storage: TenantBlobs,
  tenantId: string,
  folder: string,
  uids: number[],
  options: { maxBytes?: number } = {},
): Promise<FetchResult> {
  assertTenantId(tenantId);
  const wanted = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))].slice(0, FETCH_MAX_UIDS);
  if (!wanted.length) return { folder, messages: [], more: [] };
  const rows = await db.query<{ uid: number | string; message_id: string }>(
    `select uid, message_id from cumulus_mail.message_uids
     where tenant_id = $1 and folder = $2 and expunged = false and uid = any($3::bigint[])
     order by uid`,
    [tenantId, folder, wanted],
  );
  if (!rows.length) return { folder, messages: [], more: [] };
  const messages = new Map((await readMessagesByIds(db, tenantId, rows.map((row) => row.message_id))).map((m) => [m.id, m]));
  const rawKeys = await previousRawKeys(db, tenantId);
  const attachments = await loadAttachmentMap(db, tenantId);
  const budget = options.maxBytes ?? FETCH_MAX_BYTES;
  let used = 0;
  const out: FetchedMessage[] = [];
  const more: number[] = [];
  for (const row of rows) {
    const uid = Number(row.uid);
    const message = messages.get(row.message_id);
    // The UID row says this folder, the message must still be in it (a move between the two reads).
    if (!message || message.folder !== folder) continue;
    if (used >= budget) {
      more.push(uid);
      continue;
    }
    let bytes: Uint8Array | null = null;
    const rawKey = rawKeys.get(message.id);
    if (rawKey) bytes = (await storage.get(rawKey).catch(() => null))?.body ?? null;
    if (!bytes) {
      const files: Array<{ file: StoredAttachment; body: Uint8Array }> = [];
      for (const file of attachments.get(message.id) ?? []) {
        const stored = await storage.get(file.objectKey).catch(() => null);
        if (stored) files.push({ file, body: stored.body });
      }
      bytes = new TextEncoder().encode(rebuildMessage(message, files));
    }
    // The first message is always answered, however large, so a client is never stuck on it.
    if (out.length && used + bytes.byteLength > budget) {
      more.push(uid);
      used = budget;
      continue;
    }
    used += bytes.byteLength;
    out.push({
      uid,
      flags: [message.unread ? "" : "\\Seen", message.starred ? "\\Flagged" : "", message.folder === "drafts" ? "\\Draft" : ""].filter(Boolean),
      internalDate: message.at,
      rfc822Base64: Buffer.from(bytes).toString("base64"),
    });
  }
  return { folder, messages: out, more };
}
