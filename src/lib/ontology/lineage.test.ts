import assert from "node:assert/strict";
import { test } from "node:test";
import { LineageGraph } from "./lineage.ts";

const n = (type: string, id: string, field?: string) => (field === undefined ? { type, id } : { type, id, field });
const fixedNow = () => new Date("2026-01-01T00:00:00.000Z");

test("lineage: addEdge validates input and rejects duplicates and self loops", () => {
  const g = new LineageGraph({ now: fixedNow });
  const e = g.addEdge({ id: "e1", source: n("table", "msgs"), target: n("Message", "m"), edgeType: "source-of" });
  assert.equal(e.timestamp, "2026-01-01T00:00:00.000Z");
  assert.throws(() => g.addEdge({ id: "e1", source: n("a", "1"), target: n("b", "2"), edgeType: "source-of" }), /already exists/);
  assert.throws(() => g.addEdge({ id: "e2", source: n("a", "1"), target: n("a", "1"), edgeType: "source-of" }), /itself/);
  assert.throws(() => g.addEdge({ id: "e3", source: n("a", "1"), target: n("b", "2"), edgeType: "bogus" as never }), /Unknown lineage edge type/);
  assert.throws(() => g.addEdge({ id: "", source: n("a", "1"), target: n("b", "2"), edgeType: "source-of" }), /needs an id/);
  assert.throws(() => g.addEdge({ id: "e4", source: n("", "1"), target: n("b", "2"), edgeType: "source-of" }), /source needs/);
  assert.throws(() => g.addEdge({ id: "e5", source: n("a", "1", ""), target: n("b", "2"), edgeType: "source-of" }), /field/);
  assert.throws(
    () => g.addEdge({ id: "e6", source: n("a", "1"), target: n("b", "2"), edgeType: "source-of", timestamp: "nope" }),
    /timestamp/,
  );
  assert.equal(g.listEdges().length, 1);
});

test("lineage: returned edges are copies and cannot mutate the graph", () => {
  const g = new LineageGraph({ now: fixedNow });
  const e = g.addEdge({ id: "e1", source: n("a", "1"), target: n("b", "2"), edgeType: "derived-from", metadata: { k: { v: 1 } } });
  e.source.id = "x";
  (e.metadata as { k: { v: number } }).k.v = 9;
  g.listEdges()[0].target.id = "y";
  const [stored] = g.listEdges();
  assert.equal(stored.source.id, "1");
  assert.equal(stored.target.id, "2");
  assert.deepEqual(stored.metadata, { k: { v: 1 } });
});

test("lineage: upstream/downstream filter by node and optional field", () => {
  const g = new LineageGraph({ now: fixedNow });
  g.addEdge({ id: "e1", source: n("t", "1", "a"), target: n("o", "x", "p"), edgeType: "transformation" });
  g.addEdge({ id: "e2", source: n("t", "1", "b"), target: n("o", "x", "q"), edgeType: "transformation" });
  assert.deepEqual(g.getDownstream("t", "1").map((e) => e.id), ["e1", "e2"]);
  assert.deepEqual(g.getDownstream("t", "1", "a").map((e) => e.id), ["e1"]);
  assert.deepEqual(g.getUpstream("o", "x", "q").map((e) => e.id), ["e2"]);
  assert.deepEqual(g.getUpstream("o", "nope"), []);
});

test("lineage: impactAnalysis is transitive, cycle-safe, depth-limited and field-aware", () => {
  const g = new LineageGraph({ now: fixedNow });
  g.addEdge({ id: "e1", source: n("t", "1"), target: n("o", "x"), edgeType: "source-of" });
  g.addEdge({ id: "e2", source: n("o", "x"), target: n("r", "route"), edgeType: "consumed-by" });
  g.addEdge({ id: "e3", source: n("r", "route"), target: n("t", "1"), edgeType: "derived-from" }); // cycle
  g.addEdge({ id: "e4", source: n("t", "1", "a"), target: n("m", "metric"), edgeType: "transformation" });
  g.addEdge({ id: "e5", source: n("t", "1", "b"), target: n("m", "other"), edgeType: "transformation" });

  const all = g.impactAnalysis(n("t", "1"));
  assert.deepEqual(all.map((i) => [i.node.type + ":" + i.node.id, i.depth, i.via.join(">")]).sort(), [
    ["m:metric", 1, "e4"],
    ["m:other", 1, "e5"],
    ["o:x", 1, "e1"],
    ["r:route", 2, "e1>e2"],
  ]);

  // Field-level start: object-level edges carry it, other fields' edges do not.
  const g2 = new LineageGraph({ now: fixedNow });
  g2.addEdge({ id: "f1", source: n("t", "1"), target: n("o", "x"), edgeType: "source-of" });
  g2.addEdge({ id: "f2", source: n("t", "1", "a"), target: n("m", "metric"), edgeType: "transformation" });
  g2.addEdge({ id: "f3", source: n("t", "1", "b"), target: n("m", "other"), edgeType: "transformation" });
  assert.deepEqual(g2.impactAnalysis(n("t", "1", "a")).map((i) => i.node.id).sort(), ["metric", "x"]);

  assert.deepEqual(g.impactAnalysis(n("t", "1"), { maxDepth: 1 }).map((i) => i.depth), [1, 1, 1]);
  assert.deepEqual(g.impactAnalysis(n("t", "1"), { maxDepth: 0 }), []);
  assert.throws(() => g.impactAnalysis(n("t", "1"), { maxDepth: -1 }), /maxDepth/);
  assert.throws(() => g.impactAnalysis(n("t", "1"), { maxDepth: Number.NaN }), /maxDepth/);
});

test("lineage: non-cloneable metadata is rejected with a clear error and leaves the graph unchanged", () => {
  const g = new LineageGraph({ now: fixedNow });
  const bad = { id: "m1", source: n("a", "1"), target: n("b", "2"), edgeType: "source-of" as const, metadata: { f: () => 1 } };
  assert.throws(() => g.addEdge(bad), /metadata must be structured-cloneable/);
  assert.equal(g.listEdges().length, 0);
  // the id was not consumed, so a corrected edge can reuse it
  g.addEdge({ ...bad, metadata: { ok: true } });
  assert.equal(g.listEdges().length, 1);
});

test("lineage: impactAnalysis rejects non-numeric maxDepth and returns detached nodes", () => {
  const g = new LineageGraph({ now: fixedNow });
  g.addEdge({ id: "e1", source: n("t", "1"), target: n("o", "x"), edgeType: "source-of" });
  assert.throws(() => g.impactAnalysis(n("t", "1"), { maxDepth: "3" as never }), /maxDepth/);
  assert.throws(() => g.impactAnalysis(n("t", "1"), { maxDepth: 1.5 }), /maxDepth/);
  assert.throws(() => g.impactAnalysis(n("t", "1"), { maxDepth: NaN }), /maxDepth/);
  assert.throws(() => g.impactAnalysis(n("", "1")), /query needs/);
  assert.equal(g.impactAnalysis(n("t", "1"), { maxDepth: Infinity }).length, 1);
  g.impactAnalysis(n("t", "1"))[0].node.id = "mutated";
  assert.equal(g.listEdges()[0].target.id, "x");
  assert.equal(g.impactAnalysis(n("t", "1"))[0].node.id, "x");
});

test("lineage: impactAnalysis reports the shortest path for diamonds and visits each node once", () => {
  const g = new LineageGraph({ now: fixedNow });
  // long path a -> b -> c -> d declared first, shortcut a -> d declared last
  g.addEdge({ id: "l1", source: n("s", "a"), target: n("s", "b"), edgeType: "transformation" });
  g.addEdge({ id: "l2", source: n("s", "b"), target: n("s", "c"), edgeType: "transformation" });
  g.addEdge({ id: "l3", source: n("s", "c"), target: n("s", "d"), edgeType: "transformation" });
  g.addEdge({ id: "short", source: n("s", "a"), target: n("s", "d"), edgeType: "consumed-by" });
  const res = g.impactAnalysis(n("s", "a"));
  assert.equal(res.length, 3);
  const d = res.find((i) => i.node.id === "d");
  assert.deepEqual(d, { node: { type: "s", id: "d" }, depth: 1, via: ["short"] });
  assert.equal(res.find((i) => i.node.id === "c")?.depth, 2);
});

test("lineage: explicit timestamps are kept, rejected edges do not reserve their id, maxDepth 0 yields nothing", () => {
  const g = new LineageGraph({ now: fixedNow });
  const ts = "2025-06-01T12:00:00.000Z";
  assert.equal(g.addEdge({ id: "e1", source: n("a", "1"), target: n("b", "2"), edgeType: "derived-from", timestamp: ts }).timestamp, ts);
  assert.throws(() => g.addEdge({ id: "e2", source: n("a", "1"), target: n("a", "1"), edgeType: "source-of" }), /itself/);
  const retry = g.addEdge({ id: "e2", source: n("b", "2"), target: n("c", "3"), edgeType: "consumed-by" });
  assert.equal(retry.timestamp, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(g.impactAnalysis(n("a", "1"), { maxDepth: 0 }), []);
  assert.deepEqual(g.impactAnalysis(n("a", "1"), { maxDepth: 1 }).map((x) => x.node.id), ["2"]);
});
