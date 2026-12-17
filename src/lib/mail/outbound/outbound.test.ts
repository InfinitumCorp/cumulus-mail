import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, afterEach, before, test } from "node:test";
import { openMailbox, writeSnapshot } from "../mailbox.ts";
import type { MailMessage } from "../model.ts";
import { readSnapshot } from "../records.ts";
import type { MailboxSnapshot } from "../snapshot.ts";
import { createSuppressionList } from "../suppression.ts";
import { establishedSender, createHarness, profile } from "../test-support.ts";
import { configureOutbound, outboundEnabled, outboundFromEnv, type OutboundConfig } from "./config.ts";
import { buildRawMessage } from "./message.ts";
import { backoffMs, processOutboundQueue } from "./queue.ts";
import { createSmtpTransport, dotStuff, type SmtpSocket } from "./smtp.ts";
import { createMemoryTransport, type OutboundTransport, type RecipientResult } from "./transport.ts";

/** A fake SMTP server: answers each client line from a script and records what it got. */
function scriptedServer(replies: Record<string, string>, greeting = "220 mx.test ESMTP") {
  const received: string[] = [];
  const queue: string[] = [];
  let inData = false;
  let tls = false;
  const push = (reply: string) => queue.push(...reply.split("\n"));
  push(greeting);
  const socket: SmtpSocket = {
    async write(data) {
      received.push(data);
      if (inData) {
        inData = false;
        push(replies["."] ?? "250 2.0.0 queued");
        return;
      }
      const verb = data.trim().split(/[ :]/)[0]!.toUpperCase();
      if (verb === "DATA") inData = true;
      const key = Object.keys(replies).find((name) => data.trim().toUpperCase().startsWith(name.toUpperCase()));
      push(key ? replies[key]! : verb === "QUIT" ? "221 bye" : "250 ok");
    },
    async readLine() {
      const line = queue.shift();
      if (line === undefined) throw new Error("server has nothing to say");
      return line;
    },
    async startTls() {
      tls = true;
    },
    async close() {},
  };
  return { socket, received, isTls: () => tls };
}

function transportFor(server: ReturnType<typeof scriptedServer>, security: "tls" | "starttls" | "none" = "none", user?: string) {
  return createSmtpTransport({ host: "mx.test", port: 587, security, helo: "cumuluscloud.app", user, password: "pw", dial: async () => server.socket });
}

test("SMTP sends one message: EHLO, STARTTLS, AUTH, MAIL, RCPT, DATA with dot-stuffing", async () => {
  const server = scriptedServer({ EHLO: "250-mx.test\n250-STARTTLS\n250 AUTH PLAIN", STARTTLS: "220 go ahead", AUTH: "235 ok", DATA: "354 send" });
  const results = await transportFor(server, "starttls", "relay-user").send({
    from: "ada@cumuluscloud.app",
    to: ["bea@example.org"],
    raw: "Subject: x\r\n\r\n.hidden line\r\nend",
  });
  assert.deepEqual(results.map((result) => result.ok), [true]);
  assert.equal(server.isTls(), true);
  const lines = server.received.map((line) => line.split("\r\n")[0]);
  assert.deepEqual(lines.slice(0, 4), ["EHLO cumuluscloud.app", "STARTTLS", "EHLO cumuluscloud.app", `AUTH PLAIN ${Buffer.from("\0relay-user\0pw").toString("base64")}`]);
  assert.ok(server.received.includes("MAIL FROM:<ada@cumuluscloud.app>\r\n"));
  assert.ok(server.received.includes("RCPT TO:<bea@example.org>\r\n"));
  assert.ok(server.received.some((data) => data.includes("\r\n..hidden line\r\nend\r\n.\r\n")));
  assert.equal(dotStuff(".a\n.b"), "..a\r\n..b\r\n.\r\n");
});

test("SMTP maps 5xx to permanent, 4xx to retry, and refuses a server without STARTTLS", async () => {
  const rejected = await transportFor(scriptedServer({ "RCPT TO:<gone": "550 5.1.1 No such user", DATA: "354 send" })).send({
    from: "ada@cumuluscloud.app",
    to: ["gone@example.org", "busy@example.org"],
    raw: "x",
  });
  const gone = rejected.find((result) => result.recipient === "gone@example.org") as Extract<RecipientResult, { ok: false }>;
  assert.equal(gone.ok, false);
  assert.equal(gone.permanent, true);
  assert.equal(gone.status, "5.1.1");
  assert.equal(rejected.find((result) => result.recipient === "busy@example.org")?.ok, true);

  const later = await transportFor(scriptedServer({ "MAIL FROM": "451 4.3.0 try later" })).send({ from: "ada@cumuluscloud.app", to: ["x@example.org"], raw: "x" });
  assert.equal(later[0]?.ok, false);
  assert.equal((later[0] as Extract<RecipientResult, { ok: false }>).permanent, false);

  const plain = await transportFor(scriptedServer({ EHLO: "250 mx.test" }), "starttls").send({ from: "ada@cumuluscloud.app", to: ["x@example.org"], raw: "x" });
  assert.match((plain[0] as Extract<RecipientResult, { ok: false }>).detail, /STARTTLS/);
  assert.equal((plain[0] as Extract<RecipientResult, { ok: false }>).permanent, false);

  await assert.rejects(async () => {
    const results = await transportFor(scriptedServer({})).send({ from: "bad\r\nRCPT", to: ["x@example.org"], raw: "x" });
    if (!results[0]?.ok) throw new Error((results[0] as { detail: string }).detail);
  }, /invalid address/);
});

test("env config: off without MAIL_SMTP_HOST, validated when on", () => {
  assert.equal(outboundFromEnv({}), null);
  assert.equal(outboundEnabled({}), false);
  assert.equal(outboundEnabled({ MAIL_SMTP_HOST: "smtp.example.org" }), true);
  const on = outboundFromEnv({ MAIL_SMTP_HOST: "smtp.example.org", MAIL_SMTP_PORT: "465" }, async () => {
    throw new Error("must not dial while building config");
  });
  assert.equal(on?.transport.name, "smtp:smtp.example.org");
  assert.equal(on?.dkim, null);
  assert.throws(() => outboundFromEnv({ MAIL_SMTP_HOST: "h", MAIL_SMTP_PORT: "99999" }), /port/);
  assert.throws(() => outboundFromEnv({ MAIL_SMTP_HOST: "h", MAIL_SMTP_SECURITY: "none" }), /tls or starttls/);
  assert.throws(() => outboundFromEnv({ MAIL_SMTP_HOST: "h", MAIL_DKIM_SELECTOR: "s1" }), /MAIL_DKIM_KEY_PATH/);
  assert.equal(outboundFromEnv({ MAIL_OUTBOUND_DEV: "memory" })?.transport.name, "memory");
});

test("backoff doubles from the base and stops at the cap", () => {
  const policy = { baseDelayMs: 1000, maxDelayMs: 5000 };
  assert.deepEqual([1, 2, 3, 4, 5].map((attempt) => backoffMs(attempt, policy)), [1000, 2000, 4000, 5000, 5000]);
});

test("the outgoing message is plain RFC 5322 with encoded non-ASCII headers", () => {
  const raw = buildRawMessage(
    {
      id: "m-1",
      threadId: "m-1",
      folder: "sent",
      from: { name: "Ada", email: "ada@cumuluscloud.app" },
      to: [{ name: "Zoë", email: "zoe@example.org" }],
      cc: [],
      subject: "Café\r\nBcc: injected@example.org",
      body: "Hello ✓",
      at: "2026-11-01T00:00:00.000Z",
      unread: false,
      starred: false,
      labels: [],
    },
    { name: "Ada", email: "ada@cumuluscloud.app" },
    "cumuluscloud.app",
    new Date("2026-11-12T10:00:00Z"),
  );
  assert.match(raw, /^From: "Ada" <ada@cumuluscloud.app>\r\nTo: =\?UTF-8\?B\?[^?]+\?= <zoe@example.org>\r\n/);
  assert.equal(/\r\nBcc:/i.test(raw), false);
  assert.match(raw, /\r\nMessage-ID: <m-1@cumuluscloud.app>\r\n/);
  assert.match(raw, /\r\nDate: Thu, 12 Nov 2026 10:00:00 \+0000\r\n/);
  const body = raw.split("\r\n\r\n")[1]!;
  assert.equal(Buffer.from(body, "base64").toString("utf8"), "Hello ✓");
});

let harness: Awaited<ReturnType<typeof createHarness>>;

before(async () => {
  harness = await createHarness();
});

afterEach(() => {
  configureOutbound(undefined);
});

after(async () => {
  await harness.close();
});

function snapshot(me: MailboxSnapshot["me"], messages: MailMessage[]): MailboxSnapshot {
  return { me, messages, aliases: [], briefs: {}, tasks: [], contacts: [], signature: "", rules: [] };
}

function sent(id: string, from: string, to: string, extra: Partial<MailMessage> = {}): MailMessage {
  return {
    id,
    threadId: id,
    folder: "sent",
    from: { name: "Ada", email: from },
    to: [{ name: "Out", email: to }],
    cc: [],
    subject: `Subject ${id}`,
    body: `Body ${id}`,
    at: "2026-11-12T10:00:00.000Z",
    unread: false,
    starred: false,
    labels: [],
    ...extra,
  };
}

async function hopFor(tenantId: string, messageId: string): Promise<string | undefined> {
  return (await readSnapshot(harness.db, tenantId)).messages.find((message) => message.id === messageId)?.delivery?.[0]?.detail;
}

test("with no SMTP config, external mail is held exactly as before and nothing is queued", async () => {
  const { db, storageFor } = harness;
  configureOutbound(null);
  const ada = profile("ob-off", "off.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-off", ada);
  await writeSnapshot(db, storageFor, "ob-off", snapshot(ada, [sent("off-1", ada.email, "someone@example.org")]));
  assert.match((await hopFor("ob-off", "off-1")) ?? "", /^Held in the outbox\. This preview does not send outside Cumulus\.$/);
  const rows = await db.query(`select 1 from cumulus_mail.outbound_queue where tenant_id = $1`, ["ob-off"]);
  assert.equal(rows.length, 0);
});

test("with the dev transport, external mail is queued, DKIM-signed and sent once", async () => {
  const { db, storageFor } = harness;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const transport = createMemoryTransport();
  configureOutbound({ transport, dkim: { selector: "sel1", privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() } });
  const ada = profile("ob-dev", "dev.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-dev", ada);
  await establishedSender(db, "ob-dev");
  await writeSnapshot(db, storageFor, "ob-dev", snapshot(ada, [sent("dev-1", "spoof@example.org", "bea@example.org")]));
  assert.equal(transport.sent.length, 1);
  const envelope = transport.sent[0]!;
  assert.equal(envelope.from, ada.email);
  assert.deepEqual(envelope.to, ["bea@example.org"]);
  assert.match(envelope.raw, /^DKIM-Signature: v=1; a=rsa-sha256; c=relaxed\/relaxed; d=cumuluscloud.app; s=sel1;/);
  assert.match(envelope.raw, /\r\nFrom: "Ada" <dev.ob@cumuluscloud.app>\r\n/);
  assert.match((await hopFor("ob-dev", "dev-1")) ?? "", /^Sent by SMTP\./);

  // Saving again does not send again.
  await writeSnapshot(db, storageFor, "ob-dev", await readSnapshot(db, "ob-dev"));
  assert.equal(transport.sent.length, 1);
});

test("a transient failure retries with backoff, then bounces; a permanent one bounces and suppresses", async () => {
  const { db, storageFor } = harness;
  let reply: (to: string) => RecipientResult = (to) => ({ recipient: to, ok: false, permanent: false, status: "4.4.1", detail: "451 4.4.1 timeout" });
  const calls: string[] = [];
  const flaky: OutboundTransport = {
    name: "flaky",
    async send(envelope) {
      calls.push(envelope.to[0]!);
      return envelope.to.map((to) => reply(to));
    },
  };
  const config: OutboundConfig = { transport: flaky, dkim: null };
  configureOutbound(config);
  const ada = profile("ob-retry", "retry.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-retry", ada);
  await establishedSender(db, "ob-retry");
  await writeSnapshot(db, storageFor, "ob-retry", snapshot(ada, [sent("r-1", ada.email, "slow@example.org")]));
  assert.equal(calls.length, 1);
  assert.match((await hopFor("ob-retry", "r-1")) ?? "", /^Retrying after 4\.4\.1\./);

  const policy = { maxAttempts: 3, baseDelayMs: 60_000, maxDelayMs: 600_000 };
  const start = Date.now();
  // Not due yet: nothing happens.
  assert.deepEqual(await processOutboundQueue(db, config, { tenantId: "ob-retry", now: new Date(start + 30_000), policy }), { sent: 0, retried: 0, bounced: 0 });
  assert.deepEqual(await processOutboundQueue(db, config, { tenantId: "ob-retry", now: new Date(start + 61_000), policy }), { sent: 0, retried: 1, bounced: 0 });
  // Third attempt is the last: it becomes a bounce, but a transient one does not suppress.
  assert.deepEqual(await processOutboundQueue(db, config, { tenantId: "ob-retry", now: new Date(start + 10 * 60_000), policy }), { sent: 0, retried: 0, bounced: 1 });
  assert.match((await hopFor("ob-retry", "r-1")) ?? "", /^Bounced \(4\.4\.1\)/);
  assert.equal(await createSuppressionList(db, "ob-retry").has("slow@example.org"), false);

  reply = (to) => ({ recipient: to, ok: false, permanent: true, status: "5.1.1", detail: "550 5.1.1 No such user" });
  await writeSnapshot(db, storageFor, "ob-retry", snapshot(ada, [...(await readSnapshot(db, "ob-retry")).messages, sent("r-2", ada.email, "gone@example.org")]));
  assert.match((await hopFor("ob-retry", "r-2")) ?? "", /^Bounced \(5\.1\.1\)/);
  assert.equal(await createSuppressionList(db, "ob-retry").has("gone@example.org"), true);
  const bounces = await db.query<{ status: string; message_id: string }>(
    `select status, message_id from cumulus_mail.bounces where tenant_id = $1 order by status`,
    ["ob-retry"],
  );
  assert.deepEqual(bounces.map((row) => [row.message_id, row.status]), [["r-1", "4.4.1"], ["r-2", "5.1.1"]]);

  // The relay refusing our sender or IP (a blocklist, 5.7.1) bounces the message, but the address is fine.
  reply = (to) => ({ recipient: to, ok: false, permanent: true, status: "5.7.1", detail: "554 5.7.1 Service unavailable; client host blocked" });
  await writeSnapshot(db, storageFor, "ob-retry", snapshot(ada, [...(await readSnapshot(db, "ob-retry")).messages, sent("r-3", ada.email, "fine@example.org")]));
  assert.match((await hopFor("ob-retry", "r-3")) ?? "", /^Bounced \(5\.7\.1\)/);
  assert.equal(await createSuppressionList(db, "ob-retry").has("fine@example.org"), false);
});

test("a row dropped while it is being sent (its mailbox closed) is not queued again by a 4xx retry", async () => {
  const { db, storageFor } = harness;
  configureOutbound(null);
  const ada = profile("ob-drop", "drop.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-drop", ada);
  await establishedSender(db, "ob-drop");
  const dropping: OutboundTransport = {
    name: "dropping",
    async send(envelope) {
      // What account.deleted does to the mailbox's queue while this send is in flight.
      await db.query(`update cumulus_mail.outbound_queue set status = 'failed', raw = '' where tenant_id = $1`, ["ob-drop"]);
      return envelope.to.map((to) => ({ recipient: to, ok: false, permanent: false, status: "4.4.1", detail: "451 4.4.1 timeout" }));
    },
  };
  const config: OutboundConfig = { transport: dropping, dkim: null };
  configureOutbound(config);
  await writeSnapshot(db, storageFor, "ob-drop", snapshot(ada, [sent("drop-1", ada.email, "slow@example.org")]));
  const rows = await db.query<{ status: string; raw: string }>(`select status, raw from cumulus_mail.outbound_queue where tenant_id = $1`, ["ob-drop"]);
  assert.deepEqual(rows, [{ status: "failed", raw: "" }]);
  assert.deepEqual(await processOutboundQueue(db, config, { tenantId: "ob-drop", now: new Date(Date.now() + 24 * 3_600_000) }), { sent: 0, retried: 0, bounced: 0 });
});

test("attachments go out as multipart/mixed and parse back byte for byte", async () => {
  const { db, storageFor } = harness;
  const transport = createMemoryTransport();
  configureOutbound({ transport, dkim: null });
  const ada = profile("ob-att", "att.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-att", ada);
  await establishedSender(db, "ob-att");
  const pdf = new Uint8Array(70_000).map((_, index) => index % 251);
  await writeSnapshot(db, storageFor, "ob-att", snapshot(ada, [
    sent("att-1", ada.email, "bea@example.org", {
      body: "Two files ✓",
      attachments: [
        { name: "report.pdf", size: pdf.byteLength, contentType: "application/pdf", dataBase64: Buffer.from(pdf).toString("base64") },
        { name: "Résumé \"final\".txt", size: 3, contentType: "text/plain\r\nX-Evil: 1", dataBase64: Buffer.from("abc").toString("base64") },
      ],
    }),
  ]));
  assert.equal(transport.sent.length, 1);
  const raw = transport.sent[0]!.raw;
  assert.match(raw, /\r\nContent-Type: multipart\/mixed; boundary="=_cumulus_/);
  assert.equal(/\r\nX-Evil:/i.test(raw), false);
  assert.ok(raw.split("\r\n").every((line) => line.length <= 998));
  const { parseMime } = await import("../mime.ts");
  const parsed = parseMime(raw);
  assert.equal(parsed.text, "Two files ✓");
  assert.deepEqual(parsed.attachments.map((file) => [file.name, file.contentType, file.bytes.byteLength]), [
    ["report.pdf", "application/pdf", 70_000],
    // The receiver reads the RFC 2231 name (filename*), not the ASCII fallback "R_sum_ _final_.txt".
    ["Résumé _final_.txt", "application/octet-stream", 3],
  ]);
  assert.deepEqual([...parsed.attachments[0]!.bytes.slice(0, 5)], [0, 1, 2, 3, 4]);
  assert.match(raw, /filename\*=UTF-8''R%C3%A9sum%C3%A9%20_final_.txt/);
  assert.match((await hopFor("ob-att", "att-1")) ?? "", /^Sent by SMTP\./);
});

test("two runs at the same time send a queued row once; a row stuck mid-send is picked up later", async () => {
  const { db } = harness;
  const { enqueueOutbound, STALE_SENDING_MS } = await import("./queue.ts");
  const ada = profile("ob-race", "race.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-race", ada);
  await establishedSender(db, "ob-race");
  await enqueueOutbound(db, "ob-race", { messageId: "race-1", from: ada.email, recipient: "bea@example.org", raw: "Subject: x\r\n\r\ny\r\n" });
  const sent: string[] = [];
  const slow: OutboundTransport = {
    name: "slow",
    async send(envelope) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      sent.push(envelope.to[0]!);
      return envelope.to.map((recipient) => ({ recipient, ok: true as const, detail: "250 ok" }));
    },
  };
  const config: OutboundConfig = { transport: slow, dkim: null };
  const [a, b] = await Promise.all([
    processOutboundQueue(db, config, { tenantId: "ob-race" }),
    processOutboundQueue(db, config),
  ]);
  assert.equal(a.sent + b.sent, 1);
  assert.deepEqual(sent, ["bea@example.org"]);

  // Simulate a crash after claiming: the row is 'sending' and nobody finished it.
  await enqueueOutbound(db, "ob-race", { messageId: "race-2", from: ada.email, recipient: "cy@example.org", raw: "Subject: x\r\n\r\ny\r\n" });
  const claimedAt = new Date();
  await db.query(`update cumulus_mail.outbound_queue set status = 'sending', updated_at = $2 where tenant_id = $1 and message_id = 'race-2'`, ["ob-race", claimedAt.toISOString()]);
  assert.equal((await processOutboundQueue(db, config, { tenantId: "ob-race", now: new Date(claimedAt.getTime() + 60_000) })).sent, 0);
  assert.equal((await processOutboundQueue(db, config, { tenantId: "ob-race", now: new Date(claimedAt.getTime() + STALE_SENDING_MS + 1000) })).sent, 1);
  assert.deepEqual(sent, ["bea@example.org", "cy@example.org"]);
});

test("a long batch does not send rows twice: each is re-claimed just before it is sent", async (t) => {
  const { db } = harness;
  const { enqueueOutbound, STALE_SENDING_MS } = await import("./queue.ts");
  const ada = profile("ob-batch", "batch.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-batch", ada);
  const base = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => base + elapsed);
  const enqueue = async (ids: string[]) => {
    for (const id of ids) {
      await enqueueOutbound(db, "ob-batch", { messageId: id, from: ada.email, recipient: `${id}@example.org`, raw: "Subject: x\r\n\r\ny\r\n" }, new Date(base));
    }
  };
  const sends: string[] = [];
  let during: (() => Promise<void>) | null = null;
  const relay: OutboundTransport = {
    name: "relay",
    async send(envelope) {
      sends.push(envelope.to[0]!);
      await during?.();
      return envelope.to.map((recipient) => ({ recipient, ok: true as const, detail: "250 ok" }));
    },
  };
  const config: OutboundConfig = { transport: relay, dkim: null };
  const run = (at: number) => processOutboundQueue(db, config, { tenantId: "ob-batch", now: new Date(at) });

  // The first send takes longer than the stale window, so another run takes over the rest of the batch.
  await enqueue(["slow-1", "slow-2"]);
  let other: Awaited<ReturnType<typeof run>> | undefined;
  during = async () => {
    during = null;
    elapsed = STALE_SENDING_MS + 1000;
    other = await run(base + elapsed);
  };
  const first = await run(base);
  const [inFlight, waiting] = [sends[0]!, sends.find((to) => to !== sends[0])!];
  // The one in flight may go twice (a crash looks the same); the one still waiting must not.
  assert.equal(sends.filter((to) => to === waiting).length, 1);
  assert.equal(sends.filter((to) => to === inFlight).length, 2);
  assert.equal(other?.sent, 2);
  assert.equal(first.sent, 1);

  // A row reached late in a slow batch is stamped afresh, so it is not stale while it is being sent.
  elapsed = 0;
  sends.length = 0;
  await enqueue(["late-1", "late-2"]);
  let overlapping: Awaited<ReturnType<typeof run>> | undefined;
  during = async () => {
    if (sends.length === 1) {
      elapsed = STALE_SENDING_MS - 1000;
      return;
    }
    during = null;
    overlapping = await run(base + STALE_SENDING_MS + 1000);
  };
  assert.equal((await run(base)).sent, 2);
  assert.deepEqual(overlapping, { sent: 0, retried: 0, bounced: 0 });
  assert.equal(sends.length, 2);
});

test("a mailbox paused during a batch sends nothing more; the rows already claimed wait in the queue", async () => {
  const { db } = harness;
  const { enqueueOutbound } = await import("./queue.ts");
  const { pauseSending, resumeSending } = await import("./safety.ts");
  const ada = profile("ob-midpause", "midpause.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-midpause", ada);
  for (const id of ["p-1", "p-2", "p-3"]) {
    await enqueueOutbound(db, "ob-midpause", { messageId: id, from: ada.email, recipient: `${id}@example.org`, raw: "Subject: x\r\n\r\ny\r\n" });
  }
  const sends: string[] = [];
  const relay: OutboundTransport = {
    name: "relay",
    async send(envelope) {
      sends.push(envelope.to[0]!);
      if (sends.length === 1) await pauseSending(db, "ob-midpause", new Date(Date.now() + 3_600_000), "Under review");
      return envelope.to.map((recipient) => ({ recipient, ok: true as const, detail: "250 ok" }));
    },
  };
  const config: OutboundConfig = { transport: relay, dkim: null };
  assert.deepEqual(await processOutboundQueue(db, config, { tenantId: "ob-midpause" }), { sent: 1, retried: 0, bounced: 0 });
  assert.equal(sends.length, 1);
  const held = await db.query<{ status: string; attempts: number }>(
    `select status, attempts from cumulus_mail.outbound_queue where tenant_id = $1 and status <> 'sent'`,
    ["ob-midpause"],
  );
  assert.deepEqual(held.map((row) => [row.status, Number(row.attempts)]), [["queued", 0], ["queued", 0]]);

  await resumeSending(db, "ob-midpause");
  assert.equal((await processOutboundQueue(db, config, { tenantId: "ob-midpause" })).sent, 2);
  assert.equal(new Set(sends).size, 3);
});

test("a failing bounce notice or delivery line does not stop the run or leave rows claimed", async (t) => {
  const { db } = harness;
  const { enqueueOutbound } = await import("./queue.ts");
  const ada = profile("ob-followup", "followup.ob@cumuluscloud.app", "Ada");
  await openMailbox(db, "ob-followup", ada);
  for (const [id, recipient] of [["f-1", "gone@example.org"], ["f-2", "bea@example.org"]] as const) {
    await enqueueOutbound(db, "ob-followup", { messageId: id, from: ada.email, recipient, raw: "Subject: x\r\n\r\ny\r\n" });
  }
  // Every read of the Sent copy fails, which both follow-up steps need.
  let failed = 0;
  const broken: typeof db = {
    ...db,
    query: async <T>(text: string, params?: unknown[]) => {
      if (/from cumulus_mail\.messages\b/.test(text)) {
        failed += 1;
        throw new Error("database went away");
      }
      return db.query<T>(text, params);
    },
  };
  const relay: OutboundTransport = {
    name: "relay",
    async send(envelope) {
      return envelope.to.map((recipient) =>
        recipient.startsWith("gone")
          ? { recipient, ok: false as const, permanent: true, status: "5.1.1", detail: "550 no such user" }
          : { recipient, ok: true as const, detail: "250 ok" },
      );
    },
  };
  const logged = t.mock.method(console, "error", () => {});
  assert.deepEqual(await processOutboundQueue(broken, { transport: relay, dkim: null }, { tenantId: "ob-followup" }), { sent: 1, retried: 0, bounced: 1 });
  assert.ok(failed >= 2);
  assert.ok(logged.mock.calls.length >= 2);
  assert.ok(logged.mock.calls.every((call) => !String(call.arguments[0]).includes("@")));
  const rows = await db.query<{ status: string }>(
    `select status from cumulus_mail.outbound_queue where tenant_id = $1 order by status`,
    ["ob-followup"],
  );
  assert.deepEqual(rows.map((row) => row.status), ["failed", "sent"]);
});

test("Workers dial SMTP with cloudflare:sockets; Node hosts with node:net/node:tls", async () => {
  const { defaultDial } = await import("./config.ts");
  const { dialCloudflare } = await import("./cf-socket.ts");
  const { dialNode } = await import("./node-socket.ts");
  assert.equal(defaultDial({ CUMULUS_RUNTIME: "cloudflare" }), dialCloudflare);
  assert.equal(defaultDial({}), dialNode);
  assert.equal(defaultDial({ CUMULUS_RUNTIME: "node" }), dialNode);
});
