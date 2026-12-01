import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ChecksumMismatchError } from "../storage/adapter.ts";
import { exportMailbox, importMailbox } from "./backup.ts";
import { bytesToBase64 } from "./bytes.ts";
import { openMailbox, readAttachment, writeSnapshot } from "./mailbox.ts";
import { readSnapshot } from "./records.ts";
import { createHarness, profile } from "./test-support.ts";
import type { MailMessage } from "./model.ts";

let harness: Awaited<ReturnType<typeof createHarness>>;

before(async () => {
  harness = await createHarness();
});

after(async () => {
  await harness.close();
});

test("export and import round-trip the mailbox and blobs without crossing tenants", async () => {
  const { db, storageFor } = harness;
  const ada = profile("bak-ada", "bak.ada@cumuluscloud.app", "Ada");
  const bea = profile("bak-bea", "bak.bea@cumuluscloud.app", "Bea");
  await openMailbox(db, "bak-ada", ada);
  await openMailbox(db, "bak-bea", bea);
  const payload = new TextEncoder().encode("round trip");
  const message: MailMessage = {
    id: "m-bak-1",
    threadId: "m-bak-1",
    folder: "inbox",
    from: { name: "Bea", email: bea.email },
    to: [{ name: "Ada", email: ada.email }],
    cc: [],
    subject: "Keep this",
    body: "original body",
    at: "2026-11-07T18:00:00.000Z",
    unread: true,
    starred: false,
    labels: ["Personal"],
    attachments: [{ name: "note.txt", size: payload.byteLength, contentType: "text/plain", dataBase64: bytesToBase64(payload) }],
  };
  await writeSnapshot(db, storageFor, "bak-ada", {
    me: ada,
    messages: [message],
    aliases: ["bak.ada+press@cumuluscloud.app"],
    briefs: { th: "short" },
    tasks: [],
    contacts: [],
    signature: "Ada",
    rules: [],
  });
  const backup = await exportMailbox(db, storageFor("bak-ada"), "bak-ada");
  assert.equal(backup.version, 1);
  assert.equal(backup.blobs.length > 0, true);
  const originalBytes = backup.blobs.map((blob) => blob.dataBase64).sort();

  await writeSnapshot(db, storageFor, "bak-ada", {
    me: ada,
    messages: [{ ...message, body: "changed", attachments: [] }],
    aliases: [],
    briefs: {},
    tasks: [],
    contacts: [],
    signature: "",
    rules: [],
  });
  assert.equal((await readSnapshot(db, "bak-ada")).messages[0]?.body, "changed");

  const forged = { ...backup, tenantId: "bak-bea" };
  const restored = await importMailbox(db, storageFor, "bak-ada", forged);
  assert.equal(restored.me.email, ada.email);
  assert.equal(restored.messages[0]?.body, "original body");
  assert.equal(restored.aliases[0], "bak.ada+press@cumuluscloud.app");
  const file = restored.messages[0]?.attachments?.[0];
  assert.ok(file?.id);
  const stored = await readAttachment(db, storageFor("bak-ada"), "bak-ada", "m-bak-1", file.id);
  assert.equal(new TextDecoder().decode(stored?.bytes), "round trip");
  const again = await exportMailbox(db, storageFor("bak-ada"), "bak-ada");
  assert.deepEqual(again.blobs.map((blob) => blob.dataBase64).sort(), originalBytes);

  const beaBefore = (await readSnapshot(db, "bak-bea")).messages.length;
  await importMailbox(db, storageFor, "bak-bea", { ...backup, tenantId: "bak-ada" });
  const beaAfter = await readSnapshot(db, "bak-bea");
  assert.equal(beaAfter.me.email, bea.email);
  assert.equal(beaAfter.messages.some((item) => item.subject === "Keep this"), true);
  assert.equal((await readSnapshot(db, "bak-ada")).me.email, ada.email);
  const beaBlobs = await db.query<{ object_key: string }>(
    `select object_key from cumulus_mail.attachments where tenant_id = $1`,
    ["bak-bea"],
  );
  assert.equal(await storageFor("bak-ada").get(beaBlobs[0]?.object_key ?? ""), null);
  assert.equal(beaBefore >= 0, true);

  const broken = {
    ...backup,
    blobs: backup.blobs.map((blob, index) => (index === 0 ? { ...blob, sha256: "ab".repeat(32) } : blob)),
  };
  await assert.rejects(() => importMailbox(db, storageFor, "bak-ada", broken), ChecksumMismatchError);
});

test("drive files ride along in the backup and come back on import", async () => {
  const { db, storageFor } = harness;
  const cy = profile("bak-cy", "bak.cy@cumuluscloud.app", "Cy");
  await openMailbox(db, "bak-cy", cy);
  const { deleteDriveFile, listDriveFiles, putDriveFile, readDriveFile, updateDriveFile } = await import("../suite/drive-store.ts");
  const file = await putDriveFile(db, storageFor("bak-cy"), "bak-cy", {
    name: "keep.txt",
    folder: "Work",
    contentType: "text/plain",
    dataBase64: bytesToBase64(new TextEncoder().encode("drive round trip")),
  });
  await updateDriveFile(db, "bak-cy", file.id, { starred: true });

  const backup = await exportMailbox(db, storageFor("bak-cy"), "bak-cy");
  assert.equal(backup.driveFiles?.length, 1);
  assert.equal(backup.driveFiles?.[0]?.name, "keep.txt");
  assert.equal(backup.driveFiles?.[0]?.folder, "Work");
  assert.equal(backup.driveFiles?.[0]?.starred, true);
  const objectKey = backup.driveFiles?.[0]?.objectKey ?? "";
  assert.ok(backup.blobs.some((blob) => blob.objectKey === objectKey), "the file's bytes are in the backup");

  // Delete the file, then import: metadata and bytes both come back, sealed under fresh keys.
  await deleteDriveFile(db, storageFor("bak-cy"), "bak-cy", file.id);
  assert.deepEqual(await listDriveFiles(db, "bak-cy"), []);
  await importMailbox(db, storageFor, "bak-cy", backup);
  const listed = await listDriveFiles(db, "bak-cy");
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.name, "keep.txt");
  assert.equal(listed[0]?.folder, "Work");
  assert.equal(listed[0]?.starred, true);
  const read = await readDriveFile(db, storageFor("bak-cy"), "bak-cy", listed[0]?.id ?? "");
  assert.equal(new TextDecoder().decode(read.bytes), "drive round trip");

  // A backup from before the Suite views has no driveFiles: the import leaves the Drive empty.
  const { driveFiles: _gone, ...old } = backup;
  await importMailbox(db, storageFor, "bak-cy", old);
  assert.deepEqual(await listDriveFiles(db, "bak-cy"), []);
});

test("an empty Drive folder comes back on import, with no bytes", async () => {
  const { db, storageFor } = harness;
  await openMailbox(db, "bak-fo", profile("bak-fo", "bak.fo@cumuluscloud.app", "Fo"));
  const { createDriveFolder, listDriveFiles } = await import("../suite/drive-store.ts");
  const { FOLDER_TYPE } = await import("../suite/drive.ts");
  await createDriveFolder(db, "bak-fo", "Plans/2027");
  const backup = await exportMailbox(db, storageFor("bak-fo"), "bak-fo");
  assert.equal(backup.driveFiles?.length, 1);
  assert.equal(backup.blobs.length, 0, "a folder has no bytes to carry");
  await db.query(`delete from cumulus_mail.drive_files where tenant_id = $1`, ["bak-fo"]);
  await importMailbox(db, storageFor, "bak-fo", backup);
  const listed = await listDriveFiles(db, "bak-fo");
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.contentType, FOLDER_TYPE);
  assert.equal(listed[0]?.name, "2027");
  assert.equal(listed[0]?.folder, "Plans");
});
