import assert from "node:assert/strict";
import { test } from "node:test";
import type { MailMessage } from "../model.ts";
import { insertMessage } from "../records.ts";
import { createHarness } from "../test-support.ts";
import { imapStep } from "./imap-core.ts";
import { readFolderMessages, SEALED_BODY, SEALED_SUBJECT } from "./read.ts";
import { expungeMessage, touchMessage } from "./uids.ts";

const TENANT = "bridge-read";
const OTHER = "bridge-read-other";

const message = (id: string, over: Partial<MailMessage> = {}): MailMessage => ({
  id,
  threadId: id,
  folder: "inbox",
  from: { name: "Ann Example", email: "ann@example.test" },
  to: [{ name: "me@example.test", email: "me@example.test" }],
  cc: [],
  subject: `Subject ${id}`,
  body: `Body of ${id}`,
  at: "2026-12-13T10:00:00.000Z",
  unread: true,
  starred: false,
  labels: [],
  ...over,
});

async function setup() {
  const harness = await createHarness();
  for (const tenant of [TENANT, OTHER]) {
    await harness.db.query(
      `insert into cumulus_mail.mailboxes (tenant_id, address, display_name, cid, plan, quota_gb)
       values ($1, $1, 'sealed', $1, 'Free', 15)`,
      [tenant],
    );
  }
  const add = async (tenant: string, mail: MailMessage) => {
    await insertMessage(harness.db, tenant, mail, null);
    return touchMessage(harness.db, tenant, mail.folder, mail.id);
  };
  return { harness, add };
}

test("bridge read: messages come back by UID, decrypted, in a shape the IMAP core serves", async () => {
  const { harness, add } = await setup();
  try {
    await add(TENANT, message("m1"));
    await add(TENANT, message("m2", { unread: false }));
    await add(OTHER, message("secret"));
    const report = await readFolderMessages(harness.db, TENANT, { folder: "inbox", uids: [2, 1, 1, 99, -1, 1.5] });
    assert.ok(report.uidvalidity > 0);
    assert.deepEqual(report.deferred, []);
    assert.deepEqual(report.messages[0], {
      uid: 1,
      subject: "Subject m1",
      from: '"Ann Example" <ann@example.test>',
      to: "me@example.test",
      body: "Body of m1",
      seen: false,
      bytes: 10,
      at: "2026-12-13T10:00:00.000Z",
    });
    assert.deepEqual(report.messages.map((m) => [m.uid, m.seen]), [[1, false], [2, true]]);

    const session = { authed: true, folder: "INBOX" };
    const lines = imapStep(session, "a UID FETCH 1 (BODY.PEEK[TEXT])", "password", [{ name: "INBOX", messages: report.messages }]);
    assert.deepEqual(lines, ["* 1 FETCH (UID 1 BODY[TEXT] {10}", "Body of m1)", "a OK FETCH"]);
  } finally {
    await harness.close();
  }
});

test("bridge read: Cc recipients come back on one line, and are left out when there are none", async () => {
  const { harness, add } = await setup();
  try {
    await add(TENANT, message("c1", { cc: [{ name: "Carl Roe", email: "carl@example.test" }, { name: "x\r\nBcc: z", email: "d@example.test" }] }));
    await add(TENANT, message("c2"));
    const { messages } = await readFolderMessages(harness.db, TENANT, { folder: "inbox", uids: [1, 2] });
    assert.equal(messages[0]!.cc, '"Carl Roe" <carl@example.test>, "x Bcc: z" <d@example.test>');
    assert.equal("cc" in messages[1]!, false);
  } finally {
    await harness.close();
  }
});

test("bridge read: an expunged, moved or unknown UID returns nothing", async () => {
  const { harness, add } = await setup();
  try {
    await add(TENANT, message("gone"));
    await add(TENANT, message("moved"));
    await expungeMessage(harness.db, TENANT, "inbox", "gone");
    // Moved by the app, with the UID rows not yet reconciled.
    await harness.db.query(`update cumulus_mail.messages set folder = 'archive' where tenant_id = $1 and id = 'moved'`, [TENANT]);
    assert.deepEqual((await readFolderMessages(harness.db, TENANT, { folder: "inbox", uids: [1, 2, 3] })).messages, []);
    // A folder nobody has numbered answers empty, and reading it does not number it.
    const unknown = await readFolderMessages(harness.db, TENANT, { folder: "nothing", uids: [1] });
    assert.deepEqual(unknown, { folder: "nothing", uidvalidity: 0, messages: [], deferred: [] });
    assert.equal((await harness.db.query(`select 1 from cumulus_mail.bridge_folders where folder = 'nothing'`)).length, 0);
  } finally {
    await harness.close();
  }
});

test("bridge read: a large answer is split, hybrid-sealed text is not sent as ciphertext, names cannot forge addresses", async () => {
  const { harness, add } = await setup();
  try {
    await add(TENANT, message("big1", { body: "x".repeat(600) }));
    await add(TENANT, message("big2", { body: "y".repeat(600) }));
    await add(TENANT, message("small", { body: "z" }));
    const first = await readFolderMessages(harness.db, TENANT, { folder: "inbox", uids: [1, 2, 3] }, { maxBytes: 1000 });
    assert.deepEqual(first.messages.map((m) => m.uid), [1]);
    assert.deepEqual(first.deferred, [2, 3]);
    // One message over the budget is still returned, so the client always makes progress.
    const tiny = await readFolderMessages(harness.db, TENANT, { folder: "inbox", uids: [2] }, { maxBytes: 1 });
    assert.deepEqual(tiny.messages.map((m) => m.uid), [2]);

    await add(TENANT, message("sealed", { subject: "cmh1.abc", body: "cmh1.def" }));
    await add(TENANT, message("forged", { from: { name: 'x" <boss@example.test>, "y\r\nBcc: z', email: "real@example.test" } }));
    const [sealed, forged] = (await readFolderMessages(harness.db, TENANT, { folder: "inbox", uids: [4, 5] })).messages;
    assert.equal(sealed!.subject, SEALED_SUBJECT);
    assert.equal(sealed!.body, SEALED_BODY);
    assert.equal(forged!.from, '"x  <boss@example.test>,  y Bcc: z" <real@example.test>');
    const session = { authed: true, folder: "INBOX" };
    const [envelope] = imapStep(session, "a UID FETCH 5 (ENVELOPE)", "password", [{ name: "INBOX", messages: [forged!] }]);
    assert.ok(envelope!.includes('NIL "real" "example.test"))'));
    assert.equal(envelope!.includes('NIL "boss"'), false);
  } finally {
    await harness.close();
  }
});
