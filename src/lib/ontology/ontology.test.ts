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

test("store: nested array values are isolated from callers on write and read", () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: "Tagged", primaryKey: "id", schemaVersion: 1,
    properties: {
      id: { name: "id", type: "string", description: "", required: true },
      tags: { name: "tags", type: "array", description: "", required: false },
    },
  });
  const s = new OntologyStore(reg);
  const input = { id: "t1", tags: ["a"] };
  s.upsertObject("Tagged", input);
  input.tags.push("mutated-after-write");
  (s.getObject("Tagged", "t1")!.tags as string[]).push("mutated-via-get");
  (s.listObjects("Tagged")[0].tags as string[]).push("mutated-via-list");
  assert.deepEqual(s.getObject("Tagged", "t1")!.tags, ["a"]);
});

test("lineage edges deep-copy metadata so callers cannot mutate stored edges", () => {
  const g = new LineageGraph();
  const metadata = { tags: ["a"], nested: { n: 1 } };
  const added = g.addEdge({
    id: "m1",
    source: { type: "table", id: "t" },
    target: { type: "metric", id: "m" },
    edgeType: "derived-from",
    metadata,
  });
  metadata.tags.push("b");
  added.metadata!.nested = { n: 2 };
  (g.listEdges()[0].metadata!.tags as string[]).push("c");
  assert.deepEqual(g.listEdges()[0].metadata, { tags: ["a"], nested: { n: 1 } });
});

test("lineage: rejects unparseable timestamps and invalid maxDepth", () => {
  const g = new LineageGraph();
  const edge = { id: "t1", source: { type: "a", id: "1" }, target: { type: "b", id: "2" }, edgeType: "derived-from" as const };
  assert.throws(() => g.addEdge({ ...edge, timestamp: "not-a-date" }), /timestamp/);
  assert.equal(g.listEdges().length, 0);
  g.addEdge({ ...edge, timestamp: "2026-12-20T11:00:00.000Z" });
  assert.throws(() => g.impactAnalysis({ type: "a", id: "1" }, { maxDepth: -1 }), /maxDepth/);
  assert.throws(() => g.impactAnalysis({ type: "a", id: "1" }, { maxDepth: Number.NaN }), /maxDepth/);
  assert.equal(g.impactAnalysis({ type: "a", id: "1" }, { maxDepth: 0 }).length, 0);
});
