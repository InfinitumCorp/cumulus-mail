import assert from "node:assert/strict";
import { test } from "node:test";
import type { MailMessage } from "../model.ts";
import { insertMessage } from "../records.ts";
import { createHarness } from "../test-support.ts";
import { BridgeApiError, bridgeConnection, bridgeServer, createBridgeMailbox, DEFAULT_SERVER, READ_BATCH } from "./client.ts";
import { MAX_READ_UIDS, readFolderMessages } from "./read.ts";
import { syncFolder } from "./sync.ts";
import { expungeMessage, touchMessage } from "./uids.ts";

const TENANT = "bridge-client";
const PASSWORD = "secret-pass";

const message = (id: string): MailMessage => ({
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
});

/** The two read routes, answered by the real server functions over the test database. */
async function setup() {
  const harness = await createHarness();
  await harness.db.query(
    `insert into cumulus_mail.mailboxes (tenant_id, address, display_name, cid, plan, quota_gb)
     values ($1, $1, 'sealed', $1, 'Free', 15)`,
    [TENANT],
  );
  const calls: string[] = [];
  const fail = { status: 0 };
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer cmb_test");
    if (fail.status) return new Response("no", { status: fail.status });
    const body = JSON.parse(String(init?.body));
    if (path === "/api/bridge/sync") {
      return Response.json(await syncFolder(harness.db, TENANT, body, { limits: { tokens: 5, perMinute: 60, pageSize: 2 } }));
    }
    assert.equal(path, "/api/bridge/messages");
    return Response.json(await readFolderMessages(harness.db, TENANT, body));
  }) as typeof fetch;
  const add = async (id: string) => {
    await insertMessage(harness.db, TENANT, message(id), null);
    return touchMessage(harness.db, TENANT, "inbox", id);
  };
  const mailbox = createBridgeMailbox({ server: "https://mail.example.test", token: "cmb_test", fetch: send });
  return { harness, add, mailbox, calls, fail };
}

test("bridge client: the token only goes to an https server (or a loopback one)", () => {
  assert.equal(bridgeServer(undefined), DEFAULT_SERVER);
  assert.equal(bridgeServer(" https://ru.mail.cumuluscloud.app/path "), "https://ru.mail.cumuluscloud.app");
  assert.equal(bridgeServer("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.throws(() => bridgeServer("http://mail.cumuluscloud.app"), /https/);
  assert.throws(() => bridgeServer("http://127.0.0.1.example.test"), /https/);
  assert.throws(() => bridgeServer("ftp://localhost"), /https/);
  assert.throws(() => bridgeServer("https://user:pw@mail.example.test"), /user name or password/);
  assert.equal(READ_BATCH, MAX_READ_UIDS);
});

test("bridge client: SELECT loads the folder, then follows new, moved and expunged mail", async () => {
  const { harness, add, mailbox, calls } = await setup();
  try {
    for (const id of ["m1", "m2", "m3"]) await add(id);
    const step = bridgeConnection(mailbox, PASSWORD);
    const other = bridgeConnection(mailbox, PASSWORD);
    assert.deepEqual(await step("a0 SELECT INBOX"), ["a0 NO login required"]);
    assert.equal(calls.length, 0, "nothing is fetched before LOGIN");
    await step(`a1 LOGIN bridge ${PASSWORD}`);
    await other(`b1 LOGIN bridge ${PASSWORD}`);
    assert.match((await step('a2 LIST "" "*"')).join("\n"), /"Sent"/);

    // Three changes with a page size of two: both pages are followed.
    const selected = await step('a3 SELECT "inbox"');
    assert.equal(selected[0], "* 3 EXISTS");
    const validity = Number(/UIDVALIDITY (\d+)/.exec(selected[1]!)?.[1]);
    assert.equal(validity, mailbox.snapshot("inbox")!.uidvalidity);
    assert.ok(validity > 1, "the server's UIDVALIDITY, not a fixed 1");
    assert.match((await step("a4 UID FETCH 2 (BODY[TEXT])")).join("\n"), /Body of m2/);
    await other("b2 SELECT INBOX");

    await expungeMessage(harness.db, TENANT, "inbox", "m1");
    await add("m4");
    calls.length = 0;
    assert.equal((await step("a5 SELECT INBOX"))[0], "* 3 EXISTS");
    assert.deepEqual(mailbox.snapshot("inbox")!.messages.map((mail) => mail.uid), [2, 3, 4]);
    assert.deepEqual(calls, ["/api/bridge/sync", "/api/bridge/messages"], "only the changes are read");
    // The other connection keeps the numbering it selected until it selects again.
    assert.match((await other("b3 FETCH 1 (UID)")).join("\n"), /UID 1\)/);
  } finally {
    await harness.close();
  }
});

test("bridge client: an unreachable server keeps the last copy; a refused token shows nothing", async () => {
  const { harness, add, mailbox, fail } = await setup();
  try {
    await add("m1");
    const reports: string[] = [];
    const step = bridgeConnection(mailbox, PASSWORD, (text) => reports.push(text));
    await step(`a1 LOGIN bridge ${PASSWORD}`);
    fail.status = 500;
    assert.deepEqual(await step("a2 SELECT INBOX"), ["a2 NO the server answered 500"]);
    fail.status = 0;
    assert.equal((await step("a3 SELECT INBOX"))[0], "* 1 EXISTS");
    fail.status = 500;
    assert.equal((await step("a4 SELECT INBOX"))[0], "* 1 EXISTS");
    fail.status = 401;
    assert.deepEqual(await step("a5 SELECT INBOX"), ["a5 NO the server answered 401"]);
    assert.deepEqual(await step("a6 FETCH 1 (UID)"), ["a6 BAD no mailbox selected"]);
    assert.equal(reports.length, 3);
    assert.ok(reports.every((text) => !text.includes("cmb_test")));
  } finally {
    await harness.close();
  }
});

test("bridge client: rate limits are waited out, and a failed read is asked for again", async () => {
  const waits: number[] = [];
  let reads = 0;
  const since: number[] = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/api/bridge/sync")) {
      since.push(body.sinceModseq);
      return Response.json({ uidvalidity: 7, modseq: 1, more: false, changes: body.sinceModseq ? [] : [{ uid: 1, expunged: false }] });
    }
    reads += 1;
    if (reads === 1) return new Response("slow", { status: 429, headers: { "retry-after": "3" } });
    if (reads === 2) return new Response("broken", { status: 502 });
    return Response.json({ uidvalidity: 7, messages: [{ uid: 1, subject: "s", from: "f", to: "t", body: "b" }, { uid: 2 }], deferred: [] });
  }) as typeof fetch;
  const mailbox = createBridgeMailbox({ server: "https://mail.example.test", token: "cmb_test", fetch: send, sleep: async (ms) => waits.push(ms) });
  await assert.rejects(mailbox.refresh("inbox"), (error) => error instanceof BridgeApiError && error.status === 502);
  assert.deepEqual(waits, [3000]);
  await mailbox.refresh("inbox");
  assert.deepEqual(since, [0, 0], "the change whose read failed is asked for again");
  assert.deepEqual(mailbox.snapshot("inbox")!.messages.map((mail) => mail.uid), [1]);
});

test("bridge client: STATUS sees new mail without renumbering the selected folder; UIDNEXT comes from the server", async () => {
  const { harness, add, mailbox, fail } = await setup();
  try {
    await add("m1");
    await add("m2");
    const step = bridgeConnection(mailbox, PASSWORD);
    await step(`a1 LOGIN bridge ${PASSWORD}`);
    await step("a2 SELECT INBOX");
    await expungeMessage(harness.db, TENANT, "inbox", "m2");
    await add("m3");

    const status = await step('a3 STATUS "INBOX" (MESSAGES UIDNEXT)');
    assert.deepEqual(status, ['* STATUS "INBOX" (MESSAGES 2 UIDNEXT 4)', "a3 OK STATUS"]);
    // Sequence number 2 is still the message this connection selected, not the one STATUS found.
    assert.match((await step("a4 FETCH 2 (UID)"))[0]!, /UID 2\)/);

    // The highest message leaves: UIDNEXT must not fall back to reuse its UID.
    await expungeMessage(harness.db, TENANT, "inbox", "m3");
    assert.ok((await step("a5 SELECT INBOX")).includes("* OK [UIDNEXT 4]"));

    fail.status = 401;
    assert.deepEqual(await step("a6 STATUS Sent (MESSAGES)"), ["a6 NO the server answered 401"]);
    assert.match((await step("a7 FETCH 1 (UID)"))[0]!, /UID 1\)/, "a failed STATUS keeps the selection");
  } finally {
    await harness.close();
  }
});

test("bridge client: while idling, poll() reports expunged, read and new mail until DONE", async () => {
  const { harness, add, mailbox, fail } = await setup();
  try {
    for (const id of ["m1", "m2", "m3"]) await add(id);
    const step = bridgeConnection(mailbox, PASSWORD);
    await step(`a LOGIN bridge ${PASSWORD}`);
    await step("b SELECT INBOX");
    assert.deepEqual(await step.poll(), [], "nothing is reported outside IDLE");
    assert.deepEqual(await step("c IDLE"), ["+ idling"]);
    assert.deepEqual(await step.poll(), []);

    await expungeMessage(harness.db, TENANT, "inbox", "m1");
    await harness.db.query(`update cumulus_mail.messages set unread = false where tenant_id = $1 and id = 'm3'`, [TENANT]);
    await touchMessage(harness.db, TENANT, "inbox", "m3");
    await add("m4");
    fail.status = 500;
    assert.deepEqual(await step.poll(), [], "a failed poll changes nothing");
    fail.status = 0;
    assert.deepEqual(await step.poll(), ["* 1 EXPUNGE", "* 2 FETCH (UID 3 FLAGS (\\Seen))", "* 3 EXISTS"]);

    // DONE while the server is being asked: the answer is dropped, and reported in the next IDLE.
    await add("m5");
    const late = step.poll();
    assert.deepEqual(await step("done"), ["c OK IDLE"]);
    assert.deepEqual(await late, []);
    assert.match((await step("d FETCH 1:* (UID)")).join(" "), /^\* 1 FETCH \(UID 2\) .*\* 3 FETCH \(UID 4\) d OK FETCH$/);
    await step("e IDLE");
    assert.deepEqual(await step.poll(), ["* 4 EXISTS"]);

    fail.status = 401;
    assert.deepEqual(await step.poll(), ["* BYE the server answered 401"]);
    assert.equal(step.session.closed, true);
  } finally {
    await harness.close();
  }
});

test("bridge client: NOOP and CHECK report changes to the selected folder, for a client that does not idle", async () => {
  const { harness, add, mailbox, calls, fail } = await setup();
  try {
    for (const id of ["m1", "m2"]) await add(id);
    const step = bridgeConnection(mailbox, PASSWORD);
    assert.deepEqual(await step("a NOOP"), ["a OK NOOP"]);
    await step(`b LOGIN bridge ${PASSWORD}`);
    assert.deepEqual(await step("c NOOP"), ["c OK NOOP"]);
    assert.deepEqual(calls, [], "with nothing selected the server is not asked");
    await step("d SELECT INBOX");

    await add("m3");
    assert.deepEqual(await step("e NOOP"), ["* 3 EXISTS", "e OK NOOP"]);
    assert.match((await step("f FETCH 3 (UID)"))[0]!, /UID 3\)/);
    await expungeMessage(harness.db, TENANT, "inbox", "m1");
    assert.deepEqual(await step("g CHECK"), ["* 1 EXPUNGE", "g OK CHECK"]);

    await add("m4");
    fail.status = 500;
    assert.deepEqual(await step("h NOOP"), ["h OK NOOP"], "offline, the copy stays as it was");
    fail.status = 0;
    assert.deepEqual(await step("i NOOP"), ["* 3 EXISTS", "i OK NOOP"]);

    fail.status = 401;
    assert.deepEqual(await step("j NOOP"), ["* BYE the server answered 401"]);
    assert.equal(step.session.closed, true);
  } finally {
    await harness.close();
  }
});
