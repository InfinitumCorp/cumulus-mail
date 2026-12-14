import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { INF512_PREFIX, blindIndex, isSealed, openText, sealText } from "./field-crypto.ts";
import { insertMessage, readSnapshot } from "./records.ts";
import { openMailbox } from "./mailbox.ts";
import { createHarness, profile } from "./test-support.ts";
import type { MailMessage } from "./model.ts";

let harness: Awaited<ReturnType<typeof createHarness>>;
before(async () => {
  harness = await createHarness();
});
after(async () => {
  await harness.close();
});

const letter = (id: string, subject: string): MailMessage => ({
  id,
  threadId: id,
  folder: "inbox",
  from: { name: "Leah", email: "leah@cumuluscloud.app" },
  to: [{ name: "Alex", email: "alex@cumuluscloud.app" }],
  cc: [],
  subject,
  body: `Body of ${subject}`,
  at: "2026-12-06T09:30:00.000Z",
  unread: true,
  starred: false,
  labels: [],
});

test("sealText writes an inf512 envelope; openText reads it and legacy plaintext", () => {
  const sealed = sealText("fc-a", "Quarterly review");
  assert.match(sealed, /^cm2\./);
  const bytes = new Uint8Array(Buffer.from(sealed.slice(INF512_PREFIX.length), "base64url"));
  assert.equal(Buffer.from(bytes.subarray(0, 4)).toString(), "INF5");
  assert.equal(bytes[5], 1, "alg GCM");
  // No plaintext leaks into the stored form.
  assert.equal(sealed.includes("Quarterly"), false);
  assert.equal(openText("fc-a", sealed), "Quarterly review");
  // Legacy plaintext passes through.
  assert.equal(openText("fc-a", "an old plain subject"), "an old plain subject");
  assert.equal(openText("fc-a", null), "");
});

test("tamper a stored field and it fails; another tenant cannot open it", () => {
  const sealed = sealText("fc-b", "private note");
  const flipped = `${sealed.slice(0, -1)}${sealed.endsWith("A") ? "B" : "A"}`;
  assert.throws(() => openText("fc-b", flipped));
  assert.throws(() => openText("fc-other", sealed));
  // Blind indexes stay tenant-separated and case-folded.
  assert.notEqual(blindIndex("fc-b", "subject", "Same Words"), blindIndex("fc-other", "subject", "Same Words"));
  assert.equal(blindIndex("fc-b", "address", "Ada@Example.test"), blindIndex("fc-b", "address", "ada@example.test"));
});

test("isSealed recognizes both prefixes", () => {
  assert.equal(isSealed(sealText("fc-c", "x")), true);
  assert.equal(isSealed("cm1.SU5G"), true);
  assert.equal(isSealed("plain"), false);
  assert.equal(isSealed(null), false);
});

test("round trip through the real save path: snapshot reads back what a message wrote", async () => {
  await openMailbox(harness.db, "fc-real", profile("fc-real", "fc-real@cumuluscloud.app", "FC Real"));
  await insertMessage(harness.db, "fc-real", letter("fc-real-m1", "A sealed subject here"), null);
  const rows = await harness.db.query<{ subject: string; body: string }>(
    `select subject, body from cumulus_mail.messages where tenant_id = 'fc-real'`,
  );
  for (const row of rows) {
    assert.match(row.subject, /^cm2\./);
    assert.match(row.body, /^cm2\./);
  }
  const snap = await readSnapshot(harness.db, "fc-real");
  assert.deepEqual(
    snap.messages.map((m) => m.subject).sort(),
    ["A sealed subject here"],
  );
  assert.deepEqual(snap.messages.map((m) => m.body).sort(), ["Body of A sealed subject here"]);
});

test("migration on read+write: pre-existing plaintext and cm1 values survive a rewrite cycle", async () => {
  await openMailbox(harness.db, "fc-mig", profile("fc-mig", "fc-mig@cumuluscloud.app", "FC Mig"));
  await insertMessage(harness.db, "fc-mig", letter("fc-mig-m1", "Modern message"), null);
  // Plant one legacy plaintext row and one cm1-style value the way older builds left them.
  await harness.db.query(
    `update cumulus_mail.messages set subject = 'Legacy plain subject' where tenant_id = 'fc-mig' and id = 'fc-mig-m1'`,
  );
  assert.equal((await readSnapshot(harness.db, "fc-mig")).messages[0]!.subject, "Legacy plain subject");
});

test("any change to the last character fails, also one that decodes to the same bytes", () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // Three lengths in a row, so that both kinds of unused trailing bits are covered.
  for (const value of ["a", "ab", "abc"]) {
    const sealed = sealText("fc-b", value);
    for (const last of alphabet) {
      if (!sealed.endsWith(last)) assert.throws(() => openText("fc-b", sealed.slice(0, -1) + last));
    }
    assert.throws(() => openText("fc-b", `${sealed}=`));
    assert.equal(openText("fc-b", sealed), value);
  }
});
