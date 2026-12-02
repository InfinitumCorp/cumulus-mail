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
import type { MailQuery } from "../mail/query.ts";
import { assertId } from "../mail/snapshot.ts";
import {
  driveFileName,
  driveFolderPath,
  FOLDER_TYPE,
  MAX_DRIVE_FILE_BYTES,
  MAX_DRIVE_FILES,
  sanitizeDriveFile,
  type DriveFile,
} from "./drive.ts";

/** The message a full mailbox answers an upload with. */
export const DRIVE_STORAGE_FULL = "Storage is full. Delete files or mail, or change plan, to upload more.";

export { MAX_DRIVE_FILE_BYTES } from "./drive.ts";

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

/** Store one uploaded file and its row. Returns the metadata as the client sees it. */
export async function putDriveFile(
  db: MailQuery,
  storage: TenantBlobs,
  tenantId: string,
  upload: DriveUpload,
  options: { enforceStorage?: boolean } = {},
): Promise<DriveFile> {
  assertTenantId(tenantId);
  if (typeof upload.dataBase64 !== "string" || !upload.dataBase64) throw new Error("Missing file");
  const bytes = base64ToBytes(upload.dataBase64);
  if (bytes.byteLength > MAX_DRIVE_FILE_BYTES) throw new Error("File is too large");
  // The same plan quota inbound mail and IMAP APPEND answer to: Drive bytes count in it
  // (records.ts storageUsedBytes), so a full mailbox cannot keep growing through Drive.
  if (options.enforceStorage) {
    const { overQuotaWith } = await import("../mail/inbound.ts");
    if (await overQuotaWith(db, tenantId, bytes.byteLength)) throw new Error(DRIVE_STORAGE_FULL);
  }
  const rows = await db.query<{ count: string | number }>(
    `select count(*) as count from cumulus_mail.drive_files where tenant_id = $1 and trashed = false`,
    [tenantId],
  );
  if (Number(rows[0]?.count ?? 0) >= MAX_DRIVE_FILES) throw new Error(`Drive holds up to ${MAX_DRIVE_FILES} files.`);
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
  await db.query(
    `insert into cumulus_mail.drive_files (
       tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed, created_at, updated_at
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,false,false,now(),now())`,
    [tenantId, id, sealText(tenantId, file.name), sealText(tenantId, file.folder), file.size, file.contentType, saved.sha256, saved.blobId],
  );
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
  if (!row.object_key) throw new Error("A folder has no bytes to download");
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
  const isFolder = current.contentType === FOLDER_TYPE;
  const oldPath = folderRowPath(current);
  const newPath = folderRowPath(next);
  if (isFolder && newPath.startsWith(`${oldPath}/`)) {
    throw new Error("A folder cannot move into itself");
  }
  // Restoring counts against the same cap an upload does: the trash is not a way past MAX_DRIVE_FILES.
  if (current.trashed && !next.trashed) {
    const all = await listDriveFiles(db, tenantId);
    const live = all.filter((file) => !file.trashed).length;
    const coming = 1 + (isFolder ? all.filter((file) => file.id !== fileId && file.trashed && !(file.at < current.at) && inFolder(file.folder, oldPath)).length : 0);
    if (live + coming > MAX_DRIVE_FILES) throw new Error(`Drive holds up to ${MAX_DRIVE_FILES} files.`);
  }
  await db.query(
    `update cumulus_mail.drive_files
     set name_enc = $3, folder_enc = $4, starred = $5, trashed = $6, updated_at = now()
     where tenant_id = $1 and id = $2`,
    [tenantId, fileId, sealText(tenantId, next.name), sealText(tenantId, next.folder), next.starred, next.trashed],
  );
  // A folder row carries what is inside it: renaming or moving it rewrites the paths below it,
  // and trashing or restoring it does the same to its contents, so nothing is left behind in a
  // folder that no longer shows.
  if (isFolder && (newPath !== oldPath || next.trashed !== current.trashed)) {
    for (const child of await listDriveFiles(db, tenantId)) {
      if (child.id === fileId || !inFolder(child.folder, oldPath)) continue;
      const folder = driveFolderPath(newPath + child.folder.slice(oldPath.length));
      // Restoring a folder brings back only what went to the trash with it, not files trashed before.
      const trashed = next.trashed !== current.trashed ? next.trashed || (child.trashed && child.at < current.at) : child.trashed;
      if (folder === child.folder && trashed === child.trashed) continue;
      await db.query(
        `update cumulus_mail.drive_files set folder_enc = $3, trashed = $4, updated_at = now() where tenant_id = $1 and id = $2`,
        [tenantId, child.id, sealText(tenantId, folder), trashed],
      );
    }
  }
  return { ...next, at: new Date().toISOString() };
}

/** The full path a folder row names: its parent plus its own name. */
function folderRowPath(file: DriveFile): string {
  return file.folder ? `${file.folder}/${file.name}` : file.name;
}

function inFolder(folder: string, path: string): boolean {
  return folder === path || folder.startsWith(`${path}/`);
}

/** Delete for good: the row and its bytes. Trashing is `updateDriveFile` with `trashed: true`. */
export async function deleteDriveFile(db: MailQuery, storage: TenantBlobs, tenantId: string, fileId: string): Promise<void> {
  assertTenantId(tenantId);
  assertId(fileId, "drive file id");
  const target = (await listDriveFiles(db, tenantId)).find((file) => file.id === fileId);
  // Deleting a folder for good deletes what is inside it too, so no file is left unreachable.
  const ids = [fileId];
  if (target?.contentType === FOLDER_TYPE) {
    const path = folderRowPath(target);
    for (const file of await listDriveFiles(db, tenantId)) if (file.id !== fileId && inFolder(file.folder, path)) ids.push(file.id);
  }
  const rows = await db.query<{ object_key: string }>(
    `delete from cumulus_mail.drive_files where tenant_id = $1 and id = any($2::text[]) returning object_key`,
    [tenantId, ids],
  );
  for (const row of rows) if (row.object_key) await storage.delete(row.object_key);
}

/** Empty the trash: every trashed row and its bytes. */
export async function emptyDriveTrash(db: MailQuery, storage: TenantBlobs, tenantId: string): Promise<number> {
  assertTenantId(tenantId);
  const rows = await db.query<{ object_key: string }>(
    `delete from cumulus_mail.drive_files where tenant_id = $1 and trashed returning object_key`,
    [tenantId],
  );
  for (const row of rows) if (row.object_key) await storage.delete(row.object_key);
  return rows.length;
}

/**
 * Keep an empty folder: a metadata row of FOLDER_TYPE with no bytes (empty object key, size 0),
 * so a folder made with "New folder" is still there after a reload. Its name is the last
 * segment of the path and its folder the parent. Asking again for the same path returns the
 * existing row.
 */
export async function createDriveFolder(db: MailQuery, tenantId: string, path: unknown): Promise<DriveFile> {
  assertTenantId(tenantId);
  const clean = driveFolderPath(path);
  if (!clean) throw new Error("Name the folder");
  const cut = clean.lastIndexOf("/");
  const name = clean.slice(cut + 1);
  const parent = cut > 0 ? clean.slice(0, cut) : "";
  const existing = (await listDriveFiles(db, tenantId)).find(
    (file) => file.contentType === FOLDER_TYPE && !file.trashed && file.name === name && file.folder === parent,
  );
  if (existing) return existing;
  const rows = await db.query<{ count: string | number }>(
    `select count(*) as count from cumulus_mail.drive_files where tenant_id = $1 and trashed = false`,
    [tenantId],
  );
  if (Number(rows[0]?.count ?? 0) >= MAX_DRIVE_FILES) throw new Error(`Drive holds up to ${MAX_DRIVE_FILES} files.`);
  const id = newId("drv");
  await db.query(
    `insert into cumulus_mail.drive_files (
       tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key, starred, trashed, created_at, updated_at
     ) values ($1,$2,$3,$4,0,$5,'','',false,false,now(),now())`,
    [tenantId, id, sealText(tenantId, name), sealText(tenantId, parent), FOLDER_TYPE],
  );
  return { id, name, size: 0, contentType: FOLDER_TYPE, folder: parent, starred: false, trashed: false, at: new Date().toISOString() };
}
