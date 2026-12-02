import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { bytesToBase64 } from "../bytes.ts";
import { openMailbox, writeSnapshot } from "../mailbox.ts";
import type { MailMessage } from "../model.ts";
import { readSnapshot } from "../records.ts";
import { createHarness, profile } from "../test-support.ts";
import { fetchByUid } from "./fetch.ts";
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

function letter(id: string, extra: Partial<MailMessage> = {}): MailMessage {
  return {
    id,
    threadId: id,
    folder: "inbox",
    from: { name: "Ada", email: "ada@example.com" },
    to: [{ name: "Bea", email: "bea@cumuluscloud.app" }],
    cc: [],
    subject: "Привет",
    body: "Тело письма",
    at: "2026-11-30T10:00:00.000Z",
    unread: false,
    starred: true,
    labels: [],
    ...extra,
  };
}

test("the bridge reads a folder's messages by UID, with flags and attachments, and nothing of another folder's", async () => {
  const { db, storageFor } = harness;
  const tenant = "fetch-bea";
  await openMailbox(db, tenant, profile(tenant, `${tenant}@cumuluscloud.app`, "Bea"));
  const file = { id: "att-1", name: "a.txt", size: 5, contentType: "text/plain", dataBase64: bytesToBase64(new TextEncoder().encode("hello")) };
  await writeSnapshot(db, storageFor, tenant, {
    ...(await readSnapshot(db, tenant)),
    messages: [letter("m-in", { attachments: [file] }), letter("m-unread", { unread: true, starred: false }), letter("m-sent", { folder: "sent" })],
  });
  const inbox = await changesSince(db, tenant, "inbox", 0, 100);
  const sent = await changesSince(db, tenant, "sent", 0, 100);
  const uidOf = (id: string) => inbox.find((row) => row.messageId === id)!.uid;

  const result = await fetchByUid(db, storageFor(tenant), tenant, "inbox", [uidOf("m-in"), uidOf("m-unread"), 999, sent[0]!.uid + 1000]);
  assert.equal(result.messages.length, 2);
  const first = result.messages.find((m) => m.uid === uidOf("m-in"))!;
  assert.deepEqual(first.flags, ["\\Seen", "\\Flagged"]);
  const text = Buffer.from(first.rfc822Base64, "base64").toString("utf8");
  assert.match(text, /^From: "Ada" <ada@example.com>/);
  assert.match(text, /multipart\/mixed/);
  assert.match(text, /filename="a.txt"/);
  assert.deepEqual(result.messages.find((m) => m.uid === uidOf("m-unread"))!.flags, []);

  // A UID that only exists in Sent answers nothing in the inbox.
  const sentOnly = sent[0]!.uid + 1000;
  assert.deepEqual((await fetchByUid(db, storageFor(tenant), tenant, "inbox", [sentOnly])).messages, []);
  // Another mailbox with the same UIDs gets nothing of this one.
  assert.deepEqual((await fetchByUid(db, storageFor("fetch-eve"), "fetch-eve", "inbox", [uidOf("m-in")])).messages, []);
  // A byte budget answers the first message and leaves the rest for another call.
  const tight = await fetchByUid(db, storageFor(tenant), tenant, "inbox", [uidOf("m-in"), uidOf("m-unread")], { maxBytes: 10 });
  assert.equal(tight.messages.length, 1);
  assert.equal(tight.more.length, 1);
});
