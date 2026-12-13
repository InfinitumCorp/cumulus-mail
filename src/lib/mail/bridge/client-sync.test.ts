import assert from "node:assert/strict";
import test from "node:test";
import {
  applySyncPage,
  BRIDGE_SYSTEM_FOLDERS,
  initialFolderSyncs,
  pollAllFolders,
  bridgeOrigin,
  MAX_PAGES_PER_POLL,
  pollFolder,
  validBridgeToken,
  type FolderSync,
  type SyncPage,
} from "./client-sync.ts";

const TOKEN = "cmb_abcdefghijklmnopqrstuv";
const empty = (): FolderSync => ({ remote: "inbox", modseq: 0, folder: { name: "INBOX", messages: [] } });
const page = (over: Partial<SyncPage>): SyncPage => ({ folder: "inbox", uidvalidity: 100, uidNext: 1, modseq: 0, more: false, changes: [], ...over });
const row = (uid: number, modseq: number, expunged = false) => ({ uid, messageId: `m${uid}`, modseq, expunged });

/** A fake fetch that answers from a queue and records each request body. */
function fakeFetch(answers: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) throw new Error("no more answers");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const ok = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers });

test("bridgeOrigin: https anywhere, http only to this computer, no credentials", () => {
  assert.equal(bridgeOrigin("https://mail.cumuluscloud.app/some/path"), "https://mail.cumuluscloud.app");
  assert.equal(bridgeOrigin("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.equal(bridgeOrigin("http://localhost:3000"), "http://localhost:3000");
  assert.throws(() => bridgeOrigin("http://mail.cumuluscloud.app"), /https/);
  assert.throws(() => bridgeOrigin("http://localhost.evil.test"), /https/);
  assert.throws(() => bridgeOrigin("ftp://mail.cumuluscloud.app"), /https/);
  assert.throws(() => bridgeOrigin("https://user:pw@mail.cumuluscloud.app"), /credentials/);
  assert.throws(() => bridgeOrigin("not a url"), /URL/);
});

test("validBridgeToken accepts app passwords only", () => {
  assert.equal(validBridgeToken(TOKEN), true);
  assert.equal(validBridgeToken("cmb_short"), false);
  assert.equal(validBridgeToken("Bearer cmb_abcdefghijklmnopqrstuv"), false);
  assert.equal(validBridgeToken(`${TOKEN}\r\nx-evil: 1`), false);
});

test("applySyncPage adds, keeps and expunges UIDs in order and records UIDVALIDITY and modseq", () => {
  let state = applySyncPage(empty(), page({ modseq: 3, changes: [row(2, 2), row(1, 1), row(3, 3)] }));
  assert.deepEqual(state.folder.messages.map((m) => m.uid), [1, 2, 3]);
  assert.equal(state.folder.uidValidity, 100);
  assert.equal(state.modseq, 3);
  assert.equal(state.folder.messages[0]!.subject, "(message m1)");
  // A message whose body was fetched already is kept as it is.
  state.folder.messages[1] = { ...state.folder.messages[1]!, subject: "real", body: "hello", bytes: 5 };
  const before = state;
  state = applySyncPage(state, page({ modseq: 5, changes: [row(2, 4), row(1, 5, true)] }));
  assert.deepEqual(state.folder.messages.map((m) => m.uid), [2, 3]);
  assert.equal(state.folder.messages[0]!.subject, "real");
  assert.equal(before.folder.messages.length, 3, "the input state is not changed");
});

test("applySyncPage drops the cache on a new UIDVALIDITY", () => {
  const state = applySyncPage(empty(), page({ modseq: 2, changes: [row(1, 1), row(2, 2)] }));
  const next = applySyncPage(state, page({ uidvalidity: 200, modseq: 1, changes: [row(1, 1)] }));
  assert.deepEqual(next.folder.messages.map((m) => m.uid), [1]);
  assert.equal(next.folder.uidValidity, 200);
});

test("applySyncPage strips control characters from the placeholder subject", () => {
  const state = applySyncPage(empty(), page({ changes: [{ uid: 1, messageId: "a\r\nFrom: evil", modseq: 1, expunged: false }] }));
  assert.equal(state.folder.messages[0]!.subject, "(message aFrom: evil)");
});

test("pollFolder follows pages, sends the token and the last modseq, and never follows redirects", async () => {
  const { fn, calls } = fakeFetch([
    ok(page({ modseq: 2, more: true, changes: [row(1, 1), row(2, 2)] })),
    ok(page({ modseq: 3, more: false, changes: [row(3, 3)] })),
  ]);
  const result = await pollFolder(empty(), { origin: "https://mail.example", token: TOKEN, fetch: fn });
  assert.equal(result.error, undefined);
  assert.equal(result.pages, 2);
  assert.deepEqual(result.state.folder.messages.map((m) => m.uid), [1, 2, 3]);
  assert.equal(calls[0]!.url, "https://mail.example/api/bridge/sync");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0]!.init.redirect, "error");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { folder: "inbox", sinceModseq: 0 });
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { folder: "inbox", sinceModseq: 2 });
});

test("pollFolder restarts from modseq 0 when the folder is renumbered mid-sync", async () => {
  const start = applySyncPage(empty(), page({ modseq: 5, changes: [row(1, 1), row(5, 5)] }));
  const { fn, calls } = fakeFetch([
    ok(page({ uidvalidity: 999, modseq: 7, changes: [row(9, 7)] })),
    ok(page({ uidvalidity: 999, modseq: 2, changes: [row(1, 1), row(2, 2)] })),
  ]);
  const result = await pollFolder(start, { origin: "https://mail.example", token: TOKEN, fetch: fn });
  assert.equal(result.error, undefined);
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)).sinceModseq, 0);
  assert.equal(result.state.folder.uidValidity, 999);
  assert.deepEqual(result.state.folder.messages.map((m) => m.uid), [1, 2]);
});

test("pollFolder keeps the merged state on errors and reports them", async () => {
  const first = await pollFolder(empty(), {
    origin: "https://mail.example",
    token: TOKEN,
    fetch: fakeFetch([ok(page({ modseq: 1, more: true, changes: [row(1, 1)] })), new Response("no", { status: 401 })]).fn,
  });
  assert.equal(first.error, "http 401");
  assert.equal(first.state.modseq, 1);
  assert.deepEqual(first.state.folder.messages.map((m) => m.uid), [1]);

  const limited = await pollFolder(empty(), {
    origin: "https://mail.example",
    token: TOKEN,
    fetch: fakeFetch([new Response("{}", { status: 429, headers: { "retry-after": "17" } })]).fn,
  });
  assert.deepEqual([limited.error, limited.retryAfterSeconds], ["rate_limited", 17]);

  const network = await pollFolder(empty(), { origin: "https://mail.example", token: TOKEN, fetch: fakeFetch([new Error("down")]).fn });
  assert.equal(network.error, "network: down");

  const junk = await pollFolder(empty(), { origin: "https://mail.example", token: TOKEN, fetch: fakeFetch([new Response("<html>")]).fn });
  assert.equal(junk.error, "bad_json");

  const shape = await pollFolder(empty(), {
    origin: "https://mail.example",
    token: TOKEN,
    fetch: fakeFetch([ok(page({ changes: [{ uid: -1, messageId: "x", modseq: 1, expunged: false }] }))]).fn,
  });
  assert.equal(shape.error, "bad_page");
  assert.deepEqual(shape.state, empty());
});

test("pollFolder stops a server that answers more forever", async () => {
  let modseq = 0;
  const fn = (async () => {
    modseq += 1;
    return ok(page({ modseq, more: true, changes: [row(modseq, modseq)] }));
  }) as unknown as typeof fetch;
  const result = await pollFolder(empty(), { origin: "https://mail.example", token: TOKEN, fetch: fn });
  assert.equal(result.error, "too_many_pages");
  assert.equal(result.pages, MAX_PAGES_PER_POLL);
  assert.equal(result.state.folder.messages.length, MAX_PAGES_PER_POLL);
});

test("pollFolder stops when more is set but modseq does not move", async () => {
  const start = applySyncPage(empty(), page({ modseq: 4, changes: [row(1, 1)] }));
  const { fn, calls } = fakeFetch([ok(page({ modseq: 4, more: true, changes: [row(1, 1)] })), ok(page({}))]);
  const result = await pollFolder(start, { origin: "https://mail.example", token: TOKEN, fetch: fn });
  assert.equal(result.error, undefined);
  assert.equal(calls.length, 1);
});

test("pollFolder refuses a plain-http origin before sending the token", async () => {
  const { fn, calls } = fakeFetch([]);
  await assert.rejects(pollFolder(empty(), { origin: "http://mail.example", token: TOKEN, fetch: fn }), /https/);
  assert.equal(calls.length, 0);
});

test("initialFolderSyncs: every server system folder, Quarantine shown as Junk", () => {
  const syncs = initialFolderSyncs();
  assert.deepEqual(syncs.map((s) => s.remote), ["inbox", "sent", "drafts", "archive", "trash", "quarantine"]);
  assert.deepEqual(syncs.map((s) => s.folder.name), ["INBOX", "Sent", "Drafts", "Archive", "Trash", "Junk"]);
  assert.equal(syncs[0].folder.specialUse, undefined);
  assert.equal(syncs[5].folder.specialUse, "\\Junk");
  assert.ok(syncs.every((s) => s.modseq === 0 && s.folder.messages.length === 0));
  assert.equal(BRIDGE_SYSTEM_FOLDERS.length, 6);
});

test("pollAllFolders: polls each folder in order and keeps special-use flags", async () => {
  const states = initialFolderSyncs().slice(0, 2);
  const { fn, calls } = fakeFetch([
    ok(page({ folder: "inbox", modseq: 3, changes: [row(1, 3)] })),
    ok(page({ folder: "sent", modseq: 5, changes: [row(1, 4), row(2, 5)] })),
  ]);
  const result = await pollAllFolders(states, { origin: "https://mail.cumuluscloud.app", token: TOKEN, fetch: fn });
  assert.deepEqual(calls.map((c) => JSON.parse(String(c.init.body)).folder), ["inbox", "sent"]);
  assert.deepEqual(result.errors, []);
  assert.equal(result.retryAfterSeconds, undefined);
  assert.equal(result.states[0].folder.messages.length, 1);
  assert.equal(result.states[1].folder.messages.length, 2);
  assert.equal(result.states[1].folder.name, "Sent");
  assert.equal(result.states[1].folder.specialUse, "\\Sent");
  assert.equal(result.states[1].modseq, 5);
  assert.equal(states[1].modseq, 0, "input states are not changed");
});

test("pollAllFolders: one folder's error does not stop the rest; a 429 pauses the round", async () => {
  const states = initialFolderSyncs().slice(0, 3);
  const { fn, calls } = fakeFetch([
    new Response("nope", { status: 500 }),
    ok(page({ folder: "sent", modseq: 2, changes: [row(1, 2)] })),
    new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
  ]);
  const result = await pollAllFolders(states, { origin: "https://mail.cumuluscloud.app", token: TOKEN, fetch: fn });
  assert.equal(calls.length, 3);
  assert.deepEqual(result.errors, [
    { remote: "inbox", error: "http 500" },
    { remote: "drafts", error: "rate_limited" },
  ]);
  assert.equal(result.retryAfterSeconds, 120);
  assert.equal(result.states[0].modseq, 0);
  assert.equal(result.states[1].folder.messages.length, 1);

  const more = initialFolderSyncs();
  const limited = fakeFetch([new Response("", { status: 429 })]);
  const stopped = await pollAllFolders(more, { origin: "https://mail.cumuluscloud.app", token: TOKEN, fetch: limited.fn });
  assert.equal(limited.calls.length, 1, "after a 429 the other folders are not asked");
  assert.equal(stopped.retryAfterSeconds, 60);
  assert.equal(stopped.states.length, 6);
});
