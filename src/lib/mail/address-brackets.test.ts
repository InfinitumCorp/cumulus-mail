import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePeople } from "./logic.ts";

test("parsePeople reads 'Name <address>' and bare addresses", () => {
  assert.deepEqual(parsePeople('"Ann Lee" <ann@example.test>, bob@example.test; <cy@example.test>'), [
    { name: "Ann Lee", email: "ann@example.test" },
    { name: "bob", email: "bob@example.test" },
    { name: "cy@example.test", email: "cy@example.test" },
  ]);
});

test("parsePeople runs in linear time on a field full of '<'", () => {
  const started = performance.now();
  parsePeople("<".repeat(200_000));
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
});
