import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openMailbox, writeSnapshot } from "../mailbox.ts";
import type { MailMessage } from "../model.ts";
import { readSnapshot } from "../records.ts";
import { createHarness, profile } from "../test-support.ts";
import { parseCriteria, searchByUid } from "./search.ts";
import { changesSince } from "./uids.ts";

let harness: Awaited<ReturnType<typeof createHarness>>;
const bridgeWas = process.env.MAIL_BRIDGE;
before(async () => {
  process.env.MAIL_BRIDGE = "on"; // UIDs are only assigned while the bridge is on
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
  to: [{ name: "Bea", email: "bsearch@cumuluscloud.app" }],
  cc: [],
  subject: "Hello",
  body: "Nothing here.",
  at: "2026-11-20T10:00:00.000Z",
  unread: false,
  starred: false,
  labels: [],
  ...extra,
});

test("criteria: known keys only, typed, dates as YYYY-MM-DD", () => {
  assert.deepEqual(parseCriteria({ text: "x", seen: false, since: "2026-11-01" }), { text: "x", seen: false, since: "2026-11-01" });
  assert.deepEqual(parseCriteria({ header: "x" }), { error: "unsupported_key" });
  assert.deepEqual(parseCriteria({ seen: "yes" }), { error: "bad_seen" });
  assert.deepEqual(parseCriteria({ since: "2026-13-45" }), { error: "bad_since" });
  assert.deepEqual(parseCriteria({ since: "yesterday" }), { error: "bad_since" });
  assert.deepEqual(parseCriteria([]), { error: "bad_criteria" });
  assert.deepEqual(parseCriteria({ subject: 5 }), { error: "bad_subject" });
});

test("UID SEARCH over one folder: words per field, flags, dates, and nothing of another folder or mailbox", async () => {
  const { db, storageFor } = harness;
  const tenant = "bsearch-bea";
  await openMailbox(db, tenant, profile(tenant, "bsearch@cumuluscloud.app", "Bea"));
  await writeSnapshot(db, storageFor, tenant, {
    ...(await readSnapshot(db, tenant)),
    messages: [
      letter("q-subject", { subject: "November invoice", unread: true }),
      letter("q-body", { body: "The invoice is attached.", starred: true, at: "2026-11-05T09:00:00.000Z" }),
      letter("q-sender", { from: { name: "Invoice Desk", email: "desk@vendor.example" } }),
      letter("q-ru", { subject: "Счёт за ноябрь", at: "2026-11-28T12:00:00.000Z" }),
      letter("q-sent", { folder: "sent", subject: "November invoice" }),
    ],
  });
  const inbox = await changesSince(db, tenant, "inbox", 0, 100);
  const uid = (id: string) => inbox.find((row) => row.messageId === id)!.uid;
  const find = async (criteria: Parameters<typeof searchByUid>[3], folder = "inbox") =>
    (await searchByUid(db, tenant, folder, criteria)).uids;

  assert.deepEqual(await find({ text: "invoice" }), [uid("q-subject"), uid("q-body"), uid("q-sender")].sort((a, b) => a - b));
  assert.deepEqual(await find({ subject: "invoice" }), [uid("q-subject")]);
  assert.deepEqual(await find({ from: "invoice" }), [uid("q-sender")]);
  assert.deepEqual(await find({ body: "invoice attached" }), [uid("q-body")]);
  assert.deepEqual(await find({ subject: "ноябрь" }), [uid("q-ru")]);
  // Whole words only: a prefix is not a match (documented limit).
  assert.deepEqual(await find({ subject: "invo" }), []);
  // Nothing searchable matches nothing, not everything.
  assert.deepEqual(await find({ text: "!" }), []);
  // Flags and dates, alone and with words.
  assert.deepEqual(await find({ seen: false }), [uid("q-subject")]);
  assert.deepEqual(await find({ flagged: true, text: "invoice" }), [uid("q-body")]);
  assert.deepEqual(await find({ before: "2026-11-10" }), [uid("q-body")]);
  assert.deepEqual(await find({ since: "2026-11-28" }), [uid("q-ru")]);
  assert.equal((await find({})).length, 4);
  // Sent has its own UIDs; the inbox never answers with them.
  const sent = await changesSince(db, tenant, "sent", 0, 100);
  assert.deepEqual(await find({ subject: "invoice" }, "sent"), [sent[0]!.uid]);
  // Another mailbox's search sees nothing of this one.
  assert.deepEqual((await searchByUid(db, "bsearch-eve", "inbox", { text: "invoice" })).uids, []);
});
