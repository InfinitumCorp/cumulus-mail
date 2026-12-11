import assert from "node:assert/strict";
import { test } from "node:test";
import type { BridgeLimits } from "./config.ts";
import { readJsonObject } from "./http.ts";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("https://mail.example/api/bridge/sync", { method: "POST", body, headers, duplex: "half" } as RequestInit);

test("readJsonObject: an object comes back; missing, broken, null or array bodies read as {}", async () => {
  assert.deepEqual(await readJsonObject(post('{"folder":"inbox"}')), { folder: "inbox" });
  assert.deepEqual(await readJsonObject(post(null)), {});
  assert.deepEqual(await readJsonObject(post("{nope")), {});
  assert.deepEqual(await readJsonObject(post("null")), {});
  assert.deepEqual(await readJsonObject(post("[1,2]")), {});
});

test("readJsonObject: too large is null, whether declared or streamed without a length", async () => {
  assert.equal(await readJsonObject(post("{}", { "content-length": String(10 * 1024 * 1024) })), null);
  const big = `{"x":"${"a".repeat(2000)}"}`;
  const chunked = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(big);
      for (let i = 0; i < bytes.length; i += 100) controller.enqueue(bytes.subarray(i, i + 100));
      controller.close();
    },
  });
  assert.equal(await readJsonObject(post(chunked), 1024), null);
  assert.deepEqual(Object.keys((await readJsonObject(post(big), 4096)) ?? {}), ["x"]);
});

test("rateCheck: expired per-token windows are dropped once many tokens have been seen", async () => {
  const { rateCheck, rateWindowCount, resetRateLimits } = await import("./sync.ts");
  const limits: BridgeLimits = { tokens: 5, pageSize: 100, perMinute: 2 };
  resetRateLimits();
  for (let i = 0; i <= 10_000; i += 1) rateCheck(`old-${i}`, { limits, now: 0 });
  assert.equal(rateWindowCount(), 10_001);
  // A minute later every one of those windows has expired; the next new token sweeps them.
  rateCheck("fresh", { limits, now: 61_000 });
  assert.equal(rateWindowCount(), 1);
  // The limit itself still holds.
  assert.equal(rateCheck("fresh", { limits, now: 61_001 }).allowed, true);
  assert.equal(rateCheck("fresh", { limits, now: 61_002 }).allowed, false);
  resetRateLimits();
});

test("rateCheck: more than 10,000 live tokens do not cost a full scan per new window", async () => {
  const { rateCheck, resetRateLimits } = await import("./sync.ts");
  const limits: BridgeLimits = { tokens: 5, pageSize: 100, perMinute: 2 };
  resetRateLimits();
  for (let i = 0; i < 12_000; i += 1) rateCheck(`live-${i}`, { limits, now: 0 });
  const started = performance.now();
  for (let i = 0; i < 5_000; i += 1) rateCheck(`new-${i}`, { limits, now: 1_000 });
  assert.ok(performance.now() - started < 1_000);
  resetRateLimits();
});
