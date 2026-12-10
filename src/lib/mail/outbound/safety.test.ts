import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { openMailbox, writeSnapshot } from "../mailbox.ts";
import type { MailMessage } from "../model.ts";
import { readSnapshot } from "../records.ts";
import type { MailboxSnapshot } from "../snapshot.ts";
import { createHarness, establishedSender, profile } from "../test-support.ts";
import { configureOutbound } from "./config.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { enqueueOutbound, processOutboundQueue } from "./queue.ts";
import {
  BURST_RECIPIENTS,
  DEFAULT_MAX_RECIPIENTS,
  markSendVerified,
  maxRecipientsFromEnv,
  newAccountsHourlyFromEnv,
  outsideRecipients,
  outboundSafety,
  PAUSE_MS,
  pauseSending,
  resumeSending,
  spamScore,
  SPAM_THRESHOLD,
  warmupLimits,
} from "./safety.ts";
import { createMemoryTransport } from "./transport.ts";

let harness: Awaited<ReturnType<typeof createHarness>>;
before(async () => {
  harness = await createHarness();
});
after(async () => {
  configureOutbound(undefined);
  await harness.close();
});
afterEach(() => configureOutbound(undefined));

const msg = (subject: string, body: string, to = 1): Pick<MailMessage, "subject" | "body" | "to" | "cc"> => ({
  subject,
  body,
  to: Array.from({ length: to }, (_, i) => ({ name: `R${i}`, email: `r${i}@example.org` })),
  cc: [],
});
const ordinary = msg("Lunch on Friday?", "Hi Bea, are you free for lunch on Friday? The usual place at 1pm. — Ada");
const phishing = msg(
  "URGENT: VERIFY YOUR ACCOUNT NOW!!!",
  "Your account will be closed. Click here to verify your password immediately: https://bit.ly/x1 http://192.0.2.4/login",
);

async function mailbox(tenant: string, options: { verified?: boolean; ageDays?: number } = {}) {
  await openMailbox(harness.db, tenant, profile(tenant, `${tenant}@cumuluscloud.app`));
  if (options.verified) await markSendVerified(harness.db, tenant);
  if (options.ageDays) {
    await harness.db.query(`update cumulus_mail.mailboxes set created_at = now() - make_interval(days => $2) where tenant_id = $1`, [tenant, options.ageDays]);
  }
}

async function queueRows(tenant: string, n: number) {
  for (let i = 0; i < n; i += 1) {
    await harness.db.query(
      `insert into cumulus_mail.outbound_queue (tenant_id, id, message_id, recipient, recipient_bidx, mail_from, raw, status)
       values ($1, $2, $2, 'x', $2, 'x', '', 'sent')`,
      [tenant, `${tenant}-q${i}`],
    );
  }
}

test("warm-up: a new mailbox starts at 10/h and 20/day and reaches the configured caps after a week", () => {
  assert.deepEqual(warmupLimits(DEFAULT_LIMITS, 0), { hourly: 10, daily: 20 });
  assert.deepEqual(warmupLimits(DEFAULT_LIMITS, 2.5), { hourly: 20, daily: 50 });
  assert.deepEqual(warmupLimits(DEFAULT_LIMITS, 6.9), { hourly: 50, daily: 150 });
  assert.deepEqual(warmupLimits(DEFAULT_LIMITS, 7), DEFAULT_LIMITS);
  assert.deepEqual(warmupLimits({ hourly: 5, daily: 10 }, 0), { hourly: 5, daily: 10 }, "never above the configured caps");
});

test("spam score: ordinary mail scores 0; phishing-shaped mail crosses the threshold", () => {
  assert.equal(spamScore(ordinary).score, 0);
  assert.equal(spamScore(msg("Report", "Numbers attached, see https://example.org/q3")).score, 0);
  const bad = spamScore(phishing);
  assert.ok(bad.score >= SPAM_THRESHOLD, `${bad.score}: ${bad.signals.join(", ")}`);
  assert.ok(bad.signals.includes("link shortener") && bad.signals.includes("subject in capitals") && bad.signals.includes("link to a bare IP"));
  assert.ok(spamScore(msg("Hi", "x", 25)).signals.includes("many recipients on one message"));
});

test("an unverified account cannot send outside Cumulus; verifying it lifts that", async () => {
  await mailbox("sf-unver");
  const held = await outboundSafety(harness.db, "sf-unver", ordinary, DEFAULT_LIMITS);
  assert.deepEqual(held, { allowed: false, reason: "Held in the outbox. Verify your Cumulus ID email to send outside Cumulus." });
  await markSendVerified(harness.db, "sf-unver");
  const ok = await outboundSafety(harness.db, "sf-unver", ordinary, DEFAULT_LIMITS);
  assert.deepEqual(ok, { allowed: true, limits: { hourly: 10, daily: 20 } }, "verified, but still in warm-up on day 0");
});

test("a burst of spam-shaped mail pauses outside sending for a day, with the reason; ordinary bursts do not", async () => {
  const now = new Date();
  await mailbox("sf-burst", { verified: true, ageDays: 30 });
  await queueRows("sf-burst", BURST_RECIPIENTS);
  // A burst of ordinary mail (a newsletter to friends, a busy day) is allowed, at full caps.
  assert.deepEqual(await outboundSafety(harness.db, "sf-burst", ordinary, DEFAULT_LIMITS, now), { allowed: true, limits: DEFAULT_LIMITS });
  // The same burst with a spam-shaped message pauses it.
  const paused = await outboundSafety(harness.db, "sf-burst", phishing, DEFAULT_LIMITS, now);
  assert.equal(paused.allowed, false);
  assert.match((paused as { reason: string }).reason, /^Held in the outbox\. Sending outside Cumulus is paused until .+ UTC: many messages in a few minutes, and this one looks like spam \(.+\)\. If this is a mistake, contact support\.$/);
  // While paused, even ordinary mail is held, with the same notice.
  const after = await outboundSafety(harness.db, "sf-burst", ordinary, DEFAULT_LIMITS, new Date(now.getTime() + 60_000));
  assert.equal(after.allowed, false);
  assert.match((after as { reason: string }).reason, /paused until/);
  // After the pause (and once the burst is over), sending resumes.
  await harness.db.query(`delete from cumulus_mail.outbound_queue where tenant_id = 'sf-burst'`);
  const later = await outboundSafety(harness.db, "sf-burst", ordinary, DEFAULT_LIMITS, new Date(now.getTime() + PAUSE_MS + 60_000));
  assert.equal(later.allowed, true);
});

test("in delivery: an unverified mailbox's outside mail is held with the notice, and nothing is queued", async () => {
  const { db, storageFor } = harness;
  const transport = createMemoryTransport();
  configureOutbound({ transport, dkim: null });
  const ada = profile("sf-deliv", "sf.deliv@cumuluscloud.app", "Ada");
  await openMailbox(db, "sf-deliv", ada);
  const snapshot = (messages: MailMessage[]): MailboxSnapshot => ({ me: ada, messages, aliases: [], briefs: {}, tasks: [], contacts: [], signature: "", rules: [] });
  const sent: MailMessage = {
    id: "sfd-1", threadId: "sfd-1", folder: "sent", from: { name: "Ada", email: ada.email }, to: [{ name: "Bea", email: "bea@example.org" }],
    cc: [], subject: "Hello", body: "Hello Bea", at: "2026-11-13T10:00:00.000Z", unread: false, starred: false, labels: [],
  };
  await writeSnapshot(db, storageFor, "sf-deliv", snapshot([sent]));
  const hop = (await readSnapshot(db, "sf-deliv")).messages.find((m) => m.id === "sfd-1")?.delivery?.[0]?.detail;
  assert.equal(hop, "Held in the outbox. Verify your Cumulus ID email to send outside Cumulus.");
  assert.equal(transport.sent.length, 0);
  assert.deepEqual(await db.query(`select 1 from cumulus_mail.outbound_queue where tenant_id = 'sf-deliv'`), []);
  // An established, verified sender's mail goes out.
  await establishedSender(db, "sf-deliv");
  await writeSnapshot(db, storageFor, "sf-deliv", snapshot([{ ...sent, id: "sfd-2", threadId: "sfd-2" }]));
  assert.equal(transport.sent.length, 1);
});

test("one message can go to at most 50 people outside; more is held, inside and repeated addresses do not count", async () => {
  await mailbox("cap-a", { verified: true, ageDays: 30 });
  assert.equal(DEFAULT_MAX_RECIPIENTS, 50);
  assert.equal(maxRecipientsFromEnv({ MAIL_OUTBOUND_MAX_RECIPIENTS: "10" }), 10);
  assert.equal(maxRecipientsFromEnv({ MAIL_OUTBOUND_MAX_RECIPIENTS: "nonsense" }), 50);
  assert.equal((await outboundSafety(harness.db, "cap-a", msg("Team", ordinary.body, 50), DEFAULT_LIMITS)).allowed, true);
  const many = { ...msg("Team", ordinary.body, 30), cc: Array.from({ length: 21 }, (_, i) => ({ name: `C${i}`, email: `c${i}@example.org` })) };
  assert.equal(outsideRecipients(many), 51);
  const held = await outboundSafety(harness.db, "cap-a", many, DEFAULT_LIMITS);
  assert.equal(held.allowed, false);
  assert.match(held.allowed ? "" : held.reason, /more people outside Cumulus than one message may/);
  // An announcement to 60 colleagues and one outside address, with a repeated address, is not a list.
  const internal = {
    ...ordinary,
    to: Array.from({ length: 60 }, (_, i) => ({ name: `K${i}`, email: `k${i}@cumuluscloud.app` })),
    cc: [{ name: "X", email: "x@example.org" }, { name: "X again", email: "X@Example.org" }],
  };
  assert.equal(outsideRecipients(internal), 1);
  assert.equal((await outboundSafety(harness.db, "cap-a", internal, DEFAULT_LIMITS)).allowed, true);
});

test("the admin kill switch holds mail already queued, and resuming releases it", async () => {
  await mailbox("kill-a", { verified: true, ageDays: 30 });
  await mailbox("kill-b", { verified: true, ageDays: 30 });
  for (const tenant of ["kill-a", "kill-b"]) {
    await enqueueOutbound(harness.db, tenant, { messageId: `m-${tenant}`, from: `${tenant}@cumuluscloud.app`, recipient: `x-${tenant}@example.org`, raw: "Subject: x\r\n\r\ny\r\n" });
  }
  await pauseSending(harness.db, "kill-a", new Date(Date.now() + 3_600_000), "Under review");
  const held = await outboundSafety(harness.db, "kill-a", ordinary, DEFAULT_LIMITS);
  assert.match(held.allowed ? "" : held.reason, /Under review/);

  const transport = createMemoryTransport();
  const config = { transport, dkim: null };
  assert.deepEqual(await processOutboundQueue(harness.db, config, { tenantId: "kill-a" }), { sent: 0, retried: 0, bounced: 0 });
  assert.deepEqual(await processOutboundQueue(harness.db, config, { tenantId: "kill-b" }), { sent: 1, retried: 0, bounced: 0 }, "others still send");

  assert.equal(await resumeSending(harness.db, "kill-a"), true);
  assert.equal(await resumeSending(harness.db, "kill-a"), false);
  assert.deepEqual(await processOutboundQueue(harness.db, config, { tenantId: "kill-a" }), { sent: 1, retried: 0, bounced: 0 });
  assert.equal((await outboundSafety(harness.db, "kill-a", ordinary, DEFAULT_LIMITS)).allowed, true);
});

test("an expired pause no longer holds the queue", async () => {
  await mailbox("kill-c", { verified: true, ageDays: 30 });
  await enqueueOutbound(harness.db, "kill-c", { messageId: "m-c", from: "kill-c@cumuluscloud.app", recipient: "c@example.org", raw: "Subject: x\r\n\r\ny\r\n" });
  await pauseSending(harness.db, "kill-c", new Date(Date.now() - 1_000), "old");
  const report = await processOutboundQueue(harness.db, { transport: createMemoryTransport(), dkim: null }, { tenantId: "kill-c" });
  assert.equal(report.sent, 1);
});

test("a wave of new mailboxes is bounded as a whole, while established mailboxes still send", async () => {
  assert.equal(newAccountsHourlyFromEnv({}), null, "off unless set: in launch week every mailbox is new");
  assert.equal(newAccountsHourlyFromEnv({ MAIL_OUTBOUND_NEW_ACCOUNTS_HOURLY: "5" }), 5);
  for (const tenant of ["wave-1", "wave-2", "wave-3"]) await mailbox(tenant, { verified: true });
  await mailbox("wave-old", { verified: true, ageDays: 30 });
  await queueRows("wave-1", 2);
  await queueRows("wave-2", 2);
  assert.equal((await outboundSafety(harness.db, "wave-3", ordinary, DEFAULT_LIMITS, new Date(), 50, null)).allowed, true, "off: never held");
  const busy = await outboundSafety(harness.db, "wave-3", ordinary, DEFAULT_LIMITS, new Date(), 50, 4);
  assert.equal(busy.allowed, false);
  assert.match(busy.allowed ? "" : busy.reason, /under a week old waits/);
  assert.equal((await outboundSafety(harness.db, "wave-3", ordinary, DEFAULT_LIMITS, new Date(), 50, 5)).allowed, true);
  assert.equal((await outboundSafety(harness.db, "wave-old", ordinary, DEFAULT_LIMITS, new Date(), 50, 4)).allowed, true, "an established mailbox is not held");
});

test("queue depth leaves paused mailboxes out, so a pause does not page Outbound stuck", async () => {
  const { queueDepth } = await import("./queue.ts");
  await mailbox("depth-a", { verified: true, ageDays: 30 });
  const old = new Date(Date.now() - 2 * 3_600_000);
  await enqueueOutbound(harness.db, "depth-a", { messageId: "d-a", from: "depth-a@cumuluscloud.app", recipient: "d-a@example.org", raw: "x" }, new Date(Date.now() + 86_400_000));
  await harness.db.query(`update cumulus_mail.outbound_queue set created_at = $2 where tenant_id = $1`, ["depth-a", old.toISOString()]);
  const before = await queueDepth(harness.db);
  await pauseSending(harness.db, "depth-a", new Date(Date.now() + 3_600_000), "review");
  const during = await queueDepth(harness.db);
  assert.equal(during.queued, before.queued - 1);
  assert.equal(during.paused, before.paused + 1);
  assert.ok(during.oldestQueuedSeconds <= before.oldestQueuedSeconds);
  await resumeSending(harness.db, "depth-a");
  const after = await queueDepth(harness.db);
  assert.deepEqual({ queued: after.queued, paused: after.paused }, { queued: before.queued, paused: before.paused });
  assert.ok(after.oldestQueuedSeconds >= 7_000, "resumed: its 2-hour-old row counts again");
  await harness.db.query(`delete from cumulus_mail.outbound_queue where tenant_id = $1`, ["depth-a"]);
});

test("queue depth reads only queued and sending rows (sent ones are kept for the limits, and are not counted)", async () => {
  const { queueDepth } = await import("./queue.ts");
  await mailbox("depth-s", { verified: true, ageDays: 30 });
  const before = await queueDepth(harness.db);
  await enqueueOutbound(harness.db, "depth-s", { messageId: "d-s", from: "depth-s@cumuluscloud.app", recipient: "d-s@example.org", raw: "x" }, new Date());
  const queued = await queueDepth(harness.db);
  assert.equal(queued.queued, before.queued + 1);
  await harness.db.query(`update cumulus_mail.outbound_queue set status = 'sent', created_at = now() - interval '3 hours' where tenant_id = $1`, ["depth-s"]);
  const sent = await queueDepth(harness.db);
  assert.deepEqual({ queued: sent.queued, sending: sent.sending, paused: sent.paused }, { queued: before.queued, sending: before.sending, paused: before.paused });
  await harness.db.query(`delete from cumulus_mail.outbound_queue where tenant_id = $1`, ["depth-s"]);
});
