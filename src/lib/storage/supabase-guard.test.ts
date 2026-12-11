import assert from "node:assert/strict";
import { test } from "node:test";
import { assertIntegrationTarget, supabaseRefs } from "./supabase-guard.ts";

const pooler = (ref: string) => `postgresql://postgres.${ref}:pw@aws-1-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require`;
const storage = (ref: string) => `https://${ref}.storage.supabase.co/storage/v1/s3`;
const ref = "percackrrhhreusasspr";

test("refs are found in pooler URLs and Storage endpoints, and only on Supabase hosts", () => {
  assert.deepEqual(supabaseRefs(pooler(ref)), [ref]);
  assert.deepEqual(supabaseRefs(storage(ref)), [ref]);
  assert.deepEqual(supabaseRefs(`postgresql://postgres:pw@db.${ref}.supabase.co:5432/postgres`), [ref]);
  assert.deepEqual(supabaseRefs("postgres://smoke:pw@127.0.0.1:5432/abcdefghijklmnopqrst"), []);
  assert.deepEqual(supabaseRefs("http://127.0.0.1:8333"), []);
  assert.deepEqual(supabaseRefs(undefined), []);
});

test("a Supabase project is refused unless the run names it; the shared project always", () => {
  assert.throws(() => assertIntegrationTarget("test", [pooler(ref), storage(ref)], {}), /CUMULUS_INTEGRATION_SUPABASE_REF/);
  assert.doesNotThrow(() => assertIntegrationTarget("test", [pooler(ref), storage(ref)], { CUMULUS_INTEGRATION_SUPABASE_REF: ref }));
  assert.throws(
    () => assertIntegrationTarget("test", [pooler(ref), storage("abcdefghijklmnopqrst")], { CUMULUS_INTEGRATION_SUPABASE_REF: ref }),
    /abcdefghijklmnopqrst/,
    "a second project in the same run is refused",
  );
  for (const env of [{}, { CUMULUS_INTEGRATION_SUPABASE_REF: "ivqiskeziohbbtkcvlun" }]) {
    assert.throws(() => assertIntegrationTarget("test", [pooler("ivqiskeziohbbtkcvlun")], env), /shared production/);
  }
  assert.doesNotThrow(() => assertIntegrationTarget("test", ["postgres://u:p@127.0.0.1:5432/db", "http://127.0.0.1:8333", undefined], {}));
});
