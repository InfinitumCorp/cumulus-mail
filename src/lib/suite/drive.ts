/**
 * Cumulus Drive inside Mail: the file list every mailbox already shares a
 * storage quota with (README: "shared storage with Cumulus Drive"). File bytes
 * live in the same sealed blob storage as attachments; this module is the pure
 * logic around their metadata — names, folders, sorting and the quota view.
 */
export type DriveFile = {
  id: string;
  name: string;
  size: number;
  contentType: string;
  /** Folder path without leading or trailing slashes; "" is My Drive. */
  folder: string;
  starred: boolean;
  trashed: boolean;
  /** Last change, ISO instant. */
  at: string;
};

export const MAX_DRIVE_FILES = 500;
/** The same cap attachments have: a Drive file rides the same storage. */
export const MAX_DRIVE_FILE_BYTES = 25 * 1024 * 1024;
/** Files one pick of the upload button sends. */
export const MAX_DRIVE_UPLOAD_BATCH = 10;
export const MAX_DRIVE_FILE_NAME = 180;
export const MAX_FOLDER_DEPTH = 5;
export const MAX_FOLDER_SEGMENT = 60;

/** C0 controls and DEL, dropped one code point at a time (a regex for them trips no-control-regex). */
function stripControl(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) continue;
    out += char;
  }
  return out;
}

/** A file name as stored: the base name only, control characters dropped. */
export function driveFileName(value: unknown): string {
  const base = stripControl(String(value ?? "").split(/[/\\]/).pop() ?? "").trim();
  return (base || "file").slice(0, MAX_DRIVE_FILE_NAME);
}

/**
 * A folder path as stored: segments cleaned, empties and `.`/`..` dropped, at
 * most five deep. Returns null when nothing valid is left and the caller asked
 * for a real folder, "" for My Drive.
 */
export function driveFolderPath(value: unknown): string {
  const raw = stripControl(String(value ?? "")).replace(/\\/g, "/");
  const segments = raw
    .split("/")
    .map((segment) => segment.trim().slice(0, MAX_FOLDER_SEGMENT))
    .filter((segment) => segment && segment !== "." && segment !== "..");
  return segments.slice(0, MAX_FOLDER_DEPTH).join("/");
}

/** Breadcrumb rows for a folder path: My Drive plus each segment below it. */
export function folderCrumbs(folder: string): { label: string; folder: string }[] {
  const segments = folder ? folder.split("/") : [];
  const crumbs = [{ label: "My Drive", folder: "" }];
  let path = "";
  for (const segment of segments) {
    path = path ? `${path}/${segment}` : segment;
    crumbs.push({ label: segment, folder: path });
  }
  return crumbs;
}

/** Folders that hold at least one file, for the folder picker and sidebar. */
export function driveFolders(files: DriveFile[]): string[] {
  const folders = new Set<string>();
  for (const file of files) {
    if (file.trashed) continue;
    // A folder row (New folder) names a folder of its own, even with nothing in it yet.
    let path = file.contentType === FOLDER_TYPE ? (file.folder ? `${file.folder}/${file.name}` : file.name) : file.folder;
    while (path) {
      folders.add(path);
      const cut = path.lastIndexOf("/");
      path = cut > 0 ? path.slice(0, cut) : "";
    }
  }
  return [...folders].sort();
}

/** Folders first (by name), then files newest first — the Drive list order. */
export function sortDriveRows(files: DriveFile[]): DriveFile[] {
  return [...files].sort((a, b) => {
    const aFolder = a.contentType === FOLDER_TYPE ? a.name.toLowerCase() : "";
    const bFolder = b.contentType === FOLDER_TYPE ? b.name.toLowerCase() : "";
    if (aFolder && !bFolder) return -1;
    if (!aFolder && bFolder) return 1;
    if (aFolder && bFolder) return aFolder < bFolder ? -1 : aFolder > bFolder ? 1 : 0;
    return a.at < b.at ? 1 : a.at > b.at ? -1 : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
  });
}

/** Folders are list rows too, so the Drive view can show them without a second table. */
export const FOLDER_TYPE = "application/x-cumulus-folder";

export function driveUsage(files: DriveFile[]): { bytes: number; count: number } {
  let bytes = 0;
  let count = 0;
  for (const file of files) {
    if (file.trashed || file.contentType === FOLDER_TYPE) continue;
    bytes += Math.max(0, file.size);
    count += 1;
  }
  return { bytes, count };
}

/** "4.2 MB" — the size labels the reader's attachment chips already use. */
export function driveSizeLabel(bytes: number): string {
  const size = Math.max(0, bytes);
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** A stored row as the client may send it back; anything invented is dropped. */
export function sanitizeDriveFile(value: unknown): DriveFile | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<DriveFile> & { dataBase64?: unknown };
  if (typeof row.id !== "string" || !/^drv-[0-9a-f]{24}$/.test(row.id)) return null;
  const at = typeof row.at === "string" && Number.isFinite(Date.parse(row.at)) ? new Date(row.at).toISOString() : new Date(0).toISOString();
  return {
    id: row.id,
    name: driveFileName(row.name),
    size: Number.isSafeInteger(row.size) && (row.size as number) >= 0 ? (row.size as number) : 0,
    contentType: typeof row.contentType === "string" ? row.contentType.replace(/[\r\n]/g, "").slice(0, 200) || "application/octet-stream" : "application/octet-stream",
    folder: driveFolderPath(row.folder),
    starred: row.starred === true,
    trashed: row.trashed === true,
    at,
  };
}

export function sanitizeDriveFiles(value: unknown): DriveFile[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const files: DriveFile[] = [];
  for (const item of value) {
    const file = sanitizeDriveFile(item);
    if (!file || seen.has(file.id)) continue;
    seen.add(file.id);
    files.push(file);
  }
  return files.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, MAX_DRIVE_FILES);
}

/**
 * Split one pick of the upload button into the files to send and the notes for
 * the ones left out (too large, or past the batch size), so the view can say
 * why a file did not arrive instead of dropping it silently.
 */
export function planDriveUpload<T extends { name: string; size: number }>(picked: T[]): { send: T[]; skipped: string[] } {
  const send: T[] = [];
  const skipped: string[] = [];
  for (const file of picked) {
    if (file.size > MAX_DRIVE_FILE_BYTES) skipped.push(`${driveFileName(file.name)} is over ${driveSizeLabel(MAX_DRIVE_FILE_BYTES)}.`);
    else if (send.length >= MAX_DRIVE_UPLOAD_BATCH) skipped.push(`${driveFileName(file.name)} was not sent: ${MAX_DRIVE_UPLOAD_BATCH} files per upload.`);
    else send.push(file);
  }
  return { send, skipped };
}
