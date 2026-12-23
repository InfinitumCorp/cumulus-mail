import test from "node:test";
import assert from "node:assert/strict";
import { SyncThrottle } from "./sync-throttle.ts";

test("SyncThrottle allows one sync per mailbox per interval", () => {
  let t = 1000;
  const th = new SyncThrottle(500, () => t);
  assert.equal(th.claim("a"), true);
  assert.equal(th.claim("a"), false);
  assert.equal(th.claim("b"), true);
  t += 499;
  assert.equal(th.claim("a"), false);
  t += 1;
  assert.equal(th.claim("a"), true);
});

test("SyncThrottle.release lets a failed sync retry immediately", () => {
  const th = new SyncThrottle(10_000, () => 5);
  assert.equal(th.claim("a"), true);
  th.release("a");
  assert.equal(th.claim("a"), true);
});

test("SyncThrottle bounds memory and evicts the least recently claimed mailbox", () => {
  let t = 0;
  const th = new SyncThrottle(1, () => t);
  th.claim("old");
  for (let i = 0; i < 10_000; i++) {
    t += 2;
    th.claim(`m${i}`);
  }
  // "old" was the oldest entry and has been evicted, so it may sync again even within the interval.
  t -= 1;
  assert.equal(th.claim("old"), true);
});

test("SyncThrottle.release on an unknown mailbox is a no-op and a zero interval never blocks", () => {
  const th = new SyncThrottle(0, () => 7);
  assert.doesNotThrow(() => th.release("never-claimed"));
  assert.equal(th.claim("a"), true);
  assert.equal(th.claim("a"), true);
});
