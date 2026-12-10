import assert from "node:assert/strict";
import { test } from "node:test";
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
