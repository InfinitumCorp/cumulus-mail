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
