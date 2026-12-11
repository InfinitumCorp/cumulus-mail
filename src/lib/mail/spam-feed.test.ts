import assert from "node:assert/strict";
import { test } from "node:test";
import { loadFeeds, MAX_FEED_BYTES, resetFeedCache } from "./spam-feed.ts";

const env = { MAIL_SPAM_FEEDS: "https://small.example/list.txt,https://huge.example/list.txt" };

test("a feed larger than the cap is skipped without buffering it whole; the other feed still loads", async () => {
  resetFeedCache();
  let pulled = 0;
  const fetcher: typeof fetch = async (url) => {
    if (String(url).startsWith("https://small.example/")) return new Response("listed.example\n");
    // An endless stream: reading it whole would never finish.
    const chunk = new TextEncoder().encode("x.example\n".repeat(10_000));
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
  };
  const domains = await loadFeeds(fetcher, env, 1_000);
  assert.deepEqual([...domains], ["listed.example"]);
  assert.ok(pulled <= MAX_FEED_BYTES + 200_000, `read ${pulled} bytes`);
  resetFeedCache();
});

test("a failed or redirected feed adds nothing and is cached as empty for the hour", async () => {
  resetFeedCache();
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
  };
  assert.equal((await loadFeeds(fetcher, env, 1_000)).size, 0);
  assert.equal((await loadFeeds(fetcher, env, 2_000)).size, 0);
  assert.equal(calls, 2);
  resetFeedCache();
});

test("a directory key lookup reads at most 256 KB of the answer", async () => {
  const { lookupDirectoryKey } = await import("./id-directory.ts");
  let pulled = 0;
  const endless: typeof fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = new TextEncoder().encode("-----BEGIN PGP PUBLIC KEY BLOCK-----\n".repeat(1_000));
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
  const env = { CID_KEYS_URL: "https://id.example/keys" };
  assert.equal(await lookupDirectoryKey("ada@example.com", endless, env), null);
  assert.ok(pulled < 400_000, `read ${pulled} bytes`);
});

test("messages arriving during the hourly refresh share one download of the feeds", async () => {
  resetFeedCache();
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response("listed.example\n");
  };
  const lists = await Promise.all(Array.from({ length: 20 }, () => loadFeeds(fetcher, env, 1_000)));
  assert.equal(calls, 2, "one fetch per feed, not one per message");
  for (const list of lists) assert.ok(list.has("listed.example"));
  resetFeedCache();
});

test("when every feed fails at the next refresh, the last loaded list stays in use", async () => {
  resetFeedCache();
  let up = true;
  const fetcher: typeof fetch = async () => (up ? new Response("listed.example\n") : new Response(null, { status: 503 }));
  assert.ok((await loadFeeds(fetcher, env, 1_000)).has("listed.example"));
  up = false;
  const hourLater = 1_000 + 60 * 60 * 1000;
  assert.ok((await loadFeeds(fetcher, env, hourLater)).has("listed.example"));
  resetFeedCache();
});
