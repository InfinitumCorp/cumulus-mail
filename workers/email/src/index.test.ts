import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, profile } from "../../../src/lib/mail/test-support.ts";
import { openMailbox } from "../../../src/lib/mail/mailbox.ts";
import { insertMessage, readSnapshot } from "../../../src/lib/mail/records.ts";
import { FOUNDER_CID, FOUNDER_UNREGISTERED_ALIAS, founderAddress } from "../../../src/lib/mail/founder.ts";
import { findTenantByAddress, publishAddress } from "../../../src/lib/mail/directory.ts";
import handler, { handleEmail, handleScheduled } from "./index.ts";

const RAW = new TextEncoder().encode(
  [
    "From: Leah <leah@cumuluscloud.app>",
    "To: Ada <worker.ada@cumuluscloud.app>",
    "Subject: Worker",
    "Content-Type: text/plain",
    "",
    "Stored by the email handler.",
  ].join("\r\n"),
);

test("the email handler refuses to run without an ingest binding", async () => {
  await assert.rejects(
    () => handleEmail({ from: "leah@cumuluscloud.app", to: "ada@cumuluscloud.app", raw: RAW }, {}),
    /not deployed/,
  );
});

test("the email handler parses MIME and stores it through the storage adapter", async () => {
  const harness = await createHarness();
  try {
    await openMailbox(harness.db, "worker-ada", profile("worker-ada", "worker.ada@cumuluscloud.app", "Ada"));
    const result = await handler.email(
      { from: "leah@cumuluscloud.app", to: "worker.ada@cumuluscloud.app", raw: RAW },
      { ingest: { db: harness.db, storageFor: harness.storageFor } },
    );
    assert.equal(result, undefined);
    const box = await readSnapshot(harness.db, "worker-ada");
    const message = box.messages.find((item) => item.subject === "Worker");
    assert.equal(message?.body, "Stored by the email handler.");
    assert.equal(message?.geo, undefined);
    assert.equal(box.geoRouting, false);
    assert.ok(message);
    const rawRows = await harness.db.query<{ raw_key: string }>(
      `select raw_key from cumulus_mail.messages where tenant_id = $1 and id = $2`,
      ["worker-ada", message.id],
    );
    const raw = await harness.storageFor("worker-ada").get(rawRows[0]?.raw_key ?? "");
    assert.equal(raw?.body.byteLength, RAW.byteLength);
  } finally {
    await harness.close();
  }
});

test("the cron handler releases a due scheduled draft through the worker ingest", async () => {
  const harness = await createHarness();
  try {
    const me = profile("worker-cron", "worker.cron@cumuluscloud.app", "Cron");
    await openMailbox(harness.db, "worker-cron", me);
    await insertMessage(
      harness.db,
      "worker-cron",
      {
        id: "cron-1",
        threadId: "cron-t1",
        folder: "drafts",
        from: { name: me.name, email: me.email },
        to: [{ name: "Out", email: "out@example.org" }],
        cc: [],
        subject: "Cron",
        body: "Sent by the cron.",
        at: "2026-01-01T00:00:00.000Z",
        unread: false,
        starred: false,
        labels: [],
        extra: { scheduleAt: "2000-01-01T00:00:00.000Z" },
      },
      null,
    );
    const result = await handler.scheduled(
      { scheduledTime: Date.now() },
      { ingest: { db: harness.db, storageFor: harness.storageFor } },
    );
    assert.equal(result, undefined);
    const box = await readSnapshot(harness.db, "worker-cron");
    assert.equal(box.messages.find((item) => item.id === "cron-1")?.folder, "sent");
    await assert.rejects(() => handleScheduled({}), /not deployed/);
  } finally {
    await harness.close();
  }
});

test("the cron handler also sends due outbound rows when SMTP is configured, and skips them when it is not", async () => {
  const { enqueueOutbound } = await import("../../../src/lib/mail/outbound/queue.ts");
  const { createMemoryTransport } = await import("../../../src/lib/mail/outbound/transport.ts");
  const harness = await createHarness();
  try {
    const me = profile("worker-out", "worker.out@cumuluscloud.app", "Out");
    await openMailbox(harness.db, "worker-out", me);
    await enqueueOutbound(harness.db, "worker-out", {
      messageId: "out-1",
      from: me.email,
      recipient: "bea@example.org",
      raw: "Subject: hi\r\n\r\nhello\r\n",
    });
    const ingest = { db: harness.db, storageFor: harness.storageFor };

    const off = await handleScheduled({ ingest, outbound: null });
    assert.equal(off.outbound, null);

    const transport = createMemoryTransport();
    const on = await handleScheduled({ ingest, outbound: { transport, dkim: null } });
    assert.deepEqual(on.outbound, { sent: 1, retried: 0, bounced: 0 });
    assert.deepEqual(transport.sent.map((item) => item.to), [["bea@example.org"]]);

    // Already sent: the next run has nothing to do.
    const again = await handleScheduled({ ingest, outbound: { transport, dkim: null } });
    assert.deepEqual(again.outbound, { sent: 0, retried: 0, bounced: 0 });
    // No SMTP settings in the bindings means off.
    assert.equal((await handleScheduled({ ingest })).outbound, null);
  } finally {
    await harness.close();
  }
});

test("on Workers, SMTP settings in the bindings send through the Workers socket dialer", async () => {
  const { enqueueOutbound } = await import("../../../src/lib/mail/outbound/queue.ts");
  const { dialWith } = await import("../../../src/lib/mail/outbound/cf-socket.ts");
  const { fakeConnect } = await import("../../../src/lib/mail/outbound/cf-fake.ts");
  const harness = await createHarness();
  try {
    const me = profile("worker-cf", "worker.cf@cumuluscloud.app", "Cf");
    await openMailbox(harness.db, "worker-cf", me);
    await enqueueOutbound(harness.db, "worker-cf", { messageId: "cf-1", from: me.email, recipient: "bea@example.org", raw: "Subject: hi\r\n\r\nhello\r\n" });
    const log = { connects: [] as Array<{ host: string; port: number; secure: string }>, lines: [] as string[], tls: 0 };
    const report = await handleScheduled({
      ingest: { db: harness.db, storageFor: harness.storageFor },
      MAIL_SMTP_HOST: "smtp.example.org",
      smtpDial: dialWith(fakeConnect(log)),
    });
    assert.deepEqual(report.outbound, { sent: 1, retried: 0, bounced: 0 });
    assert.deepEqual(log.connects, [{ host: "smtp.example.org", port: 587, secure: "starttls" }]);
  } finally {
    await harness.close();
  }
});

test("inbound mail for the admin address is stored without a login, including the unregistered alias", async () => {
  const harness = await createHarness();
  try {
    const ingest = { db: harness.db, storageFor: harness.storageFor };
    const primary = new TextEncoder().encode(
      `From: Ada <ada@example.com>\r\nTo: ${founderAddress()}\r\nSubject: Live\r\n\r\nhello\r\n`,
    );
    await handleEmail({ from: "ada@example.com", to: founderAddress(), raw: primary }, { ingest });
    const alias = new TextEncoder().encode(
      `From: Ada <ada@example.com>\r\nTo: ${FOUNDER_UNREGISTERED_ALIAS}\r\nSubject: Typo\r\n\r\nalias\r\n`,
    );
    await handleEmail(
      { from: "ada@example.com", to: `William <${FOUNDER_UNREGISTERED_ALIAS}>`, raw: alias },
      { ingest },
    );
    assert.equal(await findTenantByAddress(harness.db, founderAddress()), FOUNDER_CID);
    const { readSnapshot } = await import("../../../src/lib/mail/records.ts");
    const box = await readSnapshot(harness.db, FOUNDER_CID);
    assert.deepEqual(
      box.messages.map((message) => message.subject).sort(),
      ["Live", "Typo"],
    );
  } finally {
    await harness.close();
  }
});

/** The harness database, except that any query about the admin mailbox fails (a broken founder setup). */
function founderBroken(db: import("../../../src/lib/mail/query.ts").MailQuery) {
  return {
    query: async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
      if (params.includes(FOUNDER_CID)) throw new Error("founder setup is broken");
      return db.query<T>(text, params);
    },
  };
}

test("a broken admin-mailbox setup does not stop other people's inbound mail; the admin's own mail fails for a retry", async () => {
  const harness = await createHarness();
  try {
    await openMailbox(harness.db, "worker-bea", profile("worker-bea", "worker.bea@cumuluscloud.app", "Bea"));
    const ingest = { db: founderBroken(harness.db), storageFor: harness.storageFor };
    const raw = new TextEncoder().encode("From: x@example.com\r\nTo: worker.bea@cumuluscloud.app\r\nSubject: Still here\r\n\r\nhi\r\n");
    let founderQueries = 0;
    const counting = {
      query: async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
        if (params.includes(FOUNDER_CID)) founderQueries += 1;
        return ingest.db.query<T>(text, params);
      },
    };
    const result = await handleEmail({ from: "x@example.com", to: "worker.bea@cumuluscloud.app", raw }, { ingest: { ...ingest, db: counting } });
    assert.equal(result.stored.length, 1);
    // Someone else's mail does not run the admin-mailbox setup at all (provision + a directory scan per alias).
    assert.equal(founderQueries, 0);
    const box = await readSnapshot(harness.db, "worker-bea");
    assert.ok(box.messages.some((message) => message.subject === "Still here"));

    const toAdmin = new TextEncoder().encode(`From: x@example.com\r\nTo: ${founderAddress()}\r\nSubject: Admin\r\n\r\nhi\r\n`);
    await assert.rejects(
      () => handleEmail({ from: "x@example.com", to: founderAddress(), raw: toAdmin }, { ingest }),
      /founder setup is broken/,
    );
  } finally {
    await harness.close();
  }
});

test("one failing cron stage does not skip the others, and the run still reports failure", async () => {
  const harness = await createHarness();
  try {
    const me = profile("worker-stage", "worker.stage@cumuluscloud.app", "Stage");
    await openMailbox(harness.db, "worker-stage", me);
    await insertMessage(
      harness.db,
      "worker-stage",
      {
        id: "stage-1",
        threadId: "stage-t1",
        folder: "drafts",
        from: { name: me.name, email: me.email },
        to: [{ name: "Out", email: "out@example.org" }],
        cc: [],
        subject: "Stage",
        body: "Released although the queue stage fails.",
        at: "2026-01-01T00:00:00.000Z",
        unread: false,
        starred: false,
        labels: [],
        extra: { scheduleAt: "2000-01-01T00:00:00.000Z" },
      },
      null,
    );
    const env = {
      ingest: { db: harness.db, storageFor: harness.storageFor },
      get outbound(): never {
        throw new Error("smtp settings unreadable");
      },
    };
    await assert.rejects(() => handleScheduled(env), /outbound failed: smtp settings unreadable/);
    const box = await readSnapshot(harness.db, "worker-stage");
    assert.equal(box.messages.find((item) => item.id === "stage-1")?.folder, "sent");
  } finally {
    await harness.close();
  }
});

test("mail for a routed custom-domain address is stored; an unrouted domain is refused with 550 5.1.1", async () => {
  const harness = await createHarness();
  try {
    await openMailbox(harness.db, "worker-custom", profile("worker-custom", "worker.custom@cumuluscloud.app", "Custom"));
    // What a verified custom domain publishes (routedAddresses -> publishAddress).
    await publishAddress(harness.db, "worker-custom", "hello@ada-studio.example");
    const raw = (to: string) =>
      new TextEncoder().encode(["From: Leah <leah@example.net>", `To: ${to}`, `Subject: To ${to}`, "Content-Type: text/plain", "", "Hi."].join("\r\n"));
    const env = { ingest: { db: harness.db, storageFor: harness.storageFor } };

    const routed = await handleEmail({ from: "leah@example.net", to: "hello@ada-studio.example", raw: raw("hello@ada-studio.example") }, env);
    assert.equal(routed.stored.length, 1);
    const box = await readSnapshot(harness.db, "worker-custom");
    assert.ok(box.messages.some((item) => item.subject === "To hello@ada-studio.example"));

    const rejects: string[] = [];
    const unrouted = await handleEmail(
      { from: "leah@example.net", to: "someone@not-ours.example", raw: raw("someone@not-ours.example"), setReject: (reason) => rejects.push(reason) },
      env,
    );
    assert.deepEqual(unrouted, { stored: [], rejected: "no_mailbox" });
    assert.deepEqual(rejects, ["550 5.1.1 No such mailbox here"]);
  } finally {
    await harness.close();
  }
});

test("mail for an address on the mail domain with no mailbox is refused with 550 5.1.1, so the sender gets a bounce", async () => {
  const harness = await createHarness();
  try {
    const raw = new TextEncoder().encode(["From: Leah <leah@example.net>", "To: nobody.here@cumuluscloud.app", "Subject: Lost?", "Content-Type: text/plain", "", "Hi."].join("\r\n"));
    const rejects: string[] = [];
    const result = await handleEmail(
      { from: "leah@example.net", to: "nobody.here@cumuluscloud.app", raw, setReject: (reason) => rejects.push(reason) },
      { ingest: { db: harness.db, storageFor: harness.storageFor } },
    );
    assert.deepEqual(result, { stored: [], rejected: "no_mailbox" });
    assert.deepEqual(rejects, ["550 5.1.1 No such mailbox here"]);
  } finally {
    await harness.close();
  }
});

test("Cloudflare's Authentication-Results from message.headers reach the stored verdict", async () => {
  const harness = await createHarness();
  try {
    await openMailbox(harness.db, "worker-ada", profile("worker-ada", "worker.ada@cumuluscloud.app", "Ada"));
    const headers = new Headers({ "authentication-results": "mx.cloudflare.net; spf=pass smtp.mailfrom=leah@cumuluscloud.app; dkim=none; dmarc=none" });
    await handler.email(
      { from: "leah@cumuluscloud.app", to: "worker.ada@cumuluscloud.app", raw: RAW, headers },
      { ingest: { db: harness.db, storageFor: harness.storageFor } },
    );
    const box = await readSnapshot(harness.db, "worker-ada");
    const message = box.messages.find((item) => item.subject === "Worker");
    // Without the header the worker's own SPF check runs against a placeholder IP and never passes.
    assert.equal(message?.auth?.spf, "pass");
  } finally {
    await harness.close();
  }
});
