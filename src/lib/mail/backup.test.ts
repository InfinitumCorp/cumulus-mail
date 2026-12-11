import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ChecksumMismatchError } from "../storage/adapter.ts";
import { exportMailbox, importMailbox } from "./backup.ts";
import { bytesToBase64 } from "./bytes.ts";
import { openMailbox, readAttachment, writeSnapshot } from "./mailbox.ts";
import { readSnapshot } from "./records.ts";
import { createSuppressionList } from "./suppression.ts";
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

test("a malformed backup is refused before anything is written", async () => {
  const db = harness.db;
  await openMailbox(db, "bak-dee", profile("bak-dee", "dee@cumulus.test"));
  await createSuppressionList(db, "bak-dee").add("kept@example.org", "kept");
  const base = await exportMailbox(db, harness.storageFor("bak-dee"), "bak-dee");
  const broken = [
    { ...base, blobs: [{ objectKey: "k", dataBase64: "" }] },
    { ...base, messages: [{ id: "m1", folder: "inbox" }] },
    { ...base, suppressions: [{ address: "a@example.org" }] },
    { ...base, deliveredIds: [42] },
    { ...base, attachments: "nope" },
    // Shape-valid, but an id or folder the write would refuse (it used to throw after the suppressions were cleared).
    { ...base, messages: [{ id: "m1", body: "b", folder: "bogus" }] },
    { ...base, messages: [{ id: "bad id!", body: "b", folder: "inbox" }] },
    { ...base, messages: [{ id: "m1", body: "b", folder: "inbox" }], attachments: [{ messageId: "m1", objectKey: "k", name: "a.txt" }] },
  ];
  for (const backup of broken) {
    await assert.rejects(
      () => importMailbox(db, harness.storageFor, "bak-dee", backup as unknown as typeof base),
      /Unsupported mailbox backup/,
    );
  }
  const left = await db.query<{ reason: string }>(`select reason from cumulus_mail.suppressions where tenant_id = $1`, ["bak-dee"]);
  assert.deepEqual(left.map((row) => row.reason), ["kept"]);
});

test("an import skips suppression entries that are not addresses (it used to fail halfway, list already cleared) and bounds the lists", async () => {
  const db = harness.db;
  await openMailbox(db, "bak-eve", profile("bak-eve", "eve@cumulus.test"));
  const base = await exportMailbox(db, harness.storageFor("bak-eve"), "bak-eve");
  const sent: MailMessage = {
    id: "m-eve-sent", threadId: "m-eve-sent", folder: "sent", from: { name: "Eve", email: "eve@cumulus.test" },
    to: [{ name: "X", email: "x@example.org" }], cc: [], subject: "s", body: "b", at: "2026-11-07T18:00:00.000Z",
    unread: false, starred: false, labels: [],
  };
  await importMailbox(db, harness.storageFor, "bak-eve", {
    ...base,
    messages: [sent],
    suppressions: [
      { address: "not-an-address", reason: "x" },
      { address: "Bounced@Example.org", reason: "dsn:5.1.1" },
      { address: "bounced@example.org", reason: "again" },
    ],
    deliveredIds: ["m-eve-sent", ...Array.from({ length: 20_000 }, (_, i) => `ghost-${i}`)],
  });
  const left = await createSuppressionList(db, "bak-eve").list();
  assert.deepEqual(left, [{ address: "bounced@example.org", reason: "again" }]);
  const marks = await db.query<{ message_id: string }>(`select message_id from cumulus_mail.deliveries where sender_tenant = $1`, ["bak-eve"]);
  assert.deepEqual(marks.map((row) => row.message_id), ["m-eve-sent"], "only ids the import brings");
});

test("a hand-edited backup with missing or wrong-typed message fields imports (empty fields) instead of throwing partway", async () => {
  const db = harness.db;
  await openMailbox(db, "bak-fay", profile("bak-fay", "fay@cumulus.test"));
  await createSuppressionList(db, "bak-fay").add("kept@example.org", "kept");
  const base = await exportMailbox(db, harness.storageFor("bak-fay"), "bak-fay");
  const messages = [
    { id: "m-fay-1", body: "bare", folder: "inbox" },
    { id: "m-fay-2", body: "odd", folder: "inbox", subject: 5, from: "x", to: "y", cc: [null, { email: "c@example.org" }], labels: ["ok", 3], at: 7, unread: "yes", attachments: "q", headers: 3 },
  ];
  await importMailbox(db, harness.storageFor, "bak-fay", { ...base, messages } as unknown as typeof base);
  const restored = (await readSnapshot(db, "bak-fay")).messages.sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(restored.map((m) => [m.id, m.subject, m.body, m.to.length]), [["m-fay-1", "", "bare", 0], ["m-fay-2", "", "odd", 0]]);
  assert.deepEqual(restored[1]?.cc, [{ name: "", email: "c@example.org" }]);
  assert.deepEqual(restored[1]?.labels, ["ok"]);
  assert.equal(restored[1]?.unread, false);
});
