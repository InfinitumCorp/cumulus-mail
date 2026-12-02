import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeApiError, checkServerUrl, httpBridgeApi, type BridgeApi, type SyncPage } from "./client.ts";
import { CommandFramer, serveConnection } from "./imap-connection.ts";
import { ImapSession, LoginGuard } from "./imap-session.ts";
import { loadFolder, MessageCache } from "./imap-folder.ts";

type Row = { uid: number; flags: string[]; date: string; raw: string; expunged?: boolean; modseq: number };

function fakeApi(rows: Row[]) {
  const calls: string[] = [];
  const state = { validity: 77 };
  const api: BridgeApi = {
    folders: async () => [
      { id: "inbox", name: "INBOX" },
      { id: "sent", name: "Sent", special: "\\Sent" },
      { id: "f_1", name: "Счета" },
    ],
    sync: async (folder, since): Promise<SyncPage> => {
      calls.push(`sync ${folder} ${since}`);
      const live = folder === "inbox" ? rows.filter((r) => r.modseq > since).sort((a, b) => a.modseq - b.modseq) : [];
      return {
        folder,
        uidvalidity: state.validity,
        uidNext: Math.max(0, ...rows.map((r) => r.uid)) + 1,
        modseq: live.at(-1)?.modseq ?? since,
        more: false,
        changes: live.map((r) => ({ uid: r.uid, messageId: `m${r.uid}`, modseq: r.modseq, expunged: !!r.expunged, flags: r.flags, internalDate: r.date })),
      };
    },
    fetch: async (_folder, uids) => {
      calls.push(`fetch ${uids.join(",")}`);
      return {
        messages: rows.filter((r) => uids.includes(r.uid) && !r.expunged).map((r) => ({ uid: r.uid, flags: r.flags, internalDate: r.date, rfc822Base64: Buffer.from(r.raw, "utf8").toString("base64") })),
        more: [],
      };
    },
    search: async (_folder, criteria) => {
      calls.push(`search ${JSON.stringify(criteria)}`);
      return { uids: criteria.subject === "invoice" ? [2] : [] };
    },
    idle: async () => ({ changed: false }),
  };
  return { api, calls, state };
}

const MAIL = "From: Ada <ada@example.com>\r\nTo: bea@cumuluscloud.app\r\nSubject: Привет\r\nDate: Mon, 30 Nov 2026 10:00:00 +0000\r\n\r\nТело\r\n";
const rows = (): Row[] => [
  { uid: 1, flags: ["\\Seen"], date: "2026-11-30T10:00:00.000Z", raw: MAIL, modseq: 1 },
  { uid: 2, flags: [], date: "2026-12-01T10:00:00.000Z", raw: MAIL.replace("Привет", "Your invoice"), modseq: 2 },
];

async function loggedIn(data = rows()) {
  const fake = fakeApi(data);
  const session = new ImapSession(fake.api, "bridge-pass");
  assert.match((await session.handle("a LOGIN me bridge-pass"))[0]!, /^a OK/);
  return { session, ...fake, data };
}

test("LOGIN checks the bridge password and gates every mailbox command", async () => {
  const { api } = fakeApi(rows());
  const session = new ImapSession(api, "bridge-pass");
  assert.match((await session.handle("a SELECT INBOX"))[0]!, /^a NO/);
  assert.match((await session.handle('b LOGIN me "wrong"'))[0]!, /^b NO \[AUTHENTICATIONFAILED\]/);
  assert.match((await session.handle('c LOGIN me "bridge-pass"'))[0]!, /^c OK/);
});

test("LIST shows special-use folders and encodes names in modified UTF-7", async () => {
  const { session } = await loggedIn();
  const lines = await session.handle('a LIST "" "*"');
  assert.ok(lines.includes('* LIST (\\HasNoChildren) "/" "INBOX"'));
  assert.ok(lines.includes('* LIST (\\HasNoChildren \\Sent) "/" "Sent"'));
  assert.ok(lines.some((l) => l.includes('"&BCEERwQ1BEIEMA-"')));
  assert.equal(lines.at(-1), "a OK LIST completed");
});

test("SELECT is read-only and reports counts, UIDVALIDITY and first unseen", async () => {
  const { session } = await loggedIn();
  const lines = await session.handle("a SELECT INBOX");
  assert.ok(lines.includes("* 2 EXISTS"));
  assert.ok(lines.includes("* OK [UIDVALIDITY 77] UIDs valid"));
  assert.ok(lines.includes("* OK [UNSEEN 2] first unseen"));
  assert.equal(lines.at(-1), "a OK [READ-ONLY] SELECT completed");
  const status = await session.handle("b STATUS INBOX (MESSAGES UNSEEN UIDNEXT)");
  assert.equal(status[0], '* STATUS "INBOX" (MESSAGES 2 UNSEEN 1 UIDNEXT 3)');
});

test("UID FETCH serves flags without downloading, and bodies in octets", async () => {
  const { session, calls } = await loggedIn();
  await session.handle("a SELECT INBOX");
  const flags = await session.handle("b UID FETCH 1:* (FLAGS)");
  assert.deepEqual(flags.slice(0, 2), ["* 1 FETCH (UID 1 FLAGS (\\Seen))", "* 2 FETCH (UID 2 FLAGS ())"]);
  assert.ok(!calls.some((c) => c.startsWith("fetch")));
  const body = await session.handle("c UID FETCH 1 (RFC822.SIZE BODY.PEEK[HEADER.FIELDS (SUBJECT)])");
  const octets = Buffer.byteLength(MAIL, "utf8");
  assert.match(body[0]!, new RegExp(`^\\* 1 FETCH \\(UID 1 RFC822.SIZE ${octets} BODY\\[HEADER.FIELDS \\(SUBJECT\\)\\] \\{\\d+\\}\\r\\nSubject: `));
  const env = await session.handle("d FETCH 2 (ENVELOPE)");
  assert.match(env[0]!, /ENVELOPE \("Mon, 30 Nov 2026 10:00:00 \+0000" "Your invoice" \(\("Ada" NIL "ada" "example.com"\)\)/);
});

test("SEARCH maps text keys to the word index and flags locally", async () => {
  const { session, calls } = await loggedIn();
  await session.handle("a SELECT INBOX");
  assert.equal((await session.handle("b UID SEARCH SUBJECT invoice"))[0], "* SEARCH 2");
  assert.ok(calls.includes('search {"subject":"invoice"}'));
  assert.equal((await session.handle("c SEARCH UNSEEN"))[0], "* SEARCH 2");
  assert.equal((await session.handle("d SEARCH OR SEEN SUBJECT invoice"))[0], "* SEARCH 1 2");
  assert.equal((await session.handle("e UID SEARCH SINCE 1-Dec-2026"))[0], "* SEARCH 2");
});

test("writes are refused; NOOP reports expunges and new mail", async () => {
  const { session, data } = await loggedIn();
  await session.handle("a SELECT INBOX");
  for (const cmd of ["b STORE 1 +FLAGS (\\Seen)", "c UID MOVE 1 Trash", "d EXPUNGE", "e CREATE x"]) {
    assert.match((await session.handle(cmd))[0]!, /NO \[CANNOT\] read-only bridge/);
  }
  data[0]!.expunged = true;
  data[0]!.modseq = 3;
  data.push({ uid: 3, flags: [], date: "2026-12-02T10:00:00.000Z", raw: MAIL, modseq: 4 });
  const lines = await session.handle("f NOOP");
  assert.deepEqual(lines, ["* 1 EXPUNGE", "* 2 EXISTS", "f OK NOOP completed"]);
});

test("bad syntax answers BAD, never crashes", async () => {
  const { session } = await loggedIn();
  assert.match((await session.handle("a FETCH"))[0]!, /^a BAD/);
  assert.match((await session.handle('b LIST "" "(*"'))[0]!, /^b /);
  assert.match((await session.handle("c SELECT INBOX"))[0]!, /^\* /);
  assert.match((await session.handle("d FETCH x (FLAGS)"))[0]!, /^d BAD/);
  // BINARY is not advertised, so it is refused rather than answered under another name.
  assert.match((await session.handle("e FETCH 1 (BINARY.PEEK[1])"))[0]!, /^e BAD unsupported fetch item/);
});

test("framer waits for literals and sends one continuation", () => {
  let asked = 0;
  const framer = new CommandFramer(() => (asked += 1));
  assert.deepEqual(framer.push("a LOGIN me {11}\r\n"), []);
  assert.equal(asked, 1);
  assert.deepEqual(framer.push("bridge"), []);
  assert.equal(asked, 1);
  assert.deepEqual(framer.push("-pass\r\nb NOOP\r\n"), ["a LOGIN me {11}\r\nbridge-pass", "b NOOP"]);
  assert.deepEqual(framer.push("c LOGIN me {3+}\r\nabc\r\n"), ["c LOGIN me {3+}\r\nabc"]);
  assert.equal(asked, 1);
});

test("a connection answers commands in order over the wire", async () => {
  const { api } = fakeApi(rows());
  const written: string[] = [];
  let ended = false;
  const feed = serveConnection(new ImapSession(api, "bridge-pass"), { write: (d) => written.push(d), end: () => (ended = true) });
  feed("a LOGIN me bridge-pass\r\nb SELECT INBOX\r\nc LOGOUT\r\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const all = written.join("");
  assert.match(all, /^\* OK \[CAPABILITY/);
  assert.ok(all.indexOf("a OK") < all.indexOf("b OK") && all.indexOf("b OK") < all.indexOf("c OK"));
  assert.ok(ended);
});

test("IDLE pushes new mail as it arrives and DONE ends it", async () => {
  const data = rows();
  const { api } = fakeApi(data);
  let wake: (() => void) | null = null;
  api.idle = (_folder, _since, signal) =>
    new Promise((resolve, reject) => {
      wake = () => resolve({ changed: true });
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  const written: string[] = [];
  const feed = serveConnection(new ImapSession(api, "bridge-pass"), { write: (d) => written.push(d), end: () => {} }, 10);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  feed("a LOGIN me bridge-pass\r\nb IDLE\r\n");
  await tick();
  assert.match(written.join(""), /b BAD select a mailbox first/);
  feed("c SELECT INBOX\r\nd IDLE\r\n");
  await tick();
  assert.match(written.join(""), /\+ idling\r\n$/);
  data.push({ uid: 3, flags: [], date: "2026-12-02T10:00:00.000Z", raw: MAIL, modseq: 3 });
  wake!();
  await tick();
  assert.match(written.join(""), /\* 3 EXISTS\r\n$/);
  feed("DONE\r\ne NOOP\r\n");
  await tick();
  assert.match(written.join(""), /d OK IDLE terminated\r\ne OK NOOP completed\r\n$/);
});

test("the HTTP client talks https (or http to this computer) and sends the token as a bearer", async () => {
  assert.throws(() => checkServerUrl("http://mail.cumuluscloud.app"));
  assert.equal(checkServerUrl("http://127.0.0.1:8080").port, "8080");
  const seen: Array<{ url: string; auth: string | null; body: string }> = [];
  const fetcher = (async (url: URL, init: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
    if (String(url).endsWith("/search")) return new Response("no", { status: 429 });
    return Response.json({ folders: [{ id: "inbox", name: "INBOX" }] });
  }) as typeof fetch;
  const api = httpBridgeApi("https://ru.mail.cumuluscloud.app", "cmb_x", fetcher);
  assert.deepEqual(await api.folders(), [{ id: "inbox", name: "INBOX" }]);
  assert.deepEqual(seen[0], { url: "https://ru.mail.cumuluscloud.app/api/bridge/folders", auth: "Bearer cmb_x", body: "{}" });
  await assert.rejects(api.search("inbox", { text: "a" }), (e: unknown) => e instanceof BridgeApiError && e.status === 429);
});

test("STARTTLS: LOGIN waits for TLS, and plaintext sent after STARTTLS is never run", async () => {
  const { api } = fakeApi(rows());
  const written: string[] = [];
  let switched = 0;
  const session = new ImapSession(api, "bridge-pass", { tls: true });
  const feed = serveConnection(session, { write: (d) => written.push(d), end: () => {}, startTls: () => (switched += 1) });
  assert.match(written[0]!, /STARTTLS LOGINDISABLED/);
  feed("a LOGIN me bridge-pass\r\nb STARTTLS\r\nc LOGIN me bridge-pass\r\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const plain = written.join("");
  assert.match(plain, /a NO \[PRIVACYREQUIRED\]/);
  assert.match(plain, /b OK Begin TLS/);
  assert.doesNotMatch(plain, /^c /m);
  assert.equal(switched, 1);
  assert.equal(session.authed, false);
  feed("d CAPABILITY\r\ne LOGIN me bridge-pass\r\nf STARTTLS\r\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const secure = written.join("").slice(plain.length);
  assert.match(secure, /\* CAPABILITY IMAP4rev1 LITERAL\+ SPECIAL-USE UNSELECT IDLE ID NAMESPACE\r\n/);
  assert.match(secure, /e OK/);
  assert.match(secure, /f BAD STARTTLS not available/);
});

test("ID works before login and NAMESPACE after, as Apple Mail and Outlook expect", async () => {
  const { api } = fakeApi(rows());
  const session = new ImapSession(api, "bridge-pass");
  assert.deepEqual(await session.handle('a ID ("name" "Mail")'), ['* ID ("name" "Cumulus Mail bridge")', "a OK ID completed"]);
  assert.match((await session.handle("b NAMESPACE"))[0]!, /^b NO/);
  await session.handle("c LOGIN me bridge-pass");
  assert.deepEqual(await session.handle("d NAMESPACE"), ['* NAMESPACE (("" "/")) NIL NIL', "d OK NAMESPACE completed"]);
});

test("a folder rebuilt on the server (new UIDVALIDITY) ends the session so the client resyncs", async () => {
  const { session, state } = await loggedIn();
  await session.handle("a SELECT INBOX");
  state.validity = 78;
  const lines = await session.handle("b NOOP");
  assert.match(lines[0]!, /^\* BYE mailbox was rebuilt/);
  assert.equal(session.closed, true);
});

test("STATUS polls are incremental after the first full listing", async () => {
  const { session, calls } = await loggedIn();
  await session.handle("a STATUS INBOX (MESSAGES)");
  await session.handle("b STATUS INBOX (MESSAGES)");
  await session.handle("c SELECT INBOX");
  assert.deepEqual(calls.filter((c) => c.startsWith("sync")), ["sync inbox 0", "sync inbox 2", "sync inbox 2"]);
});

test("a revoked app password ends the session; a rate limit asks the client to wait", async () => {
  const { session, api } = await loggedIn();
  api.sync = async () => {
    throw new BridgeApiError("/api/bridge/sync answered 429", 429);
  };
  assert.deepEqual(await session.handle("a SELECT INBOX"), ["a NO [UNAVAILABLE] busy, try again in a minute"]);
  assert.equal(session.closed, false);
  api.sync = async () => {
    throw new BridgeApiError("/api/bridge/sync answered 401", 401);
  };
  const lines = await session.handle("b SELECT INBOX");
  assert.match(lines[0]!, /^\* BYE the app password was refused/);
  assert.equal(session.closed, true);
});

test("IDLE ends the connection when the app password is refused", async () => {
  const { api } = fakeApi(rows());
  api.idle = async () => {
    throw new BridgeApiError("/api/bridge/idle answered 401", 401);
  };
  const written: string[] = [];
  let ended = false;
  const feed = serveConnection(new ImapSession(api, "bridge-pass"), { write: (d) => written.push(d), end: () => (ended = true) }, 10);
  feed("a LOGIN me bridge-pass\r\nb SELECT INBOX\r\nc IDLE\r\n");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(written.join(""), /BYE the app password was refused/);
  assert.ok(ended);
});

test("the message cache keeps to its message and byte budgets", async () => {
  const data = rows();
  data.push({ uid: 3, flags: [], date: "2026-12-02T10:00:00.000Z", raw: "x".repeat(5000), modseq: 3 });
  const { api } = fakeApi(data);
  const view = await loadFolder(api, { id: "inbox", name: "INBOX" });
  const cache = new MessageCache(2, 4000);
  const got = await cache.get(api, view, [1, 2, 3]);
  assert.equal(got.size, 3);
  assert.ok(cache.size.messages <= 2 && cache.size.bytes <= 4000);
  assert.equal(cache.size.messages, 2); // the 5000-octet message is served but not kept
});

test("failed logins count across connections; the right password waits out the window", async () => {
  const { api } = fakeApi(rows());
  const guard = new LoginGuard(3, 60_000);
  for (let i = 0; i < 3; i += 1) {
    const fresh = new ImapSession(api, "bridge-pass", { guard });
    assert.match((await fresh.handle("a LOGIN me nope"))[0]!, /AUTHENTICATIONFAILED/);
  }
  const next = new ImapSession(api, "bridge-pass", { guard });
  assert.match((await next.handle("b LOGIN me bridge-pass"))[0]!, /too many failed logins/);
  assert.equal(guard.blocked(Date.now() + 61_000), false);
});
