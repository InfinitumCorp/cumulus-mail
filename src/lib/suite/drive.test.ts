import test from "node:test";
import assert from "node:assert/strict";
import {
  driveFileName,
  driveFolders,
  driveFolderPath,
  driveSizeLabel,
  driveUsage,
  folderCrumbs,
  FOLDER_TYPE,
  MAX_DRIVE_FILE_BYTES,
  MAX_DRIVE_FILES,
  MAX_DRIVE_UPLOAD_BATCH,
  planDriveUpload,
  sanitizeDriveFiles,
  sortDriveRows,
  type DriveFile,
} from "./drive.ts";

function file(overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id: "drv-0123456789abcdef01234567",
    name: "report.pdf",
    size: 1024,
    contentType: "application/pdf",
    folder: "",
    starred: false,
    trashed: false,
    at: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

test("file names keep only the base, without control characters", () => {
  assert.equal(driveFileName("C:\\temp\\notes.txt"), "notes.txt");
  assert.equal(driveFileName("../../etc/passwd"), "passwd");
  assert.equal(driveFileName("a\u0000b\u001fc"), "abc");
  assert.equal(driveFileName(""), "file");
  assert.equal(driveFileName(null), "file");
  assert.equal(driveFileName("x".repeat(300)).length, 180);
});

test("folder paths are cleaned, capped and never escape", () => {
  assert.equal(driveFolderPath(""), "");
  assert.equal(driveFolderPath("Work / 2026"), "Work/2026");
  assert.equal(driveFolderPath("/a/b/../c/./d"), "a/b/c/d");
  assert.equal(driveFolderPath("\\a\\b"), "a/b");
  assert.equal(driveFolderPath("a/b/c/d/e/f/g"), "a/b/c/d/e");
  assert.equal(driveFolderPath("x".repeat(100)).length, 60);
});

test("breadcrumbs walk from My Drive down", () => {
  assert.deepEqual(folderCrumbs("Work/2026"), [
    { label: "My Drive", folder: "" },
    { label: "Work", folder: "Work" },
    { label: "2026", folder: "Work/2026" },
  ]);
  assert.deepEqual(folderCrumbs(""), [{ label: "My Drive", folder: "" }]);
});

test("every parent folder of a stored file is known", () => {
  const files = [
    file({ folder: "a/b" }),
    file({ folder: "a" }),
    file({ folder: "c", trashed: true }),
  ];
  assert.deepEqual(driveFolders(files), ["a", "a/b"]);
});

test("the list sorts folders first, then newest", () => {
  const folder = file({ id: "drv-aaaaaaaaaaaaaaaaaaaaaaaa", name: "beta", contentType: FOLDER_TYPE, at: "2026-01-01T00:00:00.000Z" });
  const folder2 = file({ id: "drv-bbbbbbbbbbbbbbbbbbbbbbbb", name: "Alpha", contentType: FOLDER_TYPE, at: "2026-01-02T00:00:00.000Z" });
  const older = file({ id: "drv-cccccccccccccccccccccccc", name: "old.txt", at: "2026-10-01T00:00:00.000Z" });
  const newer = file({ id: "drv-dddddddddddddddddddddddd".slice(0, 28), name: "new.txt", at: "2026-11-01T00:00:00.000Z" });
  const sorted = sortDriveRows([older, folder, newer, folder2]);
  assert.deepEqual(sorted.map((row) => row.name), ["Alpha", "beta", "new.txt", "old.txt"]);
});

test("usage counts live files only", () => {
  const files = [
    file({ size: 100 }),
    file({ id: "drv-aaaaaaaaaaaaaaaaaaaaaaaa", size: 200, trashed: true }),
    file({ id: "drv-bbbbbbbbbbbbbbbbbbbbbbbb", size: 0, contentType: FOLDER_TYPE }),
  ];
  assert.deepEqual(driveUsage(files), { bytes: 100, count: 1 });
});

test("size labels read like the attachment chips", () => {
  assert.equal(driveSizeLabel(512), "512 B");
  assert.equal(driveSizeLabel(2048), "2.0 KB");
  assert.equal(driveSizeLabel(64 * 1024), "64 KB");
  assert.equal(driveSizeLabel(5 * 1024 * 1024), "5.0 MB");
  assert.equal(driveSizeLabel(3 * 1024 * 1024 * 1024), "3.00 GB");
  assert.equal(driveSizeLabel(-5), "0 B");
});

test("a stored payload is sanitized: ids checked, duplicates and overflow dropped", () => {
  const keep = file();
  const payload: unknown[] = [
    keep,
    { ...keep },
    { ...file({ id: "evil" }) },
    { ...file({ id: "drv-ffffffffffffffffffffffff", name: "b\u0000ad.txt", size: -4, folder: "../escape/x" }) },
    null,
  ];
  for (let index = 0; index < MAX_DRIVE_FILES + 5; index += 1) {
    payload.push({ ...file({ id: `drv-${index.toString(16).padStart(24, "0")}` }) });
  }
  const clean = sanitizeDriveFiles(payload);
  assert.ok(clean.length <= MAX_DRIVE_FILES);
  const extra = clean.find((row) => row.id === "drv-ffffffffffffffffffffffff");
  assert.equal(extra?.name, "bad.txt");
  assert.equal(extra?.size, 0);
  assert.equal(extra?.folder, "escape/x");
  assert.deepEqual(sanitizeDriveFiles({}), []);
});

test("an upload pick sends what fits and names what it leaves out", () => {
  const small = (name: string) => ({ name, size: 10 });
  const picked = [small("a.txt"), { name: "huge.iso", size: MAX_DRIVE_FILE_BYTES + 1 }, ...Array.from({ length: 11 }, (_, i) => small(`f${i}.txt`))];
  const { send, skipped } = planDriveUpload(picked);
  assert.equal(send.length, MAX_DRIVE_UPLOAD_BATCH);
  assert.equal(send[0]!.name, "a.txt");
  assert.ok(!send.some((file) => file.name === "huge.iso"));
  assert.equal(skipped.length, 3);
  assert.match(skipped[0]!, /huge.iso is over 25 MB/);
  assert.match(skipped[1]!, /f9\.txt was not sent/);
  assert.deepEqual(planDriveUpload([]), { send: [], skipped: [] });
});
