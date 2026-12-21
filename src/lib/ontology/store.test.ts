import test from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry } from "./registry.ts";
import { OntologyStore, OntologyValidationError } from "./store.ts";

const prop = (name: string, type: "string" | "number" | "array" = "string", required = false) => ({ name, type, description: name, required });

function make() {
  const reg = new OntologyRegistry();
  reg.registerObjectType({ name: "Thread", primaryKey: "id", schemaVersion: 1, properties: { id: prop("id", "string", true), tags: prop("tags", "array") } as never });
  reg.registerObjectType({ name: "Message", primaryKey: "id", schemaVersion: 1, properties: { id: prop("id", "string", true) } });
  reg.registerObjectType({ name: "Label", primaryKey: "id", schemaVersion: 1, properties: { id: prop("id", "string", true) } });
  reg.registerLinkType({ name: "in-thread", sourceType: "Message", targetType: "Thread", cardinality: "many-to-one", description: "d" });
  reg.registerLinkType({ name: "pin", sourceType: "Message", targetType: "Label", cardinality: "one-to-one", description: "d" });
  reg.registerLinkType({ name: "first", sourceType: "Thread", targetType: "Message", cardinality: "one-to-many", description: "d" });
  const store = new OntologyStore(reg, { now: () => new Date("2026-01-01T00:00:00.000Z") });
  for (const id of ["m1", "m2"]) store.upsertObject("Message", { id });
  store.upsertObject("Thread", { id: "t1" });
  store.upsertObject("Thread", { id: "t2" });
  store.upsertObject("Label", { id: "l1" });
  store.upsertObject("Label", { id: "l2" });
  return store;
}

test("store: upsert rejects unknown types, invalid records and deprecated types", () => {
  const store = make();
  assert.throws(() => store.upsertObject("Nope", { id: "x" }), OntologyValidationError);
  assert.throws(() => store.upsertObject("Message", {}), OntologyValidationError);
  store.registry.registerObjectType({ name: "Old", primaryKey: "id", schemaVersion: 1, deprecated: true, properties: { id: prop("id", "string", true) } });
  assert.throws(() => store.upsertObject("Old", { id: "x" }), /deprecated/);
});

test("store: stored records are isolated from caller mutation", () => {
  const store = make();
  const rec = { id: "t3", tags: ["a"] } as Record<string, unknown>;
  store.upsertObject("Thread", rec);
  (rec.tags as string[]).push("b");
  assert.deepEqual(store.getObject("Thread", "t3")?.tags, ["a"]);
  (store.getObject("Thread", "t3")!.tags as string[]).push("c");
  assert.deepEqual(store.getObject("Thread", "t3")?.tags, ["a"]);
});

test("store: getObject/listObjects return copies", () => {
  const store = make();
  const got = store.getObject("Message", "m1")!;
  got.id = "changed";
  assert.equal(store.getObject("Message", "m1")?.id, "m1");
  store.listObjects("Message")[0].id = "zzz";
  assert.deepEqual(store.listObjects("Message").map((r) => r.id), ["m1", "m2"]);
});

test("store: links require existing endpoints, valid timestamps and no duplicates", () => {
  const store = make();
  assert.throws(() => store.addLink("missing", "m1", "t1"), /not registered/);
  assert.throws(() => store.addLink("in-thread", "nope", "t1"), /source/);
  assert.throws(() => store.addLink("in-thread", "m1", "nope"), /target/);
  assert.throws(() => store.addLink("in-thread", "m1", "t1", { createdAt: "garbage" }), /valid timestamp/);
  const l = store.addLink("in-thread", "m1", "t1");
  assert.equal(l.createdAt, "2026-01-01T00:00:00.000Z");
  assert.throws(() => store.addLink("in-thread", "m1", "t1"), /already exists/);
});

test("store: cardinality is enforced per side", () => {
  const store = make();
  // many-to-one: a message has one thread, a thread has many messages.
  store.addLink("in-thread", "m1", "t1");
  store.addLink("in-thread", "m2", "t1");
  assert.throws(() => store.addLink("in-thread", "m1", "t2"), /many-to-one/);
  // one-to-one: both sides exclusive.
  store.addLink("pin", "m1", "l1");
  assert.throws(() => store.addLink("pin", "m1", "l2"), /one-to-one/);
  assert.throws(() => store.addLink("pin", "m2", "l1"), /one-to-one/);
  // one-to-many: a target has at most one source.
  store.addLink("first", "t1", "m1");
  store.addLink("first", "t1", "m2");
  assert.throws(() => store.addLink("first", "t2", "m1"), /one-to-many/);
});

test("store: addLink returns a copy and removeLink frees cardinality", () => {
  const store = make();
  const l = store.addLink("pin", "m1", "l1");
  l.targetId = "tampered";
  assert.equal(store.listLinks("pin")[0].targetId, "l1");
  assert.equal(store.removeLink("pin", "m1", "l1"), true);
  assert.equal(store.removeLink("pin", "m1", "l1"), false);
  store.addLink("pin", "m1", "l2");
});

test("store: deleteObject cascades to links on both ends only for the matching type", () => {
  const store = make();
  store.addLink("in-thread", "m1", "t1");
  store.addLink("in-thread", "m2", "t1");
  store.addLink("pin", "m1", "l1");
  assert.equal(store.deleteObject("Thread", "t1"), true);
  assert.deepEqual(store.listLinks("in-thread"), []);
  assert.equal(store.listLinks("pin").length, 1);
  assert.equal(store.deleteObject("Thread", "t1"), false);
  // A Label sharing an id with a Message must not drop the Message's links.
  store.upsertObject("Label", { id: "m1" });
  store.deleteObject("Label", "m1");
  assert.equal(store.listLinks("pin").length, 1);
});

test("store: neighbours honour direction and linkType and skip missing objects", () => {
  const store = make();
  store.addLink("in-thread", "m1", "t1");
  store.addLink("pin", "m1", "l1");
  const all = store.neighbours("Message", "m1");
  assert.deepEqual(all.map((n) => `${n.linkType}:${n.direction}:${n.type}:${n.id}`).sort(), ["in-thread:out:Thread:t1", "pin:out:Label:l1"]);
  assert.deepEqual(store.neighbours("Thread", "t1", { direction: "in" }).map((n) => n.id), ["m1"]);
  assert.deepEqual(store.neighbours("Thread", "t1", { direction: "out" }), []);
  assert.deepEqual(store.neighbours("Message", "m1", { linkType: "pin" }).map((n) => n.id), ["l1"]);
  store.neighbours("Message", "m1")[0].object.id = "x";
  assert.equal(store.getObject("Thread", "t1")?.id, "t1");
  assert.deepEqual(store.objectTypes().sort(), ["Label", "Message", "Thread"]);
});
