import test from "node:test";
import assert from "node:assert/strict";
import { globalOntologyRegistry, OntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { MetricEngine, MetricError, matchesWhere, registerMailMetrics, toEpochMs } from "./metrics.ts";

function fixture() {
  const store = new OntologyStore(globalOntologyRegistry, { now: () => new Date("2026-12-20T00:00:00Z") });
  const msg = (id: string, extra: Record<string, unknown>) =>
    store.upsertObject("Message", { id, threadId: "t1", mailboxId: "mb1", unread: false, direction: "inbound", ...extra });
  msg("in1", { unread: true, receivedAt: "2026-12-20T10:00:00Z" });
  msg("in2", { unread: true, receivedAt: "2026-12-20T11:00:00Z" });
  msg("in3", { mailboxId: "mb2", unread: true, receivedAt: "2026-12-20T12:00:00Z" });
  msg("in4", { mailboxId: "mb2", unread: false, receivedAt: "2026-12-20T12:00:00Z" });
  // replies: 60 s and 180 s after the originals; one bounced, one delivered
  msg("out1", { direction: "outbound", inReplyTo: "in1", sentAt: "2026-12-20T10:01:00Z", deliveryStatus: "delivered" });
  msg("out2", { mailboxId: "mb2", direction: "outbound", inReplyTo: "in3", sentAt: "2026-12-20T12:03:00Z", deliveryStatus: "bounced" });
  msg("out3", { direction: "outbound", deliveryStatus: "delivered" });
  msg("out4", { direction: "outbound", deliveryStatus: "queued" }); // not terminal: excluded from rates
  msg("out5", { direction: "outbound", inReplyTo: "missing", sentAt: "2026-12-20T10:00:00Z", deliveryStatus: "delivered" });
  const engine = registerMailMetrics(new MetricEngine(globalOntologyRegistry));
  return { store, engine };
}

test("metrics: unread_count overall and grouped by mailbox", () => {
  const { store, engine } = fixture();
  const r = engine.compute(store, "Mailbox", "unread_count", { groupBy: "mailboxId" });
  assert.equal(r.value, 3);
  assert.equal(r.baseType, "Message");
  assert.deepEqual(r.groups?.map((g) => [g.key, g.value]), [["mb1", 2], ["mb2", 1]]);
  assert.match(r.canonicalComputation, /unread = true/);
  const one = engine.compute(store, "Mailbox", "unread_count", { where: { mailboxId: "mb2" } });
  assert.equal(one.value, 1);
  assert.equal(one.groups, undefined);
});

test("metrics: response_time averages reply gaps and skips unmatched replies", () => {
  const { store, engine } = fixture();
  const r = engine.compute(store, "Message", "response_time");
  assert.equal(r.value, 120); // (60 + 180) / 2
  assert.equal(r.unit, "seconds");
  const by = engine.compute(store, "Message", "response_time", { groupBy: "mailboxId" });
  assert.deepEqual(by.groups?.map((g) => [g.key, g.value]), [["mb1", 60], ["mb2", 180]]);
});

test("metrics: delivery and bounce rate count only terminal outbound messages", () => {
  const { store, engine } = fixture();
  assert.equal(engine.compute(store, "Message", "delivery_rate").value, 75);
  assert.equal(engine.compute(store, "Message", "bounce_rate").value, 25);
  const mb2 = engine.compute(store, "Message", "bounce_rate", { where: { mailboxId: "mb2" } });
  assert.equal(mb2.value, 100);
  // no terminal outbound rows -> null, not 0 or NaN
  assert.equal(engine.compute(store, "Message", "bounce_rate", { where: { direction: "inbound" } }).value, null);
});

test("metrics: where accepts lists and groups put missing keys last", () => {
  const { store, engine } = fixture();
  const r = engine.compute(store, "Mailbox", "unread_count", { where: { id: ["in1", "in3", "out1"] }, groupBy: "inReplyTo" });
  assert.equal(r.count, 3);
  assert.equal(r.value, 2);
  assert.deepEqual(r.groups?.map((g) => g.key), ["in1", null]);
});

test("metrics: governance — undeclared metrics, duplicates and unknown properties are refused", () => {
  const { store, engine } = fixture();
  assert.throws(() => engine.compute(store, "Message", "open_rate"), MetricError);
  assert.throws(() => engine.compute(store, "Nope", "unread_count"), MetricError);
  assert.throws(() => engine.register("Mailbox", "unread_count", { baseType: "Message", compute: () => 0 }), /already has a canonical computation/);
  assert.throws(() => engine.compute(store, "Message", "bounce_rate", { groupBy: "colour" }), /not a property of Message/);
  assert.throws(() => engine.compute(store, "Message", "bounce_rate", { where: { colour: "x" } }), /not a property/);
  const bare = new MetricEngine(globalOntologyRegistry);
  assert.throws(() => bare.compute(store, "Mailbox", "unread_count"), /no canonical computation bound/);
  assert.throws(() => bare.register("Mailbox", "made_up", { baseType: "Message", compute: () => 0 }), /not defined/);
  assert.throws(() => bare.register("Mailbox", "unread_count", { baseType: "Ghost", compute: () => 0 }), /not registered/);
  assert.equal(engine.list().length, 4);
  assert.ok(engine.has("Message", "delivery_rate"));
});

test("metrics: engine works on a private registry and empty store", () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: "Item",
    primaryKey: "id",
    schemaVersion: 1,
    properties: { id: { name: "id", type: "string", description: "id", required: true } },
    metrics: { total: { name: "total", description: "count", canonicalComputation: "count(Item)" } },
  });
  const engine = new MetricEngine(reg);
  engine.register("Item", "total", { baseType: "Item", compute: (rows) => rows.length });
  const store = new OntologyStore(reg);
  assert.deepEqual(engine.compute(store, "Item", "total", { groupBy: "id" }).groups, []);
  store.upsertObject("Item", { id: "a" });
  assert.equal(engine.compute(store, "Item", "total").value, 1);
});

test("metrics: toEpochMs parses ISO, numbers and Dates", () => {
  assert.equal(toEpochMs("2026-12-20T00:00:00Z"), Date.UTC(2026, 11, 20));
  assert.equal(toEpochMs(5), 5);
  assert.equal(toEpochMs(new Date(7)), 7);
  assert.equal(toEpochMs("not a date"), null);
  assert.equal(toEpochMs(""), null);
  assert.equal(toEpochMs(undefined), null);
});

test("metrics: rowFilter scopes overall and grouped values (policy row scope)", () => {
  const { store, engine } = fixture();
  const r = engine.compute(store, "Mailbox", "unread_count", {
    rowFilter: (row) => row.mailboxId === "mb2",
    groupBy: "mailboxId",
  });
  assert.equal(r.value, 1);
  assert.equal(r.count, 3);
  assert.deepEqual(r.groups?.map((g) => g.key), ["mb2"]);
  assert.equal(r.groups?.[0].value, 1);
});

test("metrics: matchesWhere handles empty where, arrays and null; unknown object type is refused", () => {
  const { store, engine } = fixture();
  const rec = { id: "x", unread: true, tag: null } as never;
  assert.equal(matchesWhere(rec, undefined), true);
  assert.equal(matchesWhere(rec, {}), true);
  assert.equal(matchesWhere(rec, { unread: [true, false] }), true);
  assert.equal(matchesWhere(rec, { unread: false }), false);
  assert.equal(matchesWhere(rec, { tag: null }), true);
  assert.throws(() => engine.compute(store, "NoSuchType", "unread_count"), MetricError);
});

test("toEpochMs: handles Date, number, ISO string and rejects invalid input", () => {
  assert.equal(toEpochMs(new Date("2026-12-20T00:00:00Z")), Date.parse("2026-12-20T00:00:00Z"));
  assert.equal(toEpochMs(new Date("nope")), null);
  assert.equal(toEpochMs(1234), 1234);
  assert.equal(toEpochMs(Number.NaN), null);
  assert.equal(toEpochMs(Number.POSITIVE_INFINITY), null);
  assert.equal(toEpochMs("2026-12-20T00:00:00Z"), Date.parse("2026-12-20T00:00:00Z"));
  assert.equal(toEpochMs("   "), null);
  assert.equal(toEpochMs("garbage"), null);
  assert.equal(toEpochMs(undefined), null);
  assert.equal(toEpochMs({}), null);
});

test("metrics: where filter narrows unread_count to one mailbox", () => {
  const { store, engine } = fixture();
  const r = engine.compute(store, "Mailbox", "unread_count", { where: { mailboxId: "mb1" } });
  assert.equal(r.value, 2);
});

test("metrics: bounce_rate grouped by mailbox reports per-mailbox rates", () => {
  const { store, engine } = fixture();
  const r = engine.compute(store, "Message", "bounce_rate", { groupBy: "mailboxId" });
  assert.deepEqual(r.groups?.map((g) => [g.key, g.value]), [["mb1", 0], ["mb2", 100]]);
});

test("metrics: unread_count on an empty store is zero", () => {
  const store = new OntologyStore(globalOntologyRegistry, { now: () => new Date("2026-12-20T00:00:00Z") });
  const engine = registerMailMetrics(new MetricEngine(globalOntologyRegistry));
  const r = engine.compute(store, "Mailbox", "unread_count");
  assert.equal(r.value, 0);
});

test("metrics: response_time skips replies dated before the original and yields null when none qualify", () => {
  const store = new OntologyStore(globalOntologyRegistry, { now: () => new Date("2026-12-20T00:00:00Z") });
  const base = { threadId: "t1", mailboxId: "mb1", unread: false };
  store.upsertObject("Message", { id: "a", ...base, direction: "inbound", receivedAt: "2026-12-20T10:00:00Z" });
  // reply timestamp earlier than the message it answers (clock skew): must not produce a negative gap
  store.upsertObject("Message", { id: "r", ...base, direction: "outbound", inReplyTo: "a", sentAt: "2026-12-20T09:00:00Z" });
  const engine = registerMailMetrics(new MetricEngine(globalOntologyRegistry));
  assert.equal(engine.compute(store, "Message", "response_time").value, null);
});

test("metrics: delivery_rate and bounce_rate are null when no outbound message reached a terminal status", () => {
  const store = new OntologyStore(globalOntologyRegistry, { now: () => new Date("2026-12-20T00:00:00Z") });
  const base = { threadId: "t1", mailboxId: "mb1", unread: false };
  store.upsertObject("Message", { id: "q", ...base, direction: "outbound", deliveryStatus: "queued" });
  store.upsertObject("Message", { id: "i", ...base, direction: "inbound" });
  const engine = registerMailMetrics(new MetricEngine(globalOntologyRegistry));
  assert.equal(engine.compute(store, "Message", "delivery_rate").value, null);
  assert.equal(engine.compute(store, "Message", "bounce_rate").value, null);
});
