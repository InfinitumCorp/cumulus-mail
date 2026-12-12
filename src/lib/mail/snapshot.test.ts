import assert from "node:assert/strict";
import { test } from "node:test";
import { storableTime } from "./snapshot.ts";

test("storableTime keeps a real date and replaces one a message row cannot hold", () => {
  const fallback = new Date("2026-12-12T00:00:00.000Z");
  assert.equal(storableTime("Tue, 10 Nov 2026 09:30:00 +0000", fallback), "2026-11-10T09:30:00.000Z");
  assert.equal(storableTime("9999-12-31T23:59:59.000Z", fallback), "9999-12-31T23:59:59.000Z");
  for (const bad of ["Mon, 1 Jan 12000 00:00:00 GMT", "+012000-01-01T00:00:00Z", "1969-12-31T00:00:00Z", "soon", "", undefined, 5]) {
    assert.equal(storableTime(bad, fallback), fallback.toISOString(), String(bad));
  }
});
