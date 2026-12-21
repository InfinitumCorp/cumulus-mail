import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalOntologyRegistry, OntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { LineageGraph } from "./lineage.ts";
import {
  loadOntologyFile,
  OntologyPersistenceError,
  ontologySnapshotChecksum,
  restoreOntology,
  saveOntologyFile,
  snapshotOntology,
} from "./persistence.ts";

const fixedNow = () => new Date("2026-12-20T12:00:00Z");

function fixture() {
  const store = new OntologyStore(globalOntologyRegistry, { now: fixedNow });
  store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test", paused: false });
  store.upsertObject("Thread", { id: "t1", subject: "Hello" });
  store.upsertObject("Message", { id: "m1", threadId: "t1", mailboxId: "mb1", unread: true, receivedAt: "2026-12-20T10:00:00Z" });
  store.upsertObject("Message", { id: "m2", threadId: "t1", mailboxId: "mb1", unread: false });
  store.upsertObject("Contact", { email: "b@example.test", name: "B" });
  store.addLink("Message-in-Thread", "m1", "t1");
  store.addLink("Message-in-Thread", "m2", "t1", { createdAt: "2026-12-19T00:00:00Z" });
  store.addLink("Message-from-Contact", "m1", "b@example.test");
  const lineage = new LineageGraph({ now: fixedNow });
  lineage.addEdge({ id: "e1", source: { type: "table", id: "messages", field: "is_read" }, target: { type: "Message", id: "*", field: "unread" }, edgeType: "transformation" });
  lineage.addEdge({ id: "e2", source: { type: "Message", id: "*", field: "unread" }, target: { type: "metric", id: "unread_count" }, edgeType: "derived-from" });
  return { store, lineage };
}

async function tmp() {
  return mkdtemp(join(tmpdir(), "ontology-persist-"));
}

test("persistence: snapshot -> restore round-trips objects, links (with timestamps) and lineage", () => {
  const { store, lineage } = fixture();
  const snap = snapshotOntology(store, lineage, { now: fixedNow });
  assert.equal(snap.payload.savedAt, "2026-12-20T12:00:00.000Z");
  assert.equal(snap.payload.schemaVersions.Message, globalOntologyRegistry.getObjectType("Message")?.schemaVersion);
  const back = restoreOntology(globalOntologyRegistry, JSON.parse(JSON.stringify(snap)));
  for (const t of ["Mailbox", "Thread", "Message", "Contact"]) {
    assert.deepEqual(back.store.listObjects(t), store.listObjects(t), t);
  }
  assert.deepEqual(back.store.listLinks(), store.listLinks());
  assert.equal(back.store.listLinks("Message-in-Thread")[1].createdAt, "2026-12-19T00:00:00Z");
  assert.deepEqual(back.lineage.listEdges(), lineage.listEdges());
  assert.deepEqual(back.lineage.impactAnalysis({ type: "table", id: "messages", field: "is_read" }).map((e) => e.node.id), ["*", "unread_count"]);
  // restored store still enforces cardinality (Message-in-Thread is many-to-one)
  back.store.upsertObject("Thread", { id: "t2" });
  assert.throws(() => back.store.addLink("Message-in-Thread", "m1", "t2"));
});

test("persistence: checksum is independent of key order but catches edits", () => {
  const { store, lineage } = fixture();
  const snap = snapshotOntology(store, lineage, { now: fixedNow });
  const reordered = JSON.parse(JSON.stringify(snap));
  const m = reordered.payload.objects.Message[0];
  reordered.payload.objects.Message[0] = Object.fromEntries(Object.entries(m).reverse());
  assert.doesNotThrow(() => restoreOntology(globalOntologyRegistry, reordered));
  const edited = JSON.parse(JSON.stringify(snap));
  edited.payload.objects.Message[0].unread = false;
  assert.throws(() => restoreOntology(globalOntologyRegistry, edited), /checksum mismatch/);
});

test("persistence: rejects foreign files, unknown versions and invalid data even with a valid checksum", () => {
  assert.throws(() => restoreOntology(globalOntologyRegistry, { hello: 1 }), OntologyPersistenceError);
  assert.throws(() => restoreOntology(globalOntologyRegistry, null), OntologyPersistenceError);
  const { store } = fixture();
  const v2 = { ...snapshotOntology(store), version: 2 };
  assert.throws(() => restoreOntology(globalOntologyRegistry, v2), /Unsupported snapshot version/);

  // A file whose checksum was recomputed for invalid data is still re-validated by the store.
  const bad = new OntologyStore(globalOntologyRegistry);
  bad.upsertObject("Thread", { id: "t1" });
  const resigned = snapshotOntology(bad);
  resigned.payload.objects.Message = [{ id: "m9", threadId: "t1" }]; // missing mailboxId/unread
  resigned.payload.schemaVersions.Message = globalOntologyRegistry.getObjectType("Message")!.schemaVersion;
  resigned.checksum = ontologySnapshotChecksum(resigned.payload);
  assert.throws(() => restoreOntology(globalOntologyRegistry, resigned), /Snapshot rejected: Invalid Message/);
});

test("persistence: snapshot schema newer than the registry is refused", () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({ name: "Note", primaryKey: "id", schemaVersion: 1, properties: { id: { name: "id", type: "string", description: "id", required: true } } });
  const s = new OntologyStore(reg);
  s.upsertObject("Note", { id: "n1" });
  const snap = snapshotOntology(s);
  const older = new OntologyRegistry();
  // Same type but the code only knows v1 while the file says v2: bump the source registry and resnapshot.
  reg.registerObjectType({ name: "Note", primaryKey: "id", schemaVersion: 1, properties: { id: { name: "id", type: "string", description: "id", required: true } } });
  const newer = snapshotOntology(s);
  assert.equal(newer.payload.schemaVersions.Note, 2);
  older.registerObjectType({ name: "Note", primaryKey: "id", schemaVersion: 1, properties: { id: { name: "id", type: "string", description: "id", required: true } } });
  assert.doesNotThrow(() => restoreOntology(older, snap));
  assert.throws(() => restoreOntology(older, newer), /newer than the registered v1/);
  assert.throws(() => restoreOntology(new OntologyRegistry(), snap), /not registered/);
});

test("persistence: file save/load round-trip is atomic and missing files load empty", async () => {
  const dir = await tmp();
  try {
    const path = join(dir, "nested", "ontology.json");
    const empty = await loadOntologyFile(path, globalOntologyRegistry);
    assert.equal(empty.savedAt, null);
    assert.deepEqual(empty.store.listLinks(), []);
    await assert.rejects(loadOntologyFile(path, globalOntologyRegistry, { required: true }), { code: "ENOENT" });

    const { store, lineage } = fixture();
    await saveOntologyFile(path, store, lineage, { now: fixedNow });
    assert.deepEqual(await readdir(join(dir, "nested")), ["ontology.json"]); // no temp files left
    const loaded = await loadOntologyFile(path, globalOntologyRegistry);
    assert.equal(loaded.savedAt, "2026-12-20T12:00:00.000Z");
    assert.deepEqual(loaded.store.listObjects("Message"), store.listObjects("Message"));
    assert.deepEqual(loaded.store.listLinks(), store.listLinks());
    assert.equal(loaded.lineage.listEdges().length, 2);

    // Overwrite replaces the whole file.
    store.deleteObject("Message", "m2");
    await saveOntologyFile(path, store, lineage, { now: fixedNow });
    const again = await loadOntologyFile(path, globalOntologyRegistry);
    assert.deepEqual(again.store.listObjects("Message").map((m) => m.id), ["m1"]);
    assert.equal(again.store.listLinks("Message-in-Thread").length, 1);

    const text = await readFile(path, "utf8");
    await writeFile(path, text.slice(0, 40));
    await assert.rejects(loadOntologyFile(path, globalOntologyRegistry), /not valid JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("saveOntologyFile: concurrent saves in the same millisecond use distinct temp files and leave a valid snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "onto-concurrent-"));
  const realNow = Date.now;
  Date.now = () => 1_700_000_000_000; // freeze the clock so a pid+timestamp temp name would collide
  try {
    const { store, lineage } = fixture();
    const path = join(dir, "snap.json");
    await Promise.all(Array.from({ length: 8 }, () => saveOntologyFile(path, store, lineage, { now: fixedNow })));
    assert.deepEqual(await readdir(dir), ["snap.json"]);
    const loaded = await loadOntologyFile(path, globalOntologyRegistry, { required: true });
    assert.equal(loaded.store.listObjects("Message").length, 2);
  } finally {
    Date.now = realNow;
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistence: an object type named __proto__ survives snapshot and restore", () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({ name: "__proto__", primaryKey: "id", properties: { id: { type: "string" } } } as never);
  const store = new OntologyStore(reg, { now: fixedNow });
  store.upsertObject("__proto__", { id: "x1" });
  const snap = snapshotOntology(store, undefined, { now: fixedNow });
  assert.ok(Object.hasOwn(snap.payload.objects, "__proto__"));
  assert.ok(Object.hasOwn(snap.payload.schemaVersions, "__proto__"));
  const back = restoreOntology(reg, JSON.parse(JSON.stringify(snap)));
  assert.deepEqual(back.store.listObjects("__proto__"), [{ id: "x1" }]);
});

test("persistence: objects without a declared schema version, or array-shaped schemaVersions, are refused", () => {
  const { store } = fixture();
  const missing = snapshotOntology(store);
  delete missing.payload.schemaVersions.Message;
  missing.checksum = ontologySnapshotChecksum(missing.payload);
  assert.throws(() => restoreOntology(globalOntologyRegistry, missing), /no schema version/);

  const arr = snapshotOntology(store);
  (arr.payload as unknown as { schemaVersions: unknown }).schemaVersions = [];
  arr.checksum = ontologySnapshotChecksum(arr.payload);
  assert.throws(() => restoreOntology(globalOntologyRegistry, arr), /malformed/);
});

test("persistence: null or non-object entries in a re-signed snapshot raise OntologyPersistenceError, not TypeError", () => {
  const { store, lineage } = fixture();
  const mutate = (fn: (p: ReturnType<typeof snapshotOntology>["payload"]) => void) => {
    const snap = snapshotOntology(store, lineage);
    fn(snap.payload);
    snap.checksum = ontologySnapshotChecksum(snap.payload);
    return snap;
  };
  assert.throws(() => restoreOntology(globalOntologyRegistry, mutate((p) => { (p.links as unknown[]).push(null); })), OntologyPersistenceError);
  assert.throws(() => restoreOntology(globalOntologyRegistry, mutate((p) => { (p.lineage as unknown[]).push(7); })), OntologyPersistenceError);
  assert.throws(() => restoreOntology(globalOntologyRegistry, mutate((p) => { (p.objects.Thread as unknown[]).push(null); })), OntologyPersistenceError);
});
