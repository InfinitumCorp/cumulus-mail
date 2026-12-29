import test from "node:test";
import assert from "node:assert/strict";
import { LineageGraph } from "./lineage.ts";

const fixed = () => new Date("2026-01-01T00:00:00Z");
const edge = (id: string, s: string, t: string) => ({
  id,
  source: { type: "X", id: s },
  target: { type: "X", id: t },
  edgeType: "derived-from" as const,
});

test("lineage: impact analysis is cycle-safe and records shortest path", () => {
  const g = new LineageGraph({ now: fixed });
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  g.addEdge(edge("e3", "c", "a"));
  g.addEdge(edge("e4", "a", "c"));
  const impact = g.impactAnalysis({ type: "X", id: "a" });
  assert.deepEqual(impact.map((i) => i.node.id).sort(), ["b", "c"]);
  const c = impact.find((i) => i.node.id === "c")!;
  assert.equal(c.depth, 1);
  assert.deepEqual(c.via, ["e4"]);
});

test("lineage: edges get the injected timestamp and provenance mirrors impact", () => {
  const g = new LineageGraph({ now: fixed });
  const e = g.addEdge(edge("e1", "a", "b"));
  assert.equal(e.timestamp, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(g.provenance({ type: "X", id: "b" }).map((i) => i.node.id), ["a"]);
  assert.deepEqual(g.impactAnalysis({ type: "X", id: "b" }), []);
});

test("lineage: maxDepth limits impact, duplicates and self-edges are rejected, edge copies are isolated", () => {
  const g = new LineageGraph({ now: fixed });
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  g.addEdge(edge("e3", "c", "d"));
  assert.deepEqual(g.impactAnalysis({ type: "X", id: "a" }, { maxDepth: 2 }).map((i) => i.node.id), ["b", "c"]);
  assert.deepEqual(g.provenance({ type: "X", id: "d" }, { maxDepth: 1 }).map((i) => i.node.id), ["c"]);
  assert.throws(() => g.addEdge(edge("e1", "x", "y")), /already exists/);
  assert.throws(() => g.addEdge(edge("e9", "a", "a")), /itself/);
  assert.deepEqual(g.getDownstream("X", "b").map((e) => e.id), ["e2"]);
  assert.deepEqual(g.getUpstream("X", "b").map((e) => e.id), ["e1"]);
  g.listEdges()[0].source.id = "tampered";
  assert.equal(g.listEdges()[0].source.id, "a");
});

test("lineage: getUpstream/getDownstream filter by field and unknown edge types are rejected", () => {
  const g = new LineageGraph({ now: fixed });
  g.addEdge({
    id: "f1",
    source: { type: "X", id: "a", field: "p" },
    target: { type: "X", id: "b", field: "q" },
    edgeType: "transformation",
  });
  g.addEdge({
    id: "f2",
    source: { type: "X", id: "a", field: "r" },
    target: { type: "X", id: "b", field: "s" },
    edgeType: "transformation",
  });
  assert.deepEqual(g.getDownstream("X", "a", "p").map((e) => e.id), ["f1"]);
  assert.deepEqual(g.getDownstream("X", "a").map((e) => e.id), ["f1", "f2"]);
  assert.deepEqual(g.getUpstream("X", "b", "s").map((e) => e.id), ["f2"]);
  assert.deepEqual(g.getUpstream("X", "zzz"), []);
  assert.throws(() => g.addEdge({ ...edge("bad", "a", "b"), edgeType: "nope" as never }), /Unknown lineage edge type/);
});

test("lineage: provenance honours maxDepth, is cycle-safe and unknown nodes have none", () => {
  const g = new LineageGraph({ now: fixed });
  g.addEdge(edge("e1", "a", "b"));
  g.addEdge(edge("e2", "b", "c"));
  g.addEdge(edge("e3", "c", "a"));
  const full = g.provenance({ type: "X", id: "c" }).map((i) => i.node.id).sort();
  assert.deepEqual(full, ["a", "b"]);
  const one = g.provenance({ type: "X", id: "c" }, { maxDepth: 1 });
  assert.deepEqual(one.map((i) => i.node.id), ["b"]);
  assert.deepEqual(one[0].via, ["e2"]);
  assert.deepEqual(g.provenance({ type: "X", id: "zzz" }), []);
});

test("lineage: field-level impact only follows edges carrying that field", () => {
  const g = new LineageGraph({ now: fixed });
  g.addEdge({ id: "f1", source: { type: "X", id: "a", field: "subject" }, target: { type: "X", id: "b" }, edgeType: "derived-from" });
  g.addEdge({ id: "f2", source: { type: "X", id: "a", field: "body" }, target: { type: "X", id: "c" }, edgeType: "derived-from" });
  assert.deepEqual(g.impactAnalysis({ type: "X", id: "a", field: "subject" }).map((i) => i.node.id), ["b"]);
  assert.deepEqual(g.impactAnalysis({ type: "X", id: "a" }).map((i) => i.node.id).sort(), ["b", "c"]);
});

test("lineage: explicit timestamps are kept and malformed nodes or fields are rejected", () => {
  const g = new LineageGraph({ now: fixed });
  const stored = g.addEdge({ ...edge("e1", "a", "b"), timestamp: "2020-05-05T00:00:00.000Z" });
  assert.equal(stored.timestamp, "2020-05-05T00:00:00.000Z");
  assert.throws(() => g.addEdge({ ...edge("e2", "", "b") }), /non-empty type and id/);
  assert.throws(
    () => g.addEdge({ ...edge("e3", "a", "b"), target: { type: "X", id: "b", field: "" } }),
    /field must be a non-empty string/,
  );
  assert.throws(() => g.impactAnalysis({ type: "", id: "a" }), /non-empty type and id/);
  assert.equal(g.listEdges().length, 1);
});
