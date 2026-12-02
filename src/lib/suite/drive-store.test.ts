import test from "node:test";
import assert from "node:assert/strict";
import { bytesToBase64 } from "../mail/bytes.ts";
import { openMailbox } from "../mail/mailbox.ts";
import { storageUsedBytes } from "../mail/records.ts";
import { referencedBlobs } from "../mail/blob-sweeper.ts";
import { createHarness, profile } from "../mail/test-support.ts";
import {
  createDriveFolder,
  deleteDriveFile,
  DRIVE_STORAGE_FULL,
  emptyDriveTrash,
  listDriveFiles,
  MAX_DRIVE_FILE_BYTES,
  putDriveFile,
  readDriveFile,
  updateDriveFile,
} from "./drive-store.ts";
import { driveFolders, FOLDER_TYPE, MAX_DRIVE_FILES } from "./drive.ts";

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
  assert.ok(rows[0]!.name_enc.startsWith("cm1."));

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

test("with storage enforcement on, an upload that would pass the plan quota is refused and nothing is stored", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  // Free is 1 GB. Leave 5 bytes of room with one metadata-only row.
  await db.query(`update cumulus_mail.mailboxes set plan_id = 'free', plan_status = 'active' where tenant_id = $1`, [TENANT]);
  const used = await storageUsedBytes(db, TENANT);
  await db.query(
    `insert into cumulus_mail.drive_files (tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key)
     values ($1,'drv-${"f".repeat(24)}','','',$2,'text/plain','x','missing')`,
    [TENANT, 1e9 - used - 5],
  );
  // Off by default: the same upload is accepted.
  const allowed = await putDriveFile(db, storage, TENANT, { name: "off.txt", dataBase64: enc("0123456789") });
  await deleteDriveFile(db, storage, TENANT, allowed.id);

  await assert.rejects(
    () => putDriveFile(db, storage, TENANT, { name: "full.txt", dataBase64: enc("0123456789") }, { enforceStorage: true }),
    new RegExp(DRIVE_STORAGE_FULL.slice(0, 15)),
  );
  assert.equal((await listDriveFiles(db, TENANT)).length, 1, "only the filler row");
  // A file that fits still goes in.
  const fits = await putDriveFile(db, storage, TENANT, { name: "fits.txt", dataBase64: enc("abc") }, { enforceStorage: true });
  assert.equal(fits.size, 3);
});

test("an empty folder is a row with no bytes; it lists, survives a reload, and is never read or swept", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const folder = await createDriveFolder(db, TENANT, "Work/../Plans");
  assert.equal(folder.name, "Plans");
  assert.equal(folder.folder, "Work");
  assert.equal(folder.contentType, FOLDER_TYPE);
  assert.equal(folder.size, 0);
  const again = await createDriveFolder(db, TENANT, "/Work/Plans/");
  assert.equal(again.id, folder.id, "same path, same row");
  assert.deepEqual(driveFolders(await listDriveFiles(db, TENANT)), ["Work", "Work/Plans"]);
  await assert.rejects(() => readDriveFile(db, storage, TENANT, folder.id), /no bytes/);
  await assert.rejects(() => createDriveFolder(db, TENANT, " / .. "), /Name the folder/);
  const referenced = await referencedBlobs(db);
  assert.equal([...referenced].filter((key) => key.startsWith(`${TENANT}/`)).length, 0);
  // Trashing and emptying the trash removes the row without touching storage.
  await updateDriveFile(db, TENANT, folder.id, { trashed: true });
  assert.equal(await emptyDriveTrash(db, storage, TENANT), 1);
  await deleteDriveFile(db, storage, TENANT, folder.id);
  assert.deepEqual(await listDriveFiles(db, TENANT), []);
});

test("renaming or moving a folder row carries everything inside it", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const folder = await createDriveFolder(db, TENANT, "Work/Plans");
  const inside = await putDriveFile(db, storage, TENANT, { name: "a.txt", folder: "Work/Plans", dataBase64: enc("a") });
  const deeper = await putDriveFile(db, storage, TENANT, { name: "b.txt", folder: "Work/Plans/2027", dataBase64: enc("b") });
  const sibling = await putDriveFile(db, storage, TENANT, { name: "c.txt", folder: "Work/Plans-old", dataBase64: enc("c") });

  await updateDriveFile(db, TENANT, folder.id, { name: "Roadmap" });
  let byId = new Map((await listDriveFiles(db, TENANT)).map((file) => [file.id, file]));
  assert.equal(byId.get(inside.id)!.folder, "Work/Roadmap");
  assert.equal(byId.get(deeper.id)!.folder, "Work/Roadmap/2027");
  assert.equal(byId.get(sibling.id)!.folder, "Work/Plans-old");

  await updateDriveFile(db, TENANT, folder.id, { folder: "" });
  byId = new Map((await listDriveFiles(db, TENANT)).map((file) => [file.id, file]));
  assert.equal(byId.get(inside.id)!.folder, "Roadmap");
  assert.equal(byId.get(deeper.id)!.folder, "Roadmap/2027");
  assert.deepEqual(driveFolders([...byId.values()]), ["Roadmap", "Roadmap/2027", "Work", "Work/Plans-old"]);

  await assert.rejects(updateDriveFile(db, TENANT, folder.id, { folder: "Roadmap/2027" }), /into itself/);
});

test("trashing a folder trashes its contents; restoring brings back only those", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const folder = await createDriveFolder(db, TENANT, "Old");
  const earlier = await putDriveFile(db, storage, TENANT, { name: "gone.txt", folder: "Old", dataBase64: enc("x") });
  await updateDriveFile(db, TENANT, earlier.id, { trashed: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const kept = await putDriveFile(db, storage, TENANT, { name: "kept.txt", folder: "Old", dataBase64: enc("y") });
  await new Promise((resolve) => setTimeout(resolve, 5));

  await updateDriveFile(db, TENANT, folder.id, { trashed: true });
  let byId = new Map((await listDriveFiles(db, TENANT)).map((file) => [file.id, file]));
  assert.equal(byId.get(kept.id)!.trashed, true);
  assert.deepEqual(driveFolders([...byId.values()]), []);

  await new Promise((resolve) => setTimeout(resolve, 5));
  await updateDriveFile(db, TENANT, folder.id, { trashed: false });
  byId = new Map((await listDriveFiles(db, TENANT)).map((file) => [file.id, file]));
  assert.equal(byId.get(kept.id)!.trashed, false);
  assert.equal(byId.get(earlier.id)!.trashed, true);
});

test("deleting a folder for good deletes its contents and their bytes", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const storage = storageFor(TENANT);
  const folder = await createDriveFolder(db, TENANT, "Scratch");
  const inside = await putDriveFile(db, storage, TENANT, { name: "s.txt", folder: "Scratch/x", dataBase64: enc("s") });
  const outside = await putDriveFile(db, storage, TENANT, { name: "o.txt", folder: "", dataBase64: enc("o") });
  const [{ object_key: key }] = await db.query<{ object_key: string }>(
    `select object_key from cumulus_mail.drive_files where tenant_id = $1 and id = $2`,
    [TENANT, inside.id],
  );
  await deleteDriveFile(db, storage, TENANT, folder.id);
  const left = await listDriveFiles(db, TENANT);
  assert.deepEqual(left.map((file) => file.id), [outside.id]);
  assert.equal(await storage.get(key!), null);
});

test("restoring from the trash counts against the file cap, like an upload", async (t) => {
  const { db, storageFor, close } = await setup();
  t.after(close);
  const { sealText } = await import("../mail/field-crypto.ts");
  const storage = storageFor(TENANT);
  const kept = await putDriveFile(db, storage, TENANT, { name: "kept.txt", dataBase64: enc("k") });
  await updateDriveFile(db, TENANT, kept.id, { trashed: true });
  for (let index = 0; index < MAX_DRIVE_FILES; index += 1) {
    await db.query(
      `insert into cumulus_mail.drive_files (tenant_id, id, name_enc, folder_enc, size, content_type, sha256, object_key)
       values ($1,$2,$3,$4,0,'text/plain','x','missing')`,
      [TENANT, `drv-${index.toString(16).padStart(24, "0")}`, sealText(TENANT, `f${index}`), sealText(TENANT, "")],
    );
  }
  await assert.rejects(() => updateDriveFile(db, TENANT, kept.id, { trashed: false }), /up to 500 files/);
  assert.equal((await listDriveFiles(db, TENANT)).find((file) => file.id === kept.id)?.trashed, true, "still in the trash");
  await db.query(`delete from cumulus_mail.drive_files where tenant_id = $1 and id = $2`, [TENANT, `drv-${"0".repeat(24)}`]);
  const restored = await updateDriveFile(db, TENANT, kept.id, { trashed: false });
  assert.equal(restored.trashed, false);
});
