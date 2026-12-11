/**
 * Cumulus Drive in Mail: the database and blob operations behind the Drive
 * view (migration 0026_suite.sql). Bytes live in the mailbox's sealed blob
 * storage, the same driver attachments use; names and folders are sealed per
 * tenant like subjects (field-crypto.ts). Sessions are checked by the callers
 * in mailbox.server.ts.
 */
import { assertTenantId } from "../storage/adapter.ts";
import type { TenantBlobs } from "../storage/index.ts";
import { base64ToBytes, newId } from "../mail/bytes.ts";
import { openText, sealText } from "../mail/field-crypto.ts";
import { limitsFor } from "../mail/plans.ts";
import { withTransaction, type MailQuery } from "../mail/query.ts";
import { lockMailbox, storageUsedBytes } from "../mail/records.ts";
import { assertId } from "../mail/snapshot.ts";
import {
  driveFileName,
  driveFolderPath,
  MAX_DRIVE_FILES,
  sanitizeDriveFile,
  type DriveFile,
} from "./drive.ts";

/** The same cap attachments have: a Drive file rides the same storage. */
export const MAX_DRIVE_FILE_BYTES = 25 * 1024 * 1024;
/** Base64 length of a MAX_DRIVE_FILE_BYTES file (padding included). */
const MAX_DRIVE_BASE64_CHARS = Math.ceil(MAX_DRIVE_FILE_BYTES / 3) * 4;

type DriveRow = {
  id: string;
  name_enc: string;
  folder_enc: string | null;
  size: string | number;
  content_type: string;
  sha256: string;
  object_key: string;
  starred: boolean;
  trashed: boolean;
  created_at: Date | string;
  updated_at: Date | string;
};

function rowToFile(tenantId: string, row: DriveRow): DriveFile {
  return {
    id: row.id,
    name: openText(tenantId, row.name_enc),
    size: Number(row.size),
    contentType: row.content_type,
    folder: openText(tenantId, row.folder_enc ?? null),
    starred: row.starred === true,
    trashed: row.trashed === true,
    at: new Date(row.updated_at).toISOString(),
  };
}

export async function listDriveFiles(db: MailQuery, tenantId: string): Promise<DriveFile[]> {
  assertTenantId(tenantId);
  const rows = await db.query<DriveRow>(
    `select id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed, created_at, updated_at
     from cumulus_mail.drive_files where tenant_id = $1`,
    [tenantId],
  );
  return rows
    .map((row) => rowToFile(tenantId, row))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

export type DriveUpload = {
  name?: unknown;
  folder?: unknown;
  contentType?: unknown;
  dataBase64?: unknown;
};

async function activeFileCount(db: MailQuery, tenantId: string): Promise<number> {
  const rows = await db.query<{ count: string | number }>(
    `select count(*) as count from cumulus_mail.drive_files where tenant_id = $1 and trashed = false`,
    [tenantId],
  );
  return Number(rows[0]?.count ?? 0);
}

/** True when `incoming` more bytes would take the mailbox over its plan's storage quota (inbound.ts overQuotaWith). */
async function overPlanQuota(db: MailQuery, tenantId: string, incoming: number): Promise<boolean> {
  const rows = await db.query<{ plan_id: string; plan_status: string }>(
    `select plan_id, plan_status from cumulus_mail.mailboxes where tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return false;
  return (await storageUsedBytes(db, tenantId)) + incoming > limitsFor(row.plan_id, row.plan_status).quotaGb * 1e9;
}

/**
 * Store one uploaded file and its row. Returns the metadata as the client sees it.
 * With `enforceStorage` (MAIL_ENFORCE_STORAGE), an upload that would take the mailbox over its plan's
 * quota is refused before anything is stored, the same rule inbound mail and bridge APPEND follow.
 */
export async function putDriveFile(
  db: MailQuery,
  storage: TenantBlobs,
  tenantId: string,
  upload: DriveUpload,
  options: { enforceStorage?: boolean } = {},
): Promise<DriveFile> {
  assertTenantId(tenantId);
  if (typeof upload.dataBase64 !== "string" || !upload.dataBase64) throw new Error("Missing file");
  // Refused before decoding: a 200 MB string would otherwise be decoded (and copied byte by byte) first.
  const data = upload.dataBase64;
  if (data.length > MAX_DRIVE_BASE64_CHARS && data.replace(/\s/g, "").length > MAX_DRIVE_BASE64_CHARS) {
    throw new Error("File is too large");
  }
  const bytes = base64ToBytes(data);
  if (bytes.byteLength > MAX_DRIVE_FILE_BYTES) throw new Error("File is too large");
  // Checked first so a full Drive does not upload the bytes at all, and again under the mailbox lock with
  // the insert: uploads running side by side each passed the first check before any of them was counted.
  const check = async () => {
    if ((await activeFileCount(db, tenantId)) >= MAX_DRIVE_FILES) throw new Error(`Drive holds up to ${MAX_DRIVE_FILES} files.`);
    if (options.enforceStorage && (await overPlanQuota(db, tenantId, bytes.byteLength))) throw new Error("The mailbox is full.");
  };
  await check();
  const saved = await storage.put(bytes);
  const id = newId("drv");
  const file: DriveFile = {
    id,
    name: driveFileName(upload.name),
    size: bytes.byteLength,
    contentType: cleanContentType(upload.contentType),
    folder: driveFolderPath(upload.folder),
    starred: false,
    trashed: false,
    at: new Date().toISOString(),
  };
  try {
    await withTransaction(db, async () => {
      await lockMailbox(db, tenantId);
      await check();
      await db.query(
        `insert into cumulus_mail.drive_files (
           tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed, created_at, updated_at
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,false,false,now(),now())`,
        [tenantId, id, sealText(tenantId, file.name), sealText(tenantId, file.folder), file.size, file.contentType, saved.sha256, saved.blobId],
      );
    });
  } catch (error) {
    // No row points at the bytes: remove them now rather than leave them for the orphan sweep.
    await storage.delete(saved.blobId).catch(() => undefined);
    throw error;
  }
  return file;
}

function cleanContentType(value: unknown): string {
  const cleaned = typeof value === "string" ? value.replace(/[\r\n]/g, "").trim().slice(0, 200) : "";
  return cleaned || "application/octet-stream";
}

export async function readDriveFile(
  db: MailQuery,
  storage: TenantBlobs,
  tenantId: string,
  fileId: string,
): Promise<{ name: string; contentType: string; bytes: Uint8Array }> {
  assertTenantId(tenantId);
  assertId(fileId, "drive file id");
  const rows = await db.query<DriveRow>(
    `select id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed, created_at, updated_at
     from cumulus_mail.drive_files where tenant_id = $1 and id = $2`,
    [tenantId, fileId],
  );
  const row = rows[0];
  if (!row) throw new Error("No such file");
  const stored = await storage.get(row.object_key);
  if (!stored) throw new Error("Stored file is missing");
  if (stored.sha256 !== row.sha256) throw new Error("Stored file checksum does not match its record");
  return { name: openText(tenantId, row.name_enc), contentType: row.content_type, bytes: stored.body };
}

export type DrivePatch = {
  name?: unknown;
  folder?: unknown;
  starred?: unknown;
  trashed?: unknown;
};

/** Rename, move, star or trash one file. Only the fields present are changed. */
export async function updateDriveFile(db: MailQuery, tenantId: string, fileId: string, patch: DrivePatch): Promise<DriveFile> {
  assertTenantId(tenantId);
  assertId(fileId, "drive file id");
  // Read, change and write under the mailbox lock: two changes at once (a rename and a star) each wrote
  // back the whole row and the slower one undid the other, and a restore could race the cap check.
  return withTransaction(db, async () => {
    await lockMailbox(db, tenantId);
    return updateDriveFileLocked(db, tenantId, fileId, patch);
  });
}

async function updateDriveFileLocked(db: MailQuery, tenantId: string, fileId: string, patch: DrivePatch): Promise<DriveFile> {
  const rows = await db.query<DriveRow>(
    `select id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed, created_at, updated_at
     from cumulus_mail.drive_files where tenant_id = $1 and id = $2`,
    [tenantId, fileId],
  );
  const row = rows[0];
  if (!row) throw new Error("No such file");
  const current = rowToFile(tenantId, row);
  const next = sanitizeDriveFile({
    ...current,
    ...(patch.name !== undefined ? { name: driveFileName(patch.name) } : {}),
    ...(patch.folder !== undefined ? { folder: driveFolderPath(patch.folder) } : {}),
    ...(patch.starred !== undefined ? { starred: patch.starred === true } : {}),
    ...(patch.trashed !== undefined ? { trashed: patch.trashed === true } : {}),
  });
  if (!next) throw new Error("No such file");
  // Restoring from the trash brings a file back into the count, so it meets the same cap an upload does.
  if (current.trashed && !next.trashed && (await activeFileCount(db, tenantId)) >= MAX_DRIVE_FILES) {
    throw new Error(`Drive holds up to ${MAX_DRIVE_FILES} files.`);
  }
  await db.query(
    `update cumulus_mail.drive_files
     set name_enc = $3, folder_enc = $4, starred = $5, trashed = $6, updated_at = now()
     where tenant_id = $1 and id = $2`,
    [tenantId, fileId, sealText(tenantId, next.name), sealText(tenantId, next.folder), next.starred, next.trashed],
  );
  return { ...next, at: new Date().toISOString() };
}

/** Delete for good: the row and its bytes. Trashing is `updateDriveFile` with `trashed: true`. */
export async function deleteDriveFile(db: MailQuery, storage: TenantBlobs, tenantId: string, fileId: string): Promise<void> {
  assertTenantId(tenantId);
  assertId(fileId, "drive file id");
  const rows = await db.query<{ object_key: string }>(
    `delete from cumulus_mail.drive_files where tenant_id = $1 and id = $2 returning object_key`,
    [tenantId, fileId],
  );
  for (const row of rows) await storage.delete(row.object_key);
}

/** Empty the trash: every trashed row and its bytes. */
export async function emptyDriveTrash(db: MailQuery, storage: TenantBlobs, tenantId: string): Promise<number> {
  assertTenantId(tenantId);
  const rows = await db.query<{ object_key: string }>(
    `delete from cumulus_mail.drive_files where tenant_id = $1 and trashed returning object_key`,
    [tenantId],
  );
  for (const row of rows) await storage.delete(row.object_key);
  return rows.length;
}
