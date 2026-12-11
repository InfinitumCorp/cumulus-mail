import test from "node:test";
import assert from "node:assert/strict";
import { bytesToBase64 } from "../mail/bytes.ts";
import { openMailbox } from "../mail/mailbox.ts";
import { storageUsedBytes } from "../mail/records.ts";
import { referencedBlobs } from "../mail/blob-sweeper.ts";
import { createHarness, profile } from "../mail/test-support.ts";
import {
  deleteDriveFile,
  emptyDriveTrash,
  listDriveFiles,
  MAX_DRIVE_FILE_BYTES,
  putDriveFile,
  readDriveFile,
  updateDriveFile,
} from "./drive-store.ts";
import { MAX_DRIVE_FILES } from "./drive.ts";

const TENANT = "drive-a";
const enc = (text: string) => bytesToBase64(new TextEncoder().encode(text));

async function setup() {
  const harness = await createHarness();
  await openMailbox(harness.db, TENANT, profile(TENANT, "dana@cumuluscloud.app"));
  return harness;
}

test("upload, list and download round-trip through the sealed storage", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const file = await putDriveFile(db, storage, TENANT, {
    name: "notes.txt",
    folder: "Work/2026",
    contentType: "text/plain",
    dataBase64: enc("first drive file"),
  });
  assert.match(file.id, /^drv-[0-9a-f]{24}$/);
  assert.equal(file.name, "notes.txt");
  assert.equal(file.folder, "Work/2026");
  assert.equal(file.size, 16);
  assert.equal(file.starred, false);
  assert.equal(file.trashed, false);

  const listed = await listDriveFiles(db, TENANT);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.id, file.id);
  // The stored name and folder are sealed: the raw column is not the plaintext.
  const rows = await db.query<{ name_enc: string }>(`select name_enc from cumulus_mail.drive_files where tenant_id = $1`, [TENANT]);
  assert.ok(rows[0]!.name_enc.startsWith("cm2."));

  const read = await readDriveFile(db, storage, TENANT, file.id);
  assert.equal(read.name, "notes.txt");
  assert.equal(read.contentType, "text/plain");
  assert.equal(new TextDecoder().decode(read.bytes), "first drive file");
});

test("names and folders are cleaned, sizes are capped", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const file = await putDriveFile(db, storage, TENANT, {
    name: "../../etc/pa\u0000sswd",
    folder: "/a/b/../../c",
    dataBase64: enc("x"),
  });
  assert.equal(file.name, "passwd");
  assert.equal(file.folder, "a/b/c");
  assert.equal(file.contentType, "application/octet-stream");
  await assert.rejects(
    () => putDriveFile(db, storage, TENANT, { name: "big.bin", dataBase64: "" }),
    /Missing file/,
  );
  assert.ok(MAX_DRIVE_FILE_BYTES === 25 * 1024 * 1024);
});

test("an upload over 25 MB is refused before it is decoded or stored; exactly 25 MB is accepted", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const limitChars = Math.ceil(MAX_DRIVE_FILE_BYTES / 3) * 4;
  // Not valid base64 at all: had it been decoded first, the error would be "not valid base64".
  await assert.rejects(
    () => putDriveFile(db, storage, TENANT, { name: "huge.bin", dataBase64: "!".repeat(limitChars + 4) }),
    /File is too large/,
  );
  // Whitespace (a wrapped base64 body) does not count against the limit.
  const exact = bytesToBase64(new Uint8Array(MAX_DRIVE_FILE_BYTES));
  const wrapped = exact.replace(/(.{76})/g, "$1\n");
  const file = await putDriveFile(db, storage, TENANT, { name: "exact.bin", dataBase64: wrapped });
  assert.equal(file.size, MAX_DRIVE_FILE_BYTES);
  assert.equal((await listDriveFiles(db, TENANT)).length, 1);
});

test("rename, move, star and trash are metadata edits; delete removes the bytes", async (t) => {
  const { db, storageFor, driver, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const file = await putDriveFile(db, storage, TENANT, { name: "draft.md", dataBase64: enc("# hi") });

  const renamed = await updateDriveFile(db, TENANT, file.id, { name: "final.md", starred: true });
  assert.equal(renamed.name, "final.md");
  assert.equal(renamed.starred, true);
  assert.equal(renamed.trashed, false);

  const moved = await updateDriveFile(db, TENANT, file.id, { folder: "Work" });
  assert.equal(moved.folder, "Work");
  assert.equal(moved.name, "final.md", "untouched fields stay");

  const trashed = await updateDriveFile(db, TENANT, file.id, { trashed: true });
  assert.equal(trashed.trashed, true);
  // Trashed files keep their bytes until they are deleted for good.
  assert.ok(await readDriveFile(db, storage, TENANT, file.id));

  const stored = await db.query<{ object_key: string }>(
    `select object_key from cumulus_mail.drive_files where tenant_id = $1 and id = $2`,
    [TENANT, file.id],
  );
  await deleteDriveFile(db, storage, TENANT, file.id);
  await assert.rejects(() => readDriveFile(db, storage, TENANT, file.id), /No such file/);
  assert.deepEqual(await listDriveFiles(db, TENANT), []);
  await assert.rejects(() => driver.get(TENANT, stored[0]!.object_key));
});

test("emptying the trash deletes every trashed file and its bytes", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const kept = await putDriveFile(db, storage, TENANT, { name: "keep.txt", dataBase64: enc("k") });
  const gone = await putDriveFile(db, storage, TENANT, { name: "gone.txt", dataBase64: enc("g") });
  await updateDriveFile(db, TENANT, gone.id, { trashed: true });
  const deleted = await emptyDriveTrash(db, storage, TENANT);
  assert.equal(deleted, 1);
  const listed = await listDriveFiles(db, TENANT);
  assert.deepEqual(listed.map((file) => file.id), [kept.id]);
  await assert.rejects(() => readDriveFile(db, storage, TENANT, gone.id), /No such file/);
});

test("the row cap refuses uploads past MAX_DRIVE_FILES", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  // Fill the table with metadata-only rows: the cap is a count check, not a byte check.
  for (let index = 0; index < MAX_DRIVE_FILES; index += 1) {
    const id = `drv-${index.toString(16).padStart(24, "0")}`;
    await db.query(
      `insert into cumulus_mail.drive_files (tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key)
       values ($1,$2,'','' ,0,'text/plain','x','missing')`,
      [TENANT, id],
    );
  }
  await assert.rejects(
    () => putDriveFile(db, storage, TENANT, { name: "one-more.txt", dataBase64: enc("x") }),
    /up to 500 files/,
  );
});

test("drive bytes count toward the mailbox's used storage and are never swept as orphans", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const before = await storageUsedBytes(db, TENANT);
  await putDriveFile(db, storage, TENANT, { name: "counted.bin", dataBase64: enc("0123456789") });
  const after = await storageUsedBytes(db, TENANT);
  assert.equal(after - before, 10);
  const referenced = await referencedBlobs(db);
  const ours = [...referenced].filter((key) => key.startsWith(`${TENANT}/`));
  assert.equal(ours.length, 1);
});

test("with storage enforcement, an upload that would pass the plan quota is refused and nothing is stored", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  // A metadata-only row that already fills the free plan's quota.
  await db.query(
    `insert into cumulus_mail.drive_files (tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key)
     values ($1,'drv-${"f".repeat(24)}','','',100000000000,'text/plain','x','missing')`,
    [TENANT],
  );
  await assert.rejects(
    () => putDriveFile(db, storage, TENANT, { name: "full.txt", dataBase64: enc("x") }, { enforceStorage: true }),
    /mailbox is full/,
  );
  assert.equal((await listDriveFiles(db, TENANT)).length, 1);
  // Enforcement off (the default) keeps the old behaviour.
  await putDriveFile(db, storage, TENANT, { name: "ok.txt", dataBase64: enc("x") });
  assert.equal((await listDriveFiles(db, TENANT)).length, 2);
});

test("restoring a file from the trash meets the same row cap as an upload", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const trashed = await putDriveFile(db, storage, TENANT, { name: "old.txt", dataBase64: enc("x") });
  await updateDriveFile(db, TENANT, trashed.id, { trashed: true });
  for (let index = 0; index < MAX_DRIVE_FILES; index += 1) {
    const id = `drv-${index.toString(16).padStart(24, "0")}`;
    await db.query(
      `insert into cumulus_mail.drive_files (tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key)
       values ($1,$2,'','' ,0,'text/plain','x','missing')`,
      [TENANT, id],
    );
  }
  await assert.rejects(() => updateDriveFile(db, TENANT, trashed.id, { trashed: false }), /up to 500 files/);
  // Other edits on a trashed file still work at the cap.
  const renamed = await updateDriveFile(db, TENANT, trashed.id, { name: "renamed.txt" });
  assert.equal(renamed.trashed, true);
});
