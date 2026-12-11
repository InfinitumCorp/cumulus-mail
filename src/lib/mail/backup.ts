import { checksumOf, ChecksumMismatchError, sanitizeContentType, assertTenantId } from "../storage/adapter.ts";
import type { TenantBlobs } from "../storage/index.ts";
import { bytesToBase64, base64ToBytes } from "./bytes.ts";
import type { TenantStorage } from "./delivery.ts";
import { deliverPending } from "./delivery.ts";
import type { MailboxSnapshot } from "./snapshot.ts";
import type { MailMessage, Person } from "./model.ts";
import type { MailQuery } from "./query.ts";
import { loadAttachmentMap, previousRawKeys, readSnapshot, replaceMailboxContents } from "./records.ts";
import { createSuppressionList } from "./suppression.ts";
import { checkedAliases, MAX_ATTACHMENT, MAX_BODY, MAX_BRIEFS, MAX_CONTACTS, MAX_FILES, MAX_RULES, MAX_TASKS } from "./mailbox.ts";
import { mailDomain } from "./domain.ts";
import { reconcileFolders } from "./folders.ts";
import { sanitizeSettings } from "./settings.ts";
import { assertId, asFolder, fileName } from "./snapshot.ts";
import { limitsFor, DEFAULT_PLAN } from "./plans.ts";
import { openText, sealText } from "./field-crypto.ts";
import { sanitizeDriveFile, MAX_DRIVE_FILES } from "../suite/drive.ts";

export type BackupBlob = {
  objectKey: string;
  sha256: string;
  contentType: string;
  dataBase64: string;
};

export type BackupAttachment = {
  messageId: string;
  id: string;
  name: string;
  size: number;
  contentType: string;
  sha256: string;
  objectKey: string;
};

/** A Cumulus Drive file as carried by a backup: metadata plus the object key its bytes ride under. */
export type BackupDriveFile = {
  id: string;
  name: string;
  folder: string;
  size: number;
  contentType: string;
  sha256: string;
  objectKey: string;
  starred: boolean;
  trashed: boolean;
  at: string;
};

export type MailboxBackup = MailboxSnapshot & {
  version: 1;
  exportedAt: string;
  attachments: BackupAttachment[];
  blobs: BackupBlob[];
  rawKeys: Array<{ messageId: string; objectKey: string }>;
  suppressions: Array<{ address: string; reason: string }>;
  deliveredIds: string[];
  /** Absent in backups made before the Suite views; an import without it leaves the Drive empty. */
  driveFiles?: BackupDriveFile[];
  /** Ignored on import. A backup cannot choose the destination tenant. */
  tenantId?: string;
};

export async function exportMailbox(
  db: MailQuery,
  storage: TenantBlobs,
  tenantId: string,
): Promise<MailboxBackup> {
  assertTenantId(tenantId);
  const snapshot = await readSnapshot(db, tenantId);
  const map = await loadAttachmentMap(db, tenantId);
  const attachments: BackupAttachment[] = [];
  for (const [messageId, files] of map) {
    for (const file of files) {
      if (!file.id) continue;
      attachments.push({
        messageId,
        id: file.id,
        name: file.name,
        size: file.size,
        contentType: file.contentType ?? "application/octet-stream",
        sha256: file.sha256 ?? "",
        objectKey: file.objectKey,
      });
    }
  }
  const rawRows = await previousRawKeys(db, tenantId);
  const rawKeys = [...rawRows.entries()]
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0)
    .map(([messageId, objectKey]) => ({ messageId, objectKey }));
  // The Drive view's files ride along: names and folders are opened for the owner (the backup file
  // itself is what the owner seals), and their object keys join the blob list below.
  const driveRows = await db.query<{
    id: string;
    name_enc: string;
    folder_enc: string | null;
    size: string | number;
    content_type: string;
    sha256: string;
    object_key: string;
    starred: boolean;
    trashed: boolean;
    updated_at: Date | string;
  }>(
    `select id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed, updated_at
     from cumulus_mail.drive_files where tenant_id = $1`,
    [tenantId],
  );
  const driveFiles: BackupDriveFile[] = driveRows.map((row) => ({
    id: row.id,
    name: openText(tenantId, row.name_enc),
    folder: openText(tenantId, row.folder_enc ?? null),
    size: Number(row.size),
    contentType: row.content_type,
    sha256: row.sha256,
    objectKey: row.object_key,
    starred: row.starred === true,
    trashed: row.trashed === true,
    at: new Date(row.updated_at).toISOString(),
  }));
  const blobs: BackupBlob[] = [];
  const seen = new Set<string>();
  const described = new Map(attachments.map((file) => [file.objectKey, file.contentType]));
  for (const raw of rawKeys) described.set(raw.objectKey, "message/rfc822");
  for (const file of driveFiles) described.set(file.objectKey, file.contentType);
  for (const [objectKey, contentType] of described) {
    if (!objectKey || seen.has(objectKey)) continue;
    seen.add(objectKey);
    const stored = await storage.get(objectKey);
    if (!stored) continue;
    blobs.push({
      objectKey,
      sha256: stored.sha256,
      contentType,
      dataBase64: bytesToBase64(stored.body),
    });
  }
  const delivered = await db.query<{ message_id: string }>(
    `select message_id from cumulus_mail.deliveries where sender_tenant = $1`,
    [tenantId],
  );
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    ...snapshot,
    attachments,
    blobs,
    rawKeys,
    driveFiles,
    suppressions: await createSuppressionList(db, tenantId).list(),
    deliveredIds: delivered.map((row) => row.message_id),
  };
}

const personOf = (value: unknown): Person | null =>
  isRecord(value) && typeof value.email === "string"
    ? { name: typeof value.name === "string" ? value.name.slice(0, 200) : "", email: value.email.slice(0, 320) }
    : null;
const peopleOf = (value: unknown): Person[] =>
  Array.isArray(value) ? value.slice(0, 500).flatMap((entry) => personOf(entry) ?? []) : [];

/**
 * A backup message with every required field the right type. The file can be hand-edited: a missing
 * subject or a `to` that is not a list used to throw a TypeError partway through the import, after the
 * suppressions were already replaced. Fields of the wrong type are stored empty, as a save would show them.
 */
function importedMessage(message: MailMessage): MailMessage {
  const raw = message as unknown as Record<string, unknown>;
  const at = typeof raw.at === "string" && Number.isFinite(Date.parse(raw.at)) ? raw.at : new Date(0).toISOString();
  return {
    ...message,
    threadId: typeof raw.threadId === "string" && raw.threadId ? raw.threadId : message.id,
    from: personOf(raw.from) ?? { name: "", email: "" },
    to: peopleOf(raw.to),
    cc: peopleOf(raw.cc),
    subject: typeof raw.subject === "string" ? raw.subject.slice(0, 500) : "",
    at,
    unread: raw.unread === true,
    starred: raw.starred === true,
    labels: Array.isArray(raw.labels) ? raw.labels.filter((label): label is string => typeof label === "string").slice(0, 50) : [],
    attachments: Array.isArray(raw.attachments) ? message.attachments : undefined,
    headers: isRecord(raw.headers) ? message.headers : undefined,
  };
}

/** The most suppressed addresses an import restores. */
export const MAX_IMPORTED_SUPPRESSIONS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringFields(value: unknown, keys: string[]): boolean {
  return isRecord(value) && keys.every((key) => typeof value[key] === "string");
}

function optionalList(value: unknown, item: (entry: unknown) => boolean): boolean {
  return value === undefined || (Array.isArray(value) && value.every(item));
}

/**
 * A backup is a file the person uploads. Check the shape of everything the import reads before it
 * writes anything, so a hand-edited or truncated file is refused up front instead of failing halfway
 * with a TypeError (blobs already stored, suppressions already cleared).
 */
function assertBackupShape(backup: MailboxBackup): void {
  const ok =
    Array.isArray(backup.messages) &&
    backup.messages.every((message) => stringFields(message, ["id", "body", "folder"])) &&
    Array.isArray(backup.blobs) &&
    backup.blobs.every((blob) => stringFields(blob, ["objectKey", "dataBase64", "sha256"])) &&
    optionalList(backup.attachments, (file) => stringFields(file, ["messageId", "objectKey"])) &&
    optionalList(backup.rawKeys, (entry) => stringFields(entry, ["messageId", "objectKey"])) &&
    optionalList(backup.suppressions, (entry) => stringFields(entry, ["address", "reason"])) &&
    optionalList(backup.deliveredIds, (id) => typeof id === "string") &&
    optionalList(backup.driveFiles, (entry) => stringFields(entry, ["objectKey"]));
  if (!ok) throw new Error("Unsupported mailbox backup");
}

export async function importMailbox(
  db: MailQuery,
  storageFor: TenantStorage,
  tenantId: string,
  backup: MailboxBackup,
): Promise<MailboxSnapshot> {
  assertTenantId(tenantId);
  if (backup.version !== 1) throw new Error("Unsupported mailbox backup");
  assertBackupShape(backup);
  // An import is checked like a save (mailbox.ts writeSnapshot): the backup is a file the person
  // uploads, so it can say anything. Aliases must be theirs to have, and the message count is the plan's.
  const current = await readSnapshot(db, tenantId);
  const limits = current.me.limits ?? limitsFor(DEFAULT_PLAN);
  if (backup.messages.length > limits.messages) throw new Error("Mailbox is too large");
  const aliases = await checkedAliases(db, tenantId, current, backup.aliases ?? [], "skip");
  // The rest of a save's limits, applied the import way: what the plan or a file allows is restored,
  // the rest left out (a save would refuse). Custom domains and folders to the plan's counts.
  const wanted = sanitizeSettings(backup.settings, mailDomain());
  const settings = {
    ...wanted,
    domains: wanted.domains.slice(0, limits.domains),
    folders: wanted.folders.slice(0, limits.folders),
  };
  // Sent copies carry this mailbox's own name and address, never the file's (a backup could otherwise
  // "send" as anyone). And an import never sends: every sent message in it is recorded as delivered
  // below, so deliverPending only finishes what this mailbox itself queued.
  // Mail in a folder the restored settings do not have goes back to the Inbox, and a body is cut at
  // the save's limit.
  const messages = reconcileFolders(
    backup.messages.map(importedMessage).map((message) => ({
      ...(message.folder === "sent" ? { ...message, from: { name: current.me.name, email: current.me.email } } : message),
      body: message.body.slice(0, MAX_BODY),
    })),
    settings.folders,
  );
  // Every id and folder the write below checks, checked now: a bad one used to throw inside the write, after the
  // suppression list and the Drive rows had already been replaced (a half-applied import).
  try {
    for (const message of messages) {
      assertId(message.id, "message id");
      assertId(message.threadId, "thread id");
      asFolder(message.folder);
    }
    for (const file of backup.attachments ?? []) {
      if (typeof file.name !== "string") throw new Error("attachment name");
      assertId(typeof file.id === "string" ? file.id : "", "attachment id");
    }
    for (const item of [
      ...(backup.contacts ?? []).slice(0, MAX_CONTACTS),
      ...(backup.tasks ?? []).slice(0, MAX_TASKS),
      ...(backup.rules ?? []).slice(0, MAX_RULES),
    ]) {
      assertId((item as { id?: unknown })?.id as string, "id");
    }
  } catch {
    throw new Error("Unsupported mailbox backup");
  }
  const storage = storageFor(tenantId);
  const idMap = new Map<string, string>();
  for (const blob of backup.blobs) {
    // A file over the save limit is left out (25 MB), and so is every attachment that points at it.
    if (blob.dataBase64.length > Math.ceil((MAX_ATTACHMENT * 4) / 3) + 4) continue;
    const bytes = base64ToBytes(blob.dataBase64);
    if (bytes.byteLength > MAX_ATTACHMENT) continue;
    const checksumSha256 = await checksumOf(bytes);
    if (checksumSha256 !== blob.sha256.toLowerCase()) throw new ChecksumMismatchError(blob.objectKey);
    const saved = await storage.put(bytes);
    idMap.set(blob.objectKey, saved.blobId);
  }

  // Only entries that are addresses (add() would throw on one without "@", halfway through, after the
  // old list was already cleared), each once, at most MAX_IMPORTED_SUPPRESSIONS.
  const wantedSuppressions = new Map<string, string>();
  for (const entry of backup.suppressions ?? []) {
    const address = entry.address.trim().toLowerCase();
    if (!address.includes("@") || address.length > 320) continue;
    wantedSuppressions.set(address, entry.reason);
    if (wantedSuppressions.size >= MAX_IMPORTED_SUPPRESSIONS) break;
  }
  await db.query(`delete from cumulus_mail.suppressions where tenant_id = $1`, [tenantId]);
  const suppressions = createSuppressionList(db, tenantId);
  for (const [address, reason] of wantedSuppressions) {
    await suppressions.add(address, reason);
  }
  // Delivered marks only for messages this import brings (deliverPending reads them for those alone);
  // a mark for any other id would do nothing but cost an insert.
  const importedIds = new Set(messages.map((message) => message.id));
  const importedSent = messages.filter((message) => message.folder === "sent").map((message) => message.id);
  const deliveredIds = (backup.deliveredIds ?? []).filter((id) => importedIds.has(id));
  for (const messageId of new Set([...deliveredIds, ...importedSent])) {
    await db.query(
      `insert into cumulus_mail.deliveries (sender_tenant, message_id) values ($1, $2) on conflict do nothing`,
      [tenantId, messageId],
    );
  }

  const rawKeys = new Map<string, string | null>();
  for (const entry of backup.rawKeys ?? []) rawKeys.set(entry.messageId, idMap.get(entry.objectKey) ?? null);
  // Only attachments whose bytes are in the backup (and kept above), at most MAX_FILES per message. An
  // object key the file names but does not carry is never taken as is.
  const perMessage = new Map<string, number>();
  const files = (backup.attachments ?? []).flatMap((file) => {
    const objectKey = idMap.get(file.objectKey);
    if (!objectKey) return [];
    const count = (perMessage.get(file.messageId) ?? 0) + 1;
    if (count > MAX_FILES) return [];
    perMessage.set(file.messageId, count);
    return [
      {
        messageId: file.messageId,
        file: {
          id: file.id,
          name: fileName(file.name),
          size: file.size,
          contentType: sanitizeContentType(file.contentType),
          sha256: file.sha256,
          objectKey,
        },
      },
    ];
  });
  // The Drive view is replaced like the mail: only files whose bytes survived the limits above are
  // restored, at most MAX_DRIVE_FILES of them. Blobs of the replaced rows go orphan; the nightly
  // sweeper collects them (blob-sweeper.ts counts drive_files among the referenced keys).
  await db.query(`delete from cumulus_mail.drive_files where tenant_id = $1`, [tenantId]);
  let driveCount = 0;
  for (const entry of backup.driveFiles ?? []) {
    if (driveCount >= MAX_DRIVE_FILES) break;
    const objectKey = idMap.get(entry.objectKey);
    if (!objectKey) continue;
    const file = sanitizeDriveFile(entry);
    if (!file) continue;
    driveCount += 1;
    await db.query(
      `insert into cumulus_mail.drive_files (
         tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (tenant_id, id) do update set
         name_enc = excluded.name_enc, folder_enc = excluded.folder_enc, size = excluded.size,
         content_type = excluded.content_type, sha256 = excluded.sha256, object_key = excluded.object_key,
         starred = excluded.starred, trashed = excluded.trashed, updated_at = now()`,
      [
        tenantId,
        file.id,
        sealText(tenantId, file.name),
        sealText(tenantId, file.folder),
        file.size,
        sanitizeContentType(file.contentType),
        typeof entry.sha256 === "string" ? entry.sha256.toLowerCase() : "",
        objectKey,
        file.starred,
        file.trashed,
      ],
    );
  }

  await replaceMailboxContents(
    db,
    tenantId,
    {
      me: current.me,
      messages,
      aliases,
      // The save's row limits, applied the import way: the first ones are restored.
      briefs: Object.fromEntries(Object.entries(backup.briefs ?? {}).slice(0, MAX_BRIEFS)),
      tasks: (backup.tasks ?? []).slice(0, MAX_TASKS),
      contacts: (backup.contacts ?? []).slice(0, MAX_CONTACTS),
      signature: typeof backup.signature === "string" ? backup.signature.slice(0, 4000) : "",
      rules: (backup.rules ?? [])
        .filter((rule) => rule.action === "star" || rule.action === "archive" || rule.action === "label")
        .slice(0, MAX_RULES),
      geoRouting: backup.geoRouting === true,
      settings,
    },
    files,
    rawKeys,
  );
  await deliverPending(db, storageFor, tenantId);
  return readSnapshot(db, tenantId);
}
