import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { defaultMailPolicy, type Principal } from "./policy.ts";
import { MetricEngine, registerMailMetrics } from "./metrics.ts";
import { OntologyQueryEngine, OntologyQueryError, MAX_DEPTH } from "./query.ts";
import { saveOntologyFile, loadOntologyFile } from "./persistence.ts";
import { LineageGraph } from "./lineage.ts";

const fixedNow = () => new Date("2026-12-20T12:00:00Z");
const admin: Principal = { id: "user:root", roles: ["admin"] };
const owner: Principal = { id: "user:alice", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } };
const agent: Principal = { id: "agent:triage", roles: ["agent"], attributes: { mailboxIds: ["mb1"] } };
const outsider: Principal = { id: "user:mallory", roles: ["owner"], attributes: { mailboxIds: ["mb2"] } };

function seed(store = new OntologyStore(globalOntologyRegistry, { now: fixedNow })) {
  store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test", name: "Alice" });
  store.upsertObject("Mailbox", { id: "mb2", email: "b@example.test", name: "Bob" });
  store.upsertObject("Thread", { id: "t1", subject: "Quarterly report" });
  store.upsertObject("Contact", { email: "carol@example.test", name: "Carol" });
  const msgs = [
    { id: "m1", threadId: "t1", mailboxId: "mb1", subject: "Quarterly report", snippet: "secret numbers", unread: true, folder: "inbox", direction: "inbound", receivedAt: "2026-12-01T09:00:00Z" },
    { id: "m2", threadId: "t1", mailboxId: "mb1", subject: "Re: Quarterly report", unread: false, folder: "sent", direction: "outbound", deliveryStatus: "delivered", inReplyTo: "m1", sentAt: "2026-12-01T10:00:00Z", receivedAt: "2026-12-01T10:00:00Z" },
    { id: "m3", threadId: "t3", mailboxId: "mb1", subject: "Lunch?", unread: true, folder: "archive", direction: "inbound", receivedAt: "2026-12-03T12:00:00Z" },
    { id: "m4", threadId: "t4", mailboxId: "mb1", subject: "Invoice", unread: false, folder: "sent", direction: "outbound", deliveryStatus: "bounced", sentAt: "2026-12-04T08:00:00Z" },
    { id: "x1", threadId: "t1", mailboxId: "mb2", subject: "Quarterly report (Bob)", unread: true, folder: "inbox", direction: "inbound", receivedAt: "2026-12-02T09:00:00Z" },
    { id: "x2", threadId: "t9", mailboxId: "mb2", subject: "Bob's reply", unread: false, folder: "sent", direction: "outbound", deliveryStatus: "delivered", inReplyTo: "m1", sentAt: "2026-12-01T09:30:00Z" },
  ];
  for (const m of msgs) store.upsertObject("Message", m);
  store.upsertObject("Label", { id: "l1", mailboxId: "mb1", name: "Work" });
  store.upsertObject("Label", { id: "l2", mailboxId: "mb2", name: "Work" });
  store.addLink("Message-in-Thread", "m1", "t1");
  store.addLink("Message-in-Thread", "m2", "t1");
  store.addLink("Message-in-Thread", "x1", "t1");
  store.addLink("Message-from-Contact", "m1", "carol@example.test");
  store.addLink("Message-from-Contact", "x1", "carol@example.test");
  store.addLink("Mailbox-has-Label", "mb1", "l1");
  store.addLink("Mailbox-has-Label", "mb2", "l2");
  store.addLink("Message-has-Label", "m1", "l1");
  store.addLink("Message-has-Label", "m3", "l1");
  store.addLink("Message-has-Label", "x1", "l2");
  return store;
}

function engine(store = seed()) {
  return new OntologyQueryEngine({ store, policy: defaultMailPolicy(), metrics: registerMailMetrics(new MetricEngine(globalOntologyRegistry)) });
}

test("query search: operators, sorting, pagination and stable default order", () => {
  const q = engine();
  const r = q.search(admin, { type: "Message", where: { unread: true, subject: { contains: "QUARTERLY" } } });
  assert.deepEqual(r.objects.map((o) => o.id), ["m1", "x1"]);
  assert.equal(r.total, 2);

  const range = q.search(admin, { type: "Message", where: { receivedAt: { gte: "2026-12-02T00:00:00Z", lt: "2026-12-04T00:00:00Z" } } });
  assert.deepEqual(range.objects.map((o) => o.id), ["m3", "x1"]);

  const inList = q.search(admin, { type: "Message", where: { folder: { in: ["archive", "sent"] }, deliveryStatus: { exists: false } } });
  assert.deepEqual(inList.objects.map((o) => o.id), ["m3"]);

  const sorted = q.search(admin, { type: "Message", where: { receivedAt: { exists: true } }, orderBy: { property: "receivedAt", direction: "desc" }, limit: 2, offset: 1 });
  assert.equal(sorted.total, 4);
  assert.deepEqual(sorted.objects.map((o) => o.id), ["x1", "m2"]);

  const prefix = q.search(admin, { type: "Message", where: { subject: { prefix: "Re:" }, mailboxId: { ne: "mb2" } } });
  assert.deepEqual(prefix.objects.map((o) => o.id), ["m2"]);
});

test("query search: refuses unknown types, properties, operators and bad limits", () => {
  const q = engine();
  assert.throws(() => q.search(admin, { type: "Nope" }), OntologyQueryError);
  assert.throws(() => q.search(admin, { type: "Message", where: { bogus: 1 } }), /not a property/);
  assert.throws(() => q.search(admin, { type: "Message", where: { unread: { regex: ".*" } as never } }), /Unknown operator/);
  assert.throws(() => q.search(admin, { type: "Message", limit: 0 }), /limit/);
  assert.throws(() => q.search(admin, { type: "Message", offset: -1 }), /offset/);
  assert.equal(q.search(admin, { type: "Message", limit: 10_000 }).objects.length, 6, "limit is capped, not refused");
});

test("query search: row scope hides other mailboxes; agents get no snippet and cannot filter on it", () => {
  const q = engine();
  assert.deepEqual(q.search(owner, { type: "Message" }).objects.map((o) => o.id), ["m1", "m2", "m3", "m4"]);
  assert.deepEqual(q.search(outsider, { type: "Message" }).objects.map((o) => o.id), ["x1", "x2"]);
  assert.deepEqual(q.search(owner, { type: "Mailbox" }).objects.map((o) => o.id), ["mb1"], "owners see their own Mailbox row");
  const a = q.search(agent, { type: "Message", where: { id: "m1" } }).objects[0];
  assert.equal(a.subject, "Quarterly report");
  assert.equal("snippet" in a, false);
  assert.throws(() => q.search(agent, { type: "Message", where: { snippet: { contains: "secret" } } }), /Not permitted/);
  assert.throws(() => q.search(agent, { type: "Message", orderBy: { property: "snippet" } }), /Not permitted/);
  assert.equal(q.search(owner, { type: "Thread" }).total, 0, "types with no grant are invisible");
  assert.equal(q.get(owner, { type: "Message", id: "x1" }), null);
});

test("query traversal: neighbours, depth-limited BFS and policy-aware stepping stones", () => {
  const q = engine();
  const n = q.neighbours(admin, { type: "Thread", id: "t1" });
  assert.deepEqual(n.map((x) => `${x.direction}:${x.id}`).sort(), ["in:m1", "in:m2", "in:x1"]);
  assert.deepEqual(q.neighbours(admin, { type: "Message", id: "m1" }, { linkTypes: ["Message-has-Label"] }).map((x) => x.id), ["l1"]);
  assert.throws(() => q.neighbours(admin, { type: "Message", id: "m1" }, { linkTypes: ["Nope"] }), /not registered/);
  assert.throws(() => q.neighbours(owner, { type: "Message", id: "x1" }), /not found/, "invisible start is not found");

  const one = q.traverse(admin, { type: "Message", id: "m1" }, { maxDepth: 1 });
  assert.deepEqual(one.nodes.map((x) => x.id).sort(), ["carol@example.test", "l1", "t1"]);
  const two = q.traverse(admin, { type: "Message", id: "m1" }, { maxDepth: 2 });
  assert.ok(two.nodes.some((x) => x.id === "x1" && x.depth === 2));
  assert.ok(two.nodes.some((x) => x.id === "mb1" && x.depth === 2));
  const capped = q.traverse(admin, { type: "Message", id: "m1" }, { maxDepth: 99 });
  assert.ok(capped.nodes.every((x) => x.depth <= MAX_DEPTH));
  const lim = q.traverse(admin, { type: "Message", id: "m1" }, { maxDepth: 3, limit: 2 });
  assert.equal(lim.nodes.length, 2);
  assert.equal(lim.truncated, true);

  // The owner cannot see Threads or Contacts, so mb2's message is never reached through them.
  const own = q.traverse(owner, { type: "Message", id: "m1" }, { maxDepth: 4 });
  assert.deepEqual(own.nodes.map((x) => x.id).sort(), ["l1", "m3", "mb1"]);
  assert.equal(own.nodes.find((x) => x.id === "m3")!.object.snippet, undefined);
  const agentView = q.traverse(agent, { type: "Label", id: "l1" }, { maxDepth: 1 });
  assert.ok(agentView.nodes.every((x) => !("snippet" in x.object)));
});

test("query paths: every simple multi-hop path, shortest first, depth- and count-limited", () => {
  const q = engine();
  const r = q.paths(admin, { type: "Message", id: "m1" }, { type: "Message", id: "x1" }, { maxDepth: 4 });
  const short = r.paths.filter((p) => p.length === 2).map((p) => p.map((h) => h.id).join(">")).sort();
  assert.deepEqual(short, ["carol@example.test>x1", "t1>x1"]);
  assert.equal(r.paths.length, 2, "no other route joins m1 and x1 within 4 hops");
  // m1 -> t1 -> m2 is a dead end; m1 -> l1 -> m3 is a dead end; a 3-hop path appears once m3 joins t1.
  const store2 = seed();
  store2.addLink("Message-in-Thread", "m3", "t1");
  store2.addLink("Message-has-Label", "m2", "l1");
  const r2 = engine(store2).paths(admin, { type: "Message", id: "m1" }, { type: "Message", id: "x1" }, { maxDepth: 4 });
  assert.ok(r2.paths.some((p) => p.map((h) => h.id).join(">") === "l1>m3>t1>x1"));
  assert.ok(r2.paths.some((p) => p.map((h) => h.id).join(">") === "l1>m2>t1>x1"));
  for (let i = 1; i < r2.paths.length; i++) assert.ok(r2.paths[i - 1].length <= r2.paths[i].length);
  for (const p of r2.paths) assert.equal(new Set(p.map((h) => `${h.type}:${h.id}`)).size, p.length, "simple paths only");

  assert.equal(q.paths(admin, { type: "Message", id: "m1" }, { type: "Message", id: "x1" }, { maxDepth: 1 }).paths.length, 0);
  const lim = q.paths(admin, { type: "Message", id: "m1" }, { type: "Message", id: "x1" }, { maxDepth: 4, maxPaths: 1 });
  assert.equal(lim.paths.length, 1);
  assert.equal(lim.truncated, true);
  const viaThread = q.paths(admin, { type: "Message", id: "m1" }, { type: "Message", id: "x1" }, { maxDepth: 4, linkTypes: ["Message-in-Thread"] });
  assert.deepEqual(viaThread.paths.map((p) => p.map((h) => h.id)), [["t1", "x1"]]);

  // Owner of mb1 sees m1 -> l1 -> mb1 but can never route to, or even name, mb2's objects.
  const own = q.paths(owner, { type: "Message", id: "m1" }, { type: "Mailbox", id: "mb1" });
  assert.deepEqual(own.paths.map((p) => p.map((h) => h.id)), [["l1", "mb1"]]);
  assert.throws(() => q.paths(owner, { type: "Message", id: "m1" }, { type: "Message", id: "x1" }), /not found/);
});

test("query aggregate: governed metrics with group-by, scoped to visible rows", () => {
  const q = engine();
  const all = q.aggregate(admin, "Mailbox", "unread_count", { groupBy: "mailboxId" });
  assert.equal(all.value, 3);
  assert.deepEqual(all.groups!.map((g) => [g.key, g.value]), [["mb1", 2], ["mb2", 1]]);
  assert.equal(q.aggregate(owner, "Mailbox", "unread_count").value, 2, "owner only counts their own mailbox");
  assert.equal(q.aggregate(outsider, "Mailbox", "unread_count").value, 1);

  assert.equal(q.aggregate(admin, "Message", "bounce_rate").value, 33.3333);
  assert.equal(q.aggregate(owner, "Message", "bounce_rate").value, 50);
  const byFolder = q.aggregate(owner, "Message", "delivery_rate", { where: { direction: "outbound" }, groupBy: "folder" });
  assert.deepEqual(byFolder.groups, [{ key: "sent", value: 50, count: 2 }]);

  assert.equal(q.aggregate(owner, "Message", "response_time").value, 3600);
  // x2 answers m1 from another mailbox; mb2's owner may not see m1, so it does not count.
  assert.equal(q.aggregate(outsider, "Message", "response_time").value, null);
  assert.equal(q.aggregate(admin, "Message", "response_time").value, 2700);

  assert.throws(() => q.aggregate(agent, "Message", "bounce_rate", { groupBy: "snippet" }), /Not permitted/);
  assert.throws(() => q.aggregate(admin, "Message", "nope"), /not available/);
  assert.throws(() => new OntologyQueryEngine({ store: seed(), policy: defaultMailPolicy() }).aggregate(admin, "Message", "bounce_rate"), /No metric engine/);
});

test("query: results are copies and a persisted store answers identically after reload", async () => {
  const store = seed();
  const q = engine(store);
  const hit = q.search(admin, { type: "Message", where: { id: "m1" } }).objects[0];
  hit.subject = "tampered";
  q.traverse(admin, { type: "Message", id: "m1" }).nodes[0].object.name = "tampered";
  assert.equal(store.getObject("Message", "m1")!.subject, "Quarterly report");

  const dir = await mkdtemp(join(tmpdir(), "ontology-query-"));
  try {
    const file = join(dir, "ontology.json");
    await saveOntologyFile(file, store, new LineageGraph({ now: fixedNow }), { now: fixedNow });
    const loaded = await loadOntologyFile(file, globalOntologyRegistry, { now: fixedNow, required: true });
    const q2 = engine(loaded.store);
    const ask = (e: OntologyQueryEngine) => ({
      s: e.search(owner, { type: "Message", orderBy: { property: "receivedAt" } }),
      p: e.paths(admin, { type: "Message", id: "m1" }, { type: "Message", id: "x1" }, { maxDepth: 4 }),
      a: e.aggregate(admin, "Mailbox", "unread_count", { groupBy: "mailboxId" }),
    });
    assert.deepEqual(ask(q2), ask(q));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("orderBy keeps missing values last in both directions and rejects bad direction", () => {
  const q = engine();
  const asc = q.search(admin, { type: "Message", where: { mailboxId: "mb1" }, orderBy: { property: "receivedAt", direction: "asc" } }).objects.map((o) => o.id);
  const desc = q.search(admin, { type: "Message", where: { mailboxId: "mb1" }, orderBy: { property: "receivedAt", direction: "desc" } }).objects.map((o) => o.id);
  assert.equal(asc[asc.length - 1], "m4", "m4 has no receivedAt");
  assert.equal(desc[desc.length - 1], "m4", "missing stays last when descending");
  assert.deepEqual(desc.slice(0, 3), ["m3", "m2", "m1"]);
  assert.throws(() => q.search(admin, { type: "Message", orderBy: { property: "receivedAt", direction: "up" as never } }), /asc or desc/);
});

test("query: outsider cannot get or search rows of another mailbox", () => {
  const q = engine();
  assert.equal(q.get(outsider, { type: "Message", id: "m1" }), null);
  const r = q.search(outsider, { type: "Message", where: { mailboxId: "mb1" } });
  assert.equal(r.objects.length, 0);
  assert.equal(r.total, 0);
  assert.ok(q.get(owner, { type: "Message", id: "m1" }));
});

test("query aggregate: agent cannot filter on a hidden column and an empty scope yields no groups", () => {
  const q = engine();
  assert.throws(() => q.aggregate(agent, "Message", "bounce_rate", { where: { snippet: "secret numbers" } }), /Not permitted/);
  const none = q.aggregate({ id: "user:nobody", roles: ["owner"], attributes: { mailboxIds: ["mb404"] } }, "Mailbox", "unread_count", { groupBy: "mailboxId" });
  assert.equal(none.value, 0);
  assert.deepEqual(none.groups ?? [], []);
});

test("query traverse: rejects bad maxDepth and clamps oversized depth to MAX_DEPTH", () => {
  const q = engine();
  const start = { type: "Thread", id: "t1" };
  assert.throws(() => q.traverse(admin, start, { maxDepth: 0 }), OntologyQueryError);
  assert.throws(() => q.traverse(admin, start, { maxDepth: 1.5 }), OntologyQueryError);
  const big = q.traverse(admin, start, { maxDepth: MAX_DEPTH + 50 });
  const capped = q.traverse(admin, start, { maxDepth: MAX_DEPTH });
  assert.deepEqual(big.nodes.map((n) => n.id), capped.nodes.map((n) => n.id));
  assert.ok(big.nodes.every((n) => n.depth <= MAX_DEPTH));
});

test("query search: exists and in conditions combine with AND semantics", () => {
  const q = engine();
  const withStatus = q.search(admin, { type: "Message", where: { mailboxId: "mb1", deliveryStatus: { exists: true } } }).objects.map((o) => o.id).sort();
  assert.deepEqual(withStatus, ["m2", "m4"]);
  const bounced = q.search(admin, { type: "Message", where: { mailboxId: "mb1", deliveryStatus: { exists: true }, folder: { in: ["sent"] }, unread: false, direction: "outbound", subject: { contains: "Invoice" } } }).objects.map((o) => o.id);
  assert.deepEqual(bounced, ["m4"]);
});

test("search pagination: offset/limit slice with stable total", () => {
  const q = engine();
  const all = q.search(admin, { type: "Message", orderBy: { property: "id" } });
  const page = q.search(admin, { type: "Message", orderBy: { property: "id" }, limit: 2, offset: 1 });
  assert.equal(page.total, all.total);
  assert.deepEqual(page.objects.map((o) => o.id), all.objects.slice(1, 3).map((o) => o.id));
});

test("query search: ne, prefix and date range (gte/lt) operators", () => {
  const q = engine();
  const ids = (where: Record<string, unknown>) =>
    q.search(admin, { type: "Message", where: { mailboxId: "mb1", ...where } as never, orderBy: { property: "id" } }).objects.map((o) => o.id);
  assert.deepEqual(ids({ folder: { ne: "sent" } }), ["m1", "m3"]);
  assert.deepEqual(ids({ subject: { prefix: "Re:" } }), ["m2"]);
  assert.deepEqual(ids({ receivedAt: { gte: "2026-12-01T10:00:00Z", lt: "2026-12-04T00:00:00Z" } }), ["m2", "m3"]);
});

test("query search: contains matches substrings and combines with other operators", () => {
  const q = engine();
  const ids = (where: Record<string, unknown>) =>
    q.search(admin, { type: "Message", where: { mailboxId: "mb1", ...where } as never, orderBy: { property: "id" } }).objects.map((o) => o.id);
  assert.deepEqual(ids({ subject: { contains: "report" } }), ["m1", "m2"]);
  assert.deepEqual(ids({ subject: { contains: "report" }, folder: "sent" }), ["m2"]);
  assert.deepEqual(ids({ subject: { contains: "no-such-text" } }), []);
});

test("query search: gt/lte bounds are exclusive/inclusive and eq/in agree", () => {
  const q = engine();
  const ids = (where: Record<string, unknown>) =>
    q.search(admin, { type: "Message", where: { mailboxId: "mb1", ...where } as never, orderBy: { property: "id" } }).objects.map((o) => o.id);
  assert.deepEqual(ids({ receivedAt: { gt: "2026-12-01T10:00:00Z" } }), ["m3"]);
  assert.deepEqual(ids({ receivedAt: { lte: "2026-12-01T10:00:00Z" } }), ["m1", "m2"]);
  assert.deepEqual(ids({ folder: { eq: "sent" } }), ids({ folder: { in: ["sent"] } }));
});

test("query paths: a start that equals its target yields no paths and is not truncated", () => {
  const q = engine();
  const r = q.paths(admin, { type: "Message", id: "m1" }, { type: "Message", id: "m1" }, { maxDepth: 4 });
  assert.deepEqual(r.paths, []);
  assert.equal(r.truncated, false);
});

test("query traversal: outsider cannot start from or search another mailbox's objects", () => {
  const q = engine();
  assert.throws(() => q.traverse(outsider, { type: "Message", id: "m1" }, { maxDepth: 2 }), /not found/);
  const r = q.search(outsider, { type: "Message", where: { id: "m1" } });
  assert.equal(r.total, 0);
});

test("query search: orderBy desc reverses order and limit is clamped to MAX_LIMIT", () => {
  const q = engine();
  const base = { type: "Message", where: { mailboxId: "mb1" } };
  const asc = q.search(admin, { ...base, orderBy: { property: "id", direction: "asc" } }).objects.map((o) => o.id);
  const desc = q.search(admin, { ...base, orderBy: { property: "id", direction: "desc" } }).objects.map((o) => o.id);
  assert.deepEqual(desc, [...asc].reverse());
  const big = q.search(admin, { ...base, limit: 1_000_000 });
  assert.equal(big.total, 4);
  assert.equal(big.objects.length, 4);
});

test("query traverse: linkTypes filter restricts hops and truncated stays false when under limit", () => {
  const q = engine();
  const r = q.traverse(admin, { type: "Thread", id: "t1" }, { maxDepth: 1, linkTypes: ["Message-in-Thread"] });
  assert.deepEqual(r.nodes.map((n) => n.id).sort(), ["m1", "m2", "x1"]);
  assert.ok(r.nodes.every((n) => n.type === "Message" && n.depth === 1));
  assert.equal(r.truncated, false);
  const none = q.traverse(admin, { type: "Thread", id: "t1" }, { maxDepth: 2, linkTypes: ["Message-from-Contact"] });
  assert.deepEqual(none.nodes, []);
});

test("query search: inherited Object.prototype names are not treated as properties", () => {
  const q = engine(new OntologyStore(globalOntologyRegistry, { now: fixedNow }));
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.throws(() => q.search(admin, { type: "Message", where: { [name]: { exists: true } } }), OntologyQueryError, name);
    assert.throws(() => q.search(admin, { type: "Message", orderBy: { property: name } }), OntologyQueryError, name);
  }
});

test("query search: rejects non-integer, NaN, null and string limit/offset values", () => {
  const q = engine();
  for (const bad of [1.5, Number.NaN, Infinity, null, "5"]) {
    assert.throws(() => q.search(admin, { type: "Message", limit: bad as never }), OntologyQueryError, `limit ${String(bad)}`);
    assert.throws(() => q.search(admin, { type: "Message", offset: bad as never }), OntologyQueryError, `offset ${String(bad)}`);
  }
  assert.throws(() => q.traverse(admin, { type: "Message", id: "m1" }, { limit: Number.NaN }), OntologyQueryError);
});

test("query traverse: direction filter separates outbound from inbound hops", () => {
  const q = engine();
  const start = { type: "Message", id: "m1" };
  const out = q.traverse(admin, start, { maxDepth: 1, direction: "out" });
  assert.ok(out.nodes.length > 0);
  assert.ok(out.nodes.some((n) => n.id === "t1"));
  assert.ok(out.nodes.every((n) => n.id !== "m2" && n.id !== "x1"));
  const inbound = q.traverse(admin, start, { maxDepth: 1, direction: "in" });
  assert.ok(!inbound.nodes.some((n) => n.id === "t1"));
  const both = q.traverse(admin, start, { maxDepth: 1 });
  assert.equal(both.nodes.length, out.nodes.length + inbound.nodes.length);
});
