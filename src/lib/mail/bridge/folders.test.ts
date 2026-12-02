import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openMailbox, writeSnapshot } from "../mailbox.ts";
import type { MailMessage } from "../model.ts";
import { readSnapshot, updateSettings } from "../records.ts";
import { createHarness, profile } from "../test-support.ts";
import { listBridgeFolders, mailboxName } from "./folders.ts";
import { syncFolder } from "./sync.ts";

let harness: Awaited<ReturnType<typeof createHarness>>;
const bridgeWas = process.env.MAIL_BRIDGE;
before(async () => {
  process.env.MAIL_BRIDGE = "on";
  harness = await createHarness();
});
after(async () => {
  if (bridgeWas === undefined) delete process.env.MAIL_BRIDGE;
  else process.env.MAIL_BRIDGE = bridgeWas;
  await harness.close();
});

const letter = (id: string, extra: Partial<MailMessage> = {}): MailMessage => ({
  id,
  threadId: id,
  folder: "inbox",
  from: { name: "Ada", email: "ada@example.com" },
  to: [{ name: "Bea", email: "bfold@cumuluscloud.app" }],
  cc: [],
  subject: "Hello",
  body: "Hi",
  at: "2026-11-20T10:00:00.000Z",
  unread: true,
  starred: false,
  labels: [],
  ...extra,
});

test("mailbox names: no delimiter or wildcards, never a system name twice", () => {
  const taken = new Set(["inbox", "sent"]);
  assert.equal(mailboxName("Work/2026 *", taken), "Work 2026");
  assert.equal(mailboxName("inbox", taken), "inbox (2)");
  assert.equal(mailboxName("Sent", taken), "Sent (2)");
  assert.equal(mailboxName("  ", taken), "Folder");
});

test("the bridge lists system folders with special-use and the mailbox's own folders; sync rows carry flags", async () => {
  const { db, storageFor } = harness;
  const tenant = "bfold-bea";
  await openMailbox(db, tenant, profile(tenant, "bfold@cumuluscloud.app", "Bea"));
  await updateSettings(db, tenant, (settings) => ({ ...settings, folders: [{ id: "folder-receipts", name: "Receipts" }] }));
  const folders = await listBridgeFolders(db, tenant);
  assert.deepEqual(folders.map((f) => f.name), ["INBOX", "Sent", "Drafts", "Archive", "Trash", "Receipts"]);
  assert.equal(folders.find((f) => f.id === "sent")?.special, "\\Sent");
  assert.equal(folders.find((f) => f.id === "folder-receipts")?.special, undefined);

  await writeSnapshot(db, storageFor, tenant, {
    ...(await readSnapshot(db, tenant)),
    messages: [letter("f-read", { unread: false, starred: true }), letter("f-new")],
  });
  const report = await syncFolder(db, tenant, { folder: "inbox" });
  const byId = new Map(report.changes.map((row) => [row.messageId, row]));
  assert.deepEqual(byId.get("f-read")?.flags, ["\\Seen", "\\Flagged"]);
  assert.deepEqual(byId.get("f-new")?.flags, []);
  assert.equal(byId.get("f-new")?.internalDate, "2026-11-20T10:00:00.000Z");
});
