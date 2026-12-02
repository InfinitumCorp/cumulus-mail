import test from "node:test";
import assert from "node:assert/strict";
import { isFinalRefusal, P2PRoom } from "./p2p.ts";

function stubFetch(t: { after: (fn: () => void) => void }, answer: (url: string, init?: RequestInit) => Response) {
  const calls: Array<{ url: string; method: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" });
    return answer(String(url), init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

test("only answers a retry cannot change end the room", () => {
  assert.equal(isFinalRefusal(409), true);
  assert.equal(isFinalRefusal(403), true);
  assert.equal(isFinalRefusal(401), true);
  assert.equal(isFinalRefusal(429), false);
  assert.equal(isFinalRefusal(500), false);
  assert.equal(isFinalRefusal(400), false);
});

test("a full meeting stops polling and says why, once", async (t) => {
  const calls = stubFetch(t, (_url, init) =>
    init?.method === "POST" ? new Response(null, { status: 204 }) : new Response("The meeting is full (8 devices).", { status: 409 }),
  );
  const refusals: Array<[number, string]> = [];
  const room = new P2PRoom({ room: "abc-defg-hij", selfId: "0123456789abcdef", onRefused: (status, message) => refusals.push([status, message]) });
  await room.join();
  room.close(); // the view's teardown after the refusal: no second leave
  assert.deepEqual(refusals, [[409, "The meeting is full (8 devices)."]]);
  assert.equal(calls.filter((call) => call.method === "GET").length, 1, "no retry loop");
  assert.equal(calls.filter((call) => call.method === "POST").length, 1, "one leave");
});

test("a transient failure keeps the room and does not report a refusal", async (t) => {
  stubFetch(t, () => new Response("busy", { status: 503 }));
  const refusals: number[] = [];
  const room = new P2PRoom({ room: "abc-defg-hij", selfId: "0123456789abcdef", onRefused: (status) => refusals.push(status) });
  await room.join();
  room.close();
  assert.deepEqual(refusals, []);
});
