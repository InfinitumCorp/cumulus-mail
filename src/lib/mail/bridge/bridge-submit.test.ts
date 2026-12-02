import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverPending } from "../delivery.ts";
import { openMailbox } from "../mailbox.ts";
import { createHarness, profile } from "../test-support.ts";
import { bridgeSubmitEnabled, submitMessage } from "./submit.ts";
import { appendSentCopy, BridgeWriteError } from "./write.ts";

const KEY = process.env.MAIL_BLOB_KEY;
const SUBMIT = { MAIL_BRIDGE: "on", MAIL_BRIDGE_WRITE: "on", MAIL_BRIDGE_SUBMIT: "on", MAIL_BLOB_KEY: KEY };

const mail = (lines: string[]) => new TextEncoder().encode([...lines, "Content-Type: text/plain", "", "Hello from Thunderbird."].join("\r\n"));

async function pair(sender: string) {
  const harness = await createHarness();
  await openMailbox(harness.db, sender, profile(sender, `${sender}@cumuluscloud.app`, "Ada"));
  await openMailbox(harness.db, `${sender}-peer`, profile(`${sender}-peer`, `${sender}-peer@cumuluscloud.app`, "Peer"));
  return harness;
}

const copiesFor = async (harness: Awaited<ReturnType<typeof createHarness>>, tenant: string) =>
  (await harness.db.query<{ id: string }>(`select id from cumulus_mail.messages where tenant_id = $1`, [tenant])).length;

const reject = (fn: () => Promise<unknown>, code: string) =>
  assert.rejects(fn, (e: unknown) => e instanceof BridgeWriteError && e.code === code, code);

test("submission is off unless MAIL_BRIDGE_SUBMIT=on as well as both bridge switches", () => {
  assert.equal(bridgeSubmitEnabled({}), false);
  assert.equal(bridgeSubmitEnabled({ MAIL_BRIDGE: "on", MAIL_BRIDGE_SUBMIT: "on" }), false);
  assert.equal(bridgeSubmitEnabled({ MAIL_BRIDGE: "on", MAIL_BRIDGE_WRITE: "on" }), false);
  assert.equal(bridgeSubmitEnabled(SUBMIT), true);
});

test("a submitted message is filed in Sent and delivered once; a retry and the client's APPENDed copy are the same message", async () => {
  const harness = await pair("bs-send");
  try {
    const headers = [
      "From: Ada <bs-send@cumuluscloud.app>",
      "To: Peer <bs-send-peer@cumuluscloud.app>",
      "Subject: Lunch",
      "Message-ID: <abc.123@thunderbird.local>",
      "Date: Tue, 10 Nov 2026 09:30:00 +0000",
    ];
    const raw = mail(headers);
    await reject(
      () => submitMessage(harness.db, harness.storageFor, "bs-send", { raw, recipients: ["bs-send-peer@cumuluscloud.app"] }, { env: { ...SUBMIT, MAIL_BRIDGE_SUBMIT: "" } }),
      "not_allowed",
    );
    const sent = await submitMessage(harness.db, harness.storageFor, "bs-send", { raw, recipients: ["<BS-Send-Peer@cumuluscloud.app>"] }, { env: SUBMIT });
    assert.equal(sent.duplicate, false);
    assert.ok(sent.messageId.startsWith("sm-"));
    assert.ok(sent.uid > 0);
    assert.deepEqual(sent.delivery.map((hop) => [hop.email, hop.status]), [["bs-send-peer@cumuluscloud.app", "inside"]]);
    assert.equal(await copiesFor(harness, "bs-send-peer"), 1);
    const row = (await harness.db.query<{ folder: string; unread: boolean }>(
      `select folder, unread from cumulus_mail.messages where tenant_id = 'bs-send' and id = $1`,
      [sent.messageId],
    ))[0]!;
    assert.deepEqual({ folder: row.folder, unread: row.unread }, { folder: "sent", unread: false });

    const retry = await submitMessage(harness.db, harness.storageFor, "bs-send", { raw, recipients: ["bs-send-peer@cumuluscloud.app"] }, { env: SUBMIT });
    assert.deepEqual({ id: retry.messageId, duplicate: retry.duplicate, uid: retry.uid }, { id: sent.messageId, duplicate: true, uid: sent.uid });
    await deliverPending(harness.db, harness.storageFor, "bs-send");
    assert.equal(await copiesFor(harness, "bs-send-peer"), 1, "delivered once");

    // Thunderbird's Sent copy carries extra headers, so its bytes differ; the Message-ID is the same.
    const copy = mail(["X-Mozilla-Draft-Info: internal/draft; vcard=0", ...headers]);
    const appended = await appendSentCopy(harness.db, harness.storageFor, "bs-send", { folder: "sent", raw: copy }, { env: SUBMIT });
    assert.deepEqual({ id: appended.messageId, duplicate: appended.duplicate, uid: appended.uid }, { id: sent.messageId, duplicate: true, uid: sent.uid });
    const inSent = await harness.db.query(`select id from cumulus_mail.messages where tenant_id = 'bs-send' and folder = 'sent'`);
    assert.equal(inSent.length, 1);
  } finally {
    await harness.close();
  }
});

test("submission refuses another person's From, Bcc, an envelope that leaves out a Cc, and bad recipients", async () => {
  const harness = await pair("bs-refuse");
  try {
    const own = (extra: string[] = []) =>
      mail(["From: Ada <bs-refuse@cumuluscloud.app>", "To: Peer <bs-refuse-peer@cumuluscloud.app>", ...extra, "Subject: Hi", "Message-ID: <r1@local>"]);
    const send = (raw: Uint8Array, recipients: string[]) => submitMessage(harness.db, harness.storageFor, "bs-refuse", { raw, recipients }, { env: SUBMIT });
    await reject(
      () => send(mail(["From: CEO <ceo@bank.example>", "To: Peer <bs-refuse-peer@cumuluscloud.app>", "Subject: Wire"]), ["bs-refuse-peer@cumuluscloud.app"]),
      "not_own_address",
    );
    await reject(() => send(own(), ["bs-refuse-peer@cumuluscloud.app", "hidden@example.org"]), "bcc_unsupported");
    await reject(() => send(own(["Cc: Other <other@example.org>"]), ["bs-refuse-peer@cumuluscloud.app"]), "bad_recipients");
    await reject(() => send(own(), []), "bad_recipients");
    await reject(() => send(own(), ["not an address"]), "bad_recipients");
    await reject(() => send(new Uint8Array(), ["bs-refuse-peer@cumuluscloud.app"]), "bad_message");
    await reject(
      () => submitMessage(harness.db, harness.storageFor, "bs-refuse", { raw: own(), recipients: ["bs-refuse-peer@cumuluscloud.app"] }, { env: { ...SUBMIT, MAIL_BRIDGE_APPEND_BYTES: "10" } }),
      "too_large",
    );
    assert.equal(await copiesFor(harness, "bs-refuse-peer"), 0);
    assert.deepEqual(await harness.db.query(`select 1 from cumulus_mail.messages where tenant_id = 'bs-refuse' and id like 'sm-%'`), []);
  } finally {
    await harness.close();
  }
});
