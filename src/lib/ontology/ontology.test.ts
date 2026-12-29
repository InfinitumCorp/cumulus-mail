import test from "node:test";
import assert from "node:assert/strict";
import { globalOntologyRegistry, OntologyRegistry } from "./registry.ts";
import { globalLineageGraph, LineageGraph } from "./lineage.ts";
import { OntologyStore, OntologyValidationError } from "./store.ts";

test("registry contains expected seed types", () => {
  const mailbox = globalOntologyRegistry.getObjectType("Mailbox");
  assert.ok(mailbox);
  assert.equal(mailbox.primaryKey, "id");
  assert.equal(mailbox.properties.id.type, "string");
  for (const t of ["Mailbox", "Message", "Thread", "Attachment", "Label", "Contact", "Domain"]) {
    assert.ok(globalOntologyRegistry.getObjectType(t), t);
  }
  for (const l of ["Message-in-Thread", "Message-from-Contact", "Message-to-Contact", "Message-has-Attachment", "Mailbox-has-Label"]) {
    assert.ok(globalOntologyRegistry.getLinkType(l), l);
  }
  assert.equal(globalOntologyRegistry.getLinkType("Message-to-Contact")?.cardinality, "many-to-many");
  assert.ok(globalOntologyRegistry.getObjectType("Message")?.metrics?.bounce_rate);
});

test("registry validates objects correctly", () => {
  const validResult = globalOntologyRegistry.validateObject("Mailbox", { id: "mb1", email: "user@example.com", paused: false });
  assert.equal(validResult.valid, true);
  const invalidResult = globalOntologyRegistry.validateObject("Mailbox", { id: "mb2" }); // missing email
  assert.equal(invalidResult.valid, false);
  assert.ok(invalidResult.errors.length > 0);
});

test("lineage graph tracks edges", () => {
  const g = new LineageGraph();
  g.addEdge({ id: "e1", source: { type: "Mailbox", id: "mb1" }, target: { type: "Message", id: "m1" }, edgeType: "source-of", timestamp: new Date().toISOString() });
  const upstream = g.getUpstream("Message", "m1");
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0].source.type, "Mailbox");
  assert.ok(globalLineageGraph instanceof LineageGraph);
});

// ---- store: object writes and link cardinality ----

function seeded() {
  let t = 0;
  const store = new OntologyStore(globalOntologyRegistry, { now: () => new Date(Date.UTC(2026, 11, 20, 0, 0, t++)) });
  store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test" });
  store.upsertObject("Thread", { id: "t1", subject: "Hi" });
  store.upsertObject("Thread", { id: "t2", subject: "Other" });
  store.upsertObject("Message", { id: "m1", threadId: "t1", mailboxId: "mb1", unread: true });
  store.upsertObject("Message", { id: "m2", threadId: "t1", mailboxId: "mb1", unread: false });
  store.upsertObject("Contact", { email: "bob@example.test", name: "Bob" });
  store.upsertObject("Contact", { email: "cy@example.test" });
  store.upsertObject("Attachment", { id: "at1", messageId: "m1", filename: "a.pdf", size: 10 });
  return store;
}

test("store: writes are validated against the object type", () => {
  const store = seeded();
  assert.throws(() => store.upsertObject("Message", { id: "m9", threadId: "t1", mailboxId: "mb1" }), OntologyValidationError);
  assert.throws(() => store.upsertObject("Message", { id: "m9", threadId: "t1", mailboxId: "mb1", unread: "yes" }), /expected type 'boolean'/);
  assert.throws(() => store.upsertObject("Nope", { id: "x" }), /not registered/);
  assert.equal(store.getObject("Message", "m9"), undefined);
  // a returned copy cannot change the stored object
  const m = store.getObject("Message", "m1")!;
  m.unread = false;
  assert.equal(store.getObject("Message", "m1")?.unread, true);
});

test("store: deprecated object types refuse writes", () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({ name: "Old", primaryKey: "id", schemaVersion: 1, deprecated: true, properties: { id: { name: "id", type: "string", description: "", required: true } } });
  assert.throws(() => new OntologyStore(reg).upsertObject("Old", { id: "1" }), /deprecated/);
});

test("store: many-to-one link allows one target per source", () => {
  const store = seeded();
  store.addLink("Message-in-Thread", "m1", "t1");
  store.addLink("Message-in-Thread", "m2", "t1"); // many messages, one thread
  assert.throws(() => store.addLink("Message-in-Thread", "m1", "t2"), /many-to-one/);
  assert.throws(() => store.addLink("Message-in-Thread", "m1", "t1"), /already exists/);
  assert.equal(store.listLinks("Message-in-Thread").length, 2);
});

test("store: one-to-many link allows one source per target", () => {
  const store = seeded();
  store.upsertObject("Message", { id: "m3", threadId: "t2", mailboxId: "mb1", unread: false });
  store.addLink("Message-has-Attachment", "m1", "at1");
  assert.throws(() => store.addLink("Message-has-Attachment", "m3", "at1"), /one-to-many/);
});

test("store: many-to-many link allows both sides to repeat", () => {
  const store = seeded();
  store.addLink("Message-to-Contact", "m1", "bob@example.test");
  store.addLink("Message-to-Contact", "m1", "cy@example.test");
  store.addLink("Message-to-Contact", "m2", "bob@example.test");
  assert.equal(store.listLinks("Message-to-Contact").length, 3);
});

test("store: one-to-one link is checked on both sides", () => {
  const reg = new OntologyRegistry();
  const idProp = { id: { name: "id", type: "string" as const, description: "", required: true } };
  reg.registerObjectType({ name: "A", primaryKey: "id", schemaVersion: 1, properties: idProp });
  reg.registerObjectType({ name: "B", primaryKey: "id", schemaVersion: 1, properties: idProp });
  reg.registerLinkType({ name: "A-B", sourceType: "A", targetType: "B", cardinality: "one-to-one", description: "" });
  const s = new OntologyStore(reg);
  for (const id of ["a1", "a2"]) s.upsertObject("A", { id });
  for (const id of ["b1", "b2"]) s.upsertObject("B", { id });
  s.addLink("A-B", "a1", "b1");
  assert.throws(() => s.addLink("A-B", "a1", "b2"), /one-to-one/);
  assert.throws(() => s.addLink("A-B", "a2", "b1"), /one-to-one/);
  s.addLink("A-B", "a2", "b2");
});

test("store: links need registered types and existing ends", () => {
  const store = seeded();
  assert.throws(() => store.addLink("No-Such-Link", "m1", "t1"), /not registered/);
  assert.throws(() => store.addLink("Message-in-Thread", "m404", "t1"), /source Message 'm404' does not exist/);
  assert.throws(() => store.addLink("Message-in-Thread", "m1", "t404"), /target Thread 't404' does not exist/);
});

test("store: neighbours by direction and link type; delete cascades links", () => {
  const store = seeded();
  store.addLink("Message-in-Thread", "m1", "t1");
  store.addLink("Message-in-Thread", "m2", "t1");
  store.addLink("Message-from-Contact", "m1", "bob@example.test");
  store.addLink("Message-has-Attachment", "m1", "at1");

  const inThread = store.neighbours("Thread", "t1", { direction: "in" }).map((n) => n.id).sort();
  assert.deepEqual(inThread, ["m1", "m2"]);
  assert.deepEqual(store.neighbours("Thread", "t1", { direction: "out" }), []);
  const fromM1 = store.neighbours("Message", "m1", { direction: "out" }).map((n) => `${n.linkType}:${n.id}`).sort();
  assert.deepEqual(fromM1, ["Message-from-Contact:bob@example.test", "Message-has-Attachment:at1", "Message-in-Thread:t1"]);
  assert.deepEqual(store.neighbours("Message", "m1", { linkType: "Message-in-Thread" }).map((n) => n.type), ["Thread"]);

  assert.equal(store.deleteObject("Message", "m1"), true);
  assert.equal(store.deleteObject("Message", "m1"), false);
  assert.deepEqual(store.neighbours("Thread", "t1").map((n) => n.id), ["m2"]);
  assert.equal(store.listLinks("Message-has-Attachment").length, 0);
  assert.equal(store.listLinks("Message-from-Contact").length, 0);
});

// ---- lineage: validation, audit timestamps and impact analysis ----

function mailLineage() {
  const g = new LineageGraph({ now: () => new Date("2026-12-20T11:00:00.000Z") });
  // D1 table column -> Message.unread -> Mailbox.unread_count metric -> agent + API route
  g.addEdge({ id: "l1", source: { type: "d1.table", id: "messages", field: "is_read" }, target: { type: "Message", id: "*", field: "unread" }, edgeType: "transformation" });
  g.addEdge({ id: "l2", source: { type: "d1.table", id: "messages", field: "received_at" }, target: { type: "Message", id: "*", field: "receivedAt" }, edgeType: "transformation" });
  g.addEdge({ id: "l3", source: { type: "Message", id: "*", field: "unread" }, target: { type: "Metric", id: "unread_count" }, edgeType: "derived-from" });
  g.addEdge({ id: "l4", source: { type: "Message", id: "*", field: "receivedAt" }, target: { type: "Metric", id: "response_time" }, edgeType: "derived-from" });
  g.addEdge({ id: "l5", source: { type: "Metric", id: "unread_count" }, target: { type: "agent", id: "inbox-triage" }, edgeType: "consumed-by" });
  g.addEdge({ id: "l6", source: { type: "Metric", id: "unread_count" }, target: { type: "route", id: "GET /api/ontology/metrics" }, edgeType: "consumed-by" });
  g.addEdge({ id: "l7", source: { type: "agent", id: "inbox-triage" }, target: { type: "Metric", id: "unread_count" }, edgeType: "source-of" }); // cycle
  return g;
}

test("lineage: edges are validated and timestamped", () => {
  const g = mailLineage();
  assert.equal(g.listEdges()[0].timestamp, "2026-12-20T11:00:00.000Z");
  assert.throws(() => g.addEdge({ id: "l1", source: { type: "a", id: "1" }, target: { type: "b", id: "2" }, edgeType: "transformation" }), /already exists/);
  assert.throws(() => g.addEdge({ id: "x", source: { type: "", id: "1" }, target: { type: "b", id: "2" }, edgeType: "transformation" }), /non-empty/);
  assert.throws(() => g.addEdge({ id: "y", source: { type: "a", id: "1" }, target: { type: "a", id: "1" }, edgeType: "transformation" }), /itself/);
  assert.throws(() => g.addEdge({ id: "z", source: { type: "a", id: "1" }, target: { type: "b", id: "2" }, edgeType: "bogus" as never }), /Unknown/);
  // returned edges are copies
  g.listEdges()[0].source.id = "tampered";
  assert.equal(g.listEdges()[0].source.id, "messages");
});

test("lineage: field-level impact analysis follows only that column", () => {
  const g = mailLineage();
  const impact = g.impactAnalysis({ type: "d1.table", id: "messages", field: "is_read" });
  assert.deepEqual(
    impact.map((e) => `${e.depth}:${e.node.type}/${e.node.id}${e.node.field ? "." + e.node.field : ""}`),
    ["1:Message/*.unread", "2:Metric/unread_count", "3:agent/inbox-triage", "3:route/GET /api/ontology/metrics"],
  );
  assert.deepEqual(impact[3].via, ["l1", "l3", "l6"]);
  // response_time does not depend on is_read
  assert.ok(!impact.some((e) => e.node.id === "response_time"));
});

test("lineage: object-level impact covers every field and stops at cycles and maxDepth", () => {
  const g = mailLineage();
  const all = g.impactAnalysis({ type: "d1.table", id: "messages" }).map((e) => e.node.id);
  assert.ok(all.includes("unread_count") && all.includes("response_time") && all.includes("inbox-triage"));
  assert.equal(new Set(all.map(String)).size, all.length - 1); // Message/* appears twice (two fields), nothing else repeats
  assert.deepEqual(g.impactAnalysis({ type: "d1.table", id: "messages", field: "is_read" }, { maxDepth: 1 }).length, 1);
  assert.deepEqual(g.impactAnalysis({ type: "route", id: "GET /api/ontology/metrics" }), []);
});

test("lineage: provenance traces a metric back to its source columns, cycle-safe", () => {
  const g = mailLineage();
  const prov = g.provenance({ type: "Metric", id: "unread_count" });
  const ids = prov.map((e) => `${e.depth}:${e.node.type}/${e.node.id}${e.node.field ? "." + e.node.field : ""}`);
  assert.deepEqual(ids.slice(0, 3), ["1:Message/*.unread", "1:agent/inbox-triage", "2:d1.table/messages.is_read"]);
  assert.deepEqual(prov.find((e) => e.node.type === "d1.table")?.via, ["l3", "l1"]);
  assert.ok(!ids.some((i) => i.includes("received_at")));
  assert.equal(g.provenance({ type: "Metric", id: "unread_count" }, { maxDepth: 1 }).length, 2);
  assert.deepEqual(g.provenance({ type: "d1.table", id: "messages", field: "is_read" }), []);
});

test("registry: wrong property type is rejected and reported", () => {
  const res = globalOntologyRegistry.validateObject("Mailbox", { id: "mb3", email: 42, paused: "no" });
  assert.equal(res.valid, false);
  assert.ok(res.errors.length >= 1);
});

test("store: deleting an object also removes links on both ends", () => {
  const reg = new OntologyRegistry();
  const prop = (name: string) => ({ name, type: "string" as const, description: "", required: true });
  reg.registerObjectType({ name: "A", primaryKey: "id", schemaVersion: 1, properties: { id: prop("id") } });
  reg.registerObjectType({ name: "B", primaryKey: "id", schemaVersion: 1, properties: { id: prop("id") } });
  reg.registerLinkType({ name: "A-to-B", sourceType: "A", targetType: "B", cardinality: "many-to-many", directional: true } as never);
  const s = new OntologyStore(reg);
  s.upsertObject("A", { id: "a" });
  s.upsertObject("B", { id: "b" });
  s.addLink("A-to-B", "a", "b");
  assert.equal(s.listLinks("A-to-B").length, 1);
  s.deleteObject("B", "b");
  assert.equal(s.listLinks("A-to-B").length, 0);
});

test("lineage: addEdge rejects self-edges, duplicate ids and unknown edge types; provenance honours maxDepth", () => {
  const g = new LineageGraph({ now: () => new Date("2026-12-22T00:00:00Z") });
  const a = { type: "d1.table", id: "a" };
  const b = { type: "d1.table", id: "b" };
  const c = { type: "d1.table", id: "c" };
  const e1 = g.addEdge({ id: "e1", edgeType: "transformation", source: a, target: b });
  assert.equal(e1.timestamp, "2026-12-22T00:00:00.000Z");
  g.addEdge({ id: "e2", edgeType: "derived-from", source: b, target: c });
  assert.throws(() => g.addEdge({ id: "e1", edgeType: "transformation", source: b, target: c }), /already exists/);
  assert.throws(() => g.addEdge({ id: "e3", edgeType: "transformation", source: a, target: a }), /itself/);
  assert.throws(() => g.addEdge({ id: "e4", edgeType: "bogus" as never, source: a, target: c }), /Unknown lineage edge type/);
  assert.equal(g.listEdges().length, 2);
  assert.deepEqual(g.provenance(c).map((e) => e.node.id), ["b", "a"]);
  assert.deepEqual(g.provenance(c, { maxDepth: 1 }).map((e) => e.node.id), ["b"]);
});

test("lineage: getUpstream/getDownstream filter by field and return copies", () => {
  const g = mailLineage();
  const all = g.getDownstream("d1.table", "messages");
  assert.ok(all.length >= 1);
  const onlyIsRead = g.getDownstream("d1.table", "messages", "is_read");
  assert.ok(onlyIsRead.every((e) => e.source.field === "is_read"));
  assert.deepEqual(g.getDownstream("d1.table", "messages", "no_such_column"), []);
  assert.deepEqual(g.getUpstream("nothing", "nowhere"), []);
  const target = all[0].target;
  const up = g.getUpstream(target.type, target.id);
  assert.ok(up.some((e) => e.id === all[0].id));
  up[0].id = "tampered";
  assert.ok(g.listEdges().every((e) => e.id !== "tampered"));
});

test("store: removeLink, listLinks filter, copy isolation and createdAt validation", () => {
  const reg = new OntologyRegistry();
  const prop = (name: string) => ({ name, type: "string" as const, description: "", required: true });
  reg.registerObjectType({ name: "A", primaryKey: "id", schemaVersion: 1, properties: { id: prop("id") } });
  reg.registerObjectType({ name: "B", primaryKey: "id", schemaVersion: 1, properties: { id: prop("id") } });
  reg.registerLinkType({ name: "A-to-B", sourceType: "A", targetType: "B", cardinality: "many-to-many", directional: true } as never);
  const s = new OntologyStore(reg, { now: () => new Date("2026-12-23T00:00:00Z") });
  s.upsertObject("A", { id: "a" });
  s.upsertObject("B", { id: "b" });
  assert.throws(() => s.addLink("A-to-B", "a", "b", { createdAt: "nope" }), OntologyValidationError);
  const l = s.addLink("A-to-B", "a", "b");
  assert.equal(l.createdAt, "2026-12-23T00:00:00.000Z");
  l.createdAt = "tampered";
  assert.equal(s.listLinks()[0].createdAt, "2026-12-23T00:00:00.000Z");
  assert.equal(s.listLinks("missing").length, 0);
  const rec = s.getObject("A", "a")!;
  rec.id = "zzz";
  assert.equal(s.getObject("A", "a")!.id, "a");
  assert.equal(s.removeLink("A-to-B", "a", "x"), false);
  assert.equal(s.removeLink("A-to-B", "a", "b"), true);
  assert.equal(s.listLinks().length, 0);
});

test("store: getObject/listObjects return copies and upsert stores a copy", () => {
  const store = new OntologyStore(globalOntologyRegistry);
  const rec = { id: "mbx", email: "z@example.test", name: "Zed" };
  store.upsertObject("Mailbox", rec);
  rec.name = "Mutated";
  assert.equal(store.getObject("Mailbox", "mbx")?.name, "Zed");
  const got = store.getObject("Mailbox", "mbx")!;
  got.name = "Changed";
  store.listObjects("Mailbox")[0].name = "Changed";
  assert.equal(store.getObject("Mailbox", "mbx")?.name, "Zed");
});

test("store: deleteObject cascades links and reports missing objects", () => {
  const store = seeded();
  store.addLink("Message-in-Thread", "m1", "t1");
  store.addLink("Message-in-Thread", "m2", "t1");
  assert.equal(store.deleteObject("Thread", "t1"), true);
  assert.equal(store.listLinks("Message-in-Thread").length, 0);
  assert.equal(store.getObject("Message", "m1")?.id, "m1");
  assert.equal(store.deleteObject("Thread", "t1"), false);
});

test("store: removeLink removes only the matching link and reports misses", () => {
  const store = seeded();
  store.addLink("Message-in-Thread", "m1", "t1");
  store.addLink("Message-in-Thread", "m2", "t1");
  assert.equal(store.removeLink("Message-in-Thread", "m1", "t1"), true);
  assert.equal(store.removeLink("Message-in-Thread", "m1", "t1"), false);
  assert.equal(store.removeLink("Message-in-Thread", "m9", "t1"), false);
  assert.deepEqual(store.listLinks("Message-in-Thread").map((l) => l.sourceId), ["m2"]);
});

test("store: upsert refuses unregistered types and replaces (not merges) existing records", () => {
  const store = seeded();
  assert.throws(() => store.upsertObject("Nope", { id: "x" }), OntologyValidationError);
  store.upsertObject("Mailbox", { id: "mbx", email: "a@example.com", name: "First" });
  store.upsertObject("Mailbox", { id: "mbx", email: "a@example.com" });
  assert.equal(store.listObjects("Mailbox").filter((r) => r.id === "mbx").length, 1);
  assert.equal(store.getObject("Mailbox", "mbx")?.name, undefined);
});

test("store: numeric primary keys are stored as strings and returned records are copies", () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({ name: "Num", primaryKey: "id", schemaVersion: 1, properties: { id: { name: "id", type: "number", description: "", required: true }, tag: { name: "tag", type: "string", description: "", required: false } } });
  const store = new OntologyStore(reg);
  assert.equal(store.upsertObject("Num", { id: 7, tag: "a" }), "7");
  const got = store.getObject("Num", "7");
  assert.ok(got);
  got.tag = "mutated";
  assert.equal(store.getObject("Num", "7")?.tag, "a");
  assert.equal(store.getObject("Num", "8"), undefined);
});

test("store: neighbours of unknown objects/types are empty and returned neighbour objects are copies", () => {
  const store = seeded();
  store.addLink("Message-in-Thread", "m1", "t1");
  assert.deepEqual(store.neighbours("Message", "nope"), []);
  assert.deepEqual(store.neighbours("NoSuchType", "m1"), []);
  assert.deepEqual(store.neighbours("Message", "m1", { linkType: "No-Such-Link" }), []);
  const [n] = store.neighbours("Message", "m1", { direction: "out" });
  assert.ok(n);
  n.object.subject = "mutated";
  assert.notEqual(store.getObject("Thread", "t1")?.subject, "mutated");
  assert.deepEqual(store.neighbours("Message", "m1", { direction: "out" }).length, 1);
});

test("store: addLink rejects unregistered link types and missing endpoints without mutating", () => {
  const store = new OntologyStore(globalOntologyRegistry);
  store.upsertObject("Thread", { id: "t1", subject: "S" });
  assert.throws(() => store.addLink("No-Such-Link", "m1", "t1"), OntologyValidationError);
  assert.throws(() => store.addLink("Message-in-Thread", "ghost", "t1"), OntologyValidationError);
  assert.equal(store.listLinks().length, 0);
});

test("store: removeLink returns false for unknown link and listLinks returns copies", () => {
  const store = new OntologyStore(globalOntologyRegistry);
  const base = { id: "rl-mb", email: "a@example.com", paused: false };
  store.upsertObject("Mailbox", base);
  store.upsertObject("Label", { id: "rl-l", name: "x", mailboxId: "rl-mb" });
  store.addLink("Mailbox-has-Label", "rl-mb", "rl-l");
  assert.equal(store.removeLink("Mailbox-has-Label", "rl-mb", "nope"), false);
  store.listLinks()[0].targetId = "mutated";
  assert.equal(store.listLinks()[0].targetId, "rl-l");
  assert.equal(store.removeLink("Mailbox-has-Label", "rl-mb", "rl-l"), true);
  assert.equal(store.listLinks().length, 0);
});
