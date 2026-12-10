import assert from "node:assert/strict";
import { test } from "node:test";
import { JWKS_CACHE_MS, cachedCumulusJwks, clearJwksCache } from "./cumulus-issuer.ts";

const ISSUER = "https://id.example/realms/cache-test";
const ENV = { CUMULUS_OIDC_JWKS_URL: "https://id.example/certs" };

function countingFetch(answer: () => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetch = (async (input: string) => {
    calls.push(String(input));
    return answer();
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

const keysResponse = (kid: string) =>
  new Response(JSON.stringify({ keys: [{ kty: "EC", kid }] }), { headers: { "content-type": "application/json" } });

test("signing keys are reused within the cache window and fetched again after it", async () => {
  clearJwksCache();
  let kid = "k1";
  const { calls, fetch } = countingFetch(() => keysResponse(kid));
  const first = await cachedCumulusJwks(ISSUER, { fetch, env: ENV, now: 1_000 });
  const second = await cachedCumulusJwks(`${ISSUER}/`, { fetch, env: ENV, now: 1_000 + JWKS_CACHE_MS - 1 });
  assert.equal(calls.length, 1);
  assert.deepEqual(second, first);
  kid = "k2";
  const later = await cachedCumulusJwks(ISSUER, { fetch, env: ENV, now: 1_000 + JWKS_CACHE_MS });
  assert.equal(calls.length, 2);
  assert.equal((later.keys[0] as { kid: string }).kid, "k2");
});

test("fresh skips the cache, concurrent misses share one fetch, and a failure is not cached", async () => {
  clearJwksCache();
  const { calls, fetch } = countingFetch(() => keysResponse("k1"));
  await Promise.all([1, 2, 3].map(() => cachedCumulusJwks(ISSUER, { fetch, env: ENV, now: 5 })));
  assert.equal(calls.length, 1);
  await cachedCumulusJwks(ISSUER, { fetch, env: ENV, now: 6, fresh: true });
  assert.equal(calls.length, 2);

  clearJwksCache();
  let fail = true;
  const flaky = countingFetch(() => (fail ? new Response("down", { status: 503 }) : keysResponse("k3")));
  await assert.rejects(() => cachedCumulusJwks(ISSUER, { fetch: flaky.fetch, env: ENV, now: 10 }), /HTTP 503/);
  fail = false;
  const recovered = await cachedCumulusJwks(ISSUER, { fetch: flaky.fetch, env: ENV, now: 11 });
  assert.equal((recovered.keys[0] as { kid: string }).kid, "k3");
  assert.equal(flaky.calls.length, 2);
  clearJwksCache();
});
