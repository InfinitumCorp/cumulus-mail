import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { buildCommit, cachedHealth, healthReport, resetHealthCache, timed } from "./health.ts";
import { regionFor } from "./region.ts";

beforeEach(() => resetHealthCache());

const ok = {
  db: async () => true,
  dbSource: () => "postgres" as const,
  storage: async () => true,
  storageKind: () => "s3" as const,
  now: () => new Date("2026-11-12T23:00:00Z"),
};

test("the region comes from MAIL_REGION, else a ru. host means Russia", () => {
  assert.equal(regionFor("mail.cumuluscloud.app", {}), "us");
  assert.equal(regionFor("ru.mail.cumuluscloud.app", {}), "ru");
  assert.equal(regionFor("RU.mail.cumuluscloud.app:443", {}), "ru");
  assert.equal(regionFor(null, {}), "us");
  assert.equal(regionFor("mail.cumuluscloud.app", { MAIL_REGION: "ru" }), "ru");
  assert.equal(regionFor("ru.mail.cumuluscloud.app", { MAIL_REGION: " US " }), "us");
  assert.equal(regionFor("ru.mail.cumuluscloud.app", { MAIL_REGION: "eu" }), "ru");
});

test("the commit is a short hash or 'unknown', never arbitrary text", () => {
  assert.equal(buildCommit({ APP_COMMIT: "6806a79a8e17" }), "6806a79a8e17");
  assert.equal(buildCommit({ APP_COMMIT: "postgres://user:pass@host/db" }), "unknown");
  assert.equal(buildCommit({}), "unknown");
});

test("a healthy copy reports ok with region, commit, db source and storage kind", async () => {
  const report = await healthReport("ru.mail.cumuluscloud.app", ok);
  assert.equal(report.status, "ok");
  assert.equal(report.service, "cumulus-mail");
  assert.equal(report.region, "ru");
  assert.equal(report.db.ok, true);
  assert.equal(report.db.source, "postgres");
  assert.equal(report.storage.kind, "s3");
  assert.equal(report.time, "2026-11-12T23:00:00.000Z");
});

test("a failing or hanging dependency degrades the report without leaking the error", async () => {
  const secret = "postgres://admin:hunter2@db.internal:5432/mail";
  const report = await healthReport("mail.cumuluscloud.app", {
    ...ok,
    db: async () => {
      throw new Error(`connect ECONNREFUSED ${secret}`);
    },
    storage: () => new Promise<boolean>(() => {}),
  });
  assert.equal(report.status, "degraded");
  assert.deepEqual({ ok: report.db.ok, error: report.db.error }, { ok: false, error: "unreachable" });
  assert.equal(JSON.stringify(report).includes("hunter2"), false);
  assert.equal(JSON.stringify(report).includes("db.internal"), false);
  // The storage check gave up at its timeout rather than hanging the request.
  const slow = await timed(() => new Promise<boolean>(() => {}), 50);
  assert.deepEqual({ ok: slow.ok, error: slow.error }, { ok: false, error: "timeout" });
});

test("results are reused for 30 seconds, so the endpoint cannot load the database", async () => {
  let calls = 0;
  const counting = { ...ok, db: async () => (calls += 1) > 0 };
  await cachedHealth("mail.cumuluscloud.app", counting, 1_000);
  await cachedHealth("mail.cumuluscloud.app", counting, 20_000);
  assert.equal(calls, 1);
  await cachedHealth("mail.cumuluscloud.app", counting, 40_000);
  assert.equal(calls, 2);
});

test("schema: no pending migrations is ok and reports pending 0", async () => {
  const report = await healthReport("mail.cumuluscloud.app", { ...ok, pendingMigrations: async () => 0 });
  assert.equal(report.status, "ok");
  assert.deepEqual({ ok: report.schema?.ok, pending: report.schema?.pending, error: report.schema?.error }, { ok: true, pending: 0, error: undefined });
});

test("schema: pending migrations degrade the copy with a count and no error class", async () => {
  const report = await healthReport("mail.cumuluscloud.app", { ...ok, pendingMigrations: async () => 1 });
  assert.equal(report.status, "degraded");
  assert.equal(report.schema?.ok, false);
  assert.equal(report.schema?.pending, 1);
  assert.equal(report.schema?.error, undefined);
});

test("schema: a failing check is unreachable, without a count", async () => {
  const report = await healthReport("mail.cumuluscloud.app", {
    ...ok,
    pendingMigrations: async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.1:5432");
    },
  });
  assert.equal(report.status, "degraded");
  assert.equal(report.schema?.error, "unreachable");
  assert.equal(report.schema?.pending, undefined);
  assert.doesNotMatch(JSON.stringify(report), /ECONNREFUSED|10\.0\.0\.1/);
});

test("schema: omitted when the copy has no schema check", async () => {
  const report = await healthReport("mail.cumuluscloud.app", ok);
  assert.equal("schema" in report, false);
});

test("?deep=1 adds a per-check latency breakdown; a plain call does not", async () => {
  const plain = await healthReport("mail.cumuluscloud.app", ok);
  assert.equal(plain.timings, undefined);
  const deep = await healthReport("mail.cumuluscloud.app", ok, { deep: true });
  assert.equal(typeof deep.timings?.db, "number");
  assert.equal(typeof deep.timings?.storage, "number");
  assert.ok((deep.timings?.total ?? -1) >= 0);
  // Still no host, query or message anywhere in the report.
  assert.doesNotMatch(JSON.stringify(deep), /postgres:\/\/|@|password/);
});

test("the deep report is measured, not served from the plain cache", async () => {
  let calls = 0;
  const counting = { ...ok, db: async () => { calls += 1; return true; } };
  await cachedHealth("h", counting, 1000);
  await cachedHealth("h", counting, 1001);
  assert.equal(calls, 1, "a plain call is cached");
  await cachedHealth("h", counting, 1002, { deep: true });
  assert.equal(calls, 2, "a deep call measures again");
  const again = await cachedHealth("h", counting, 1003, { deep: true });
  assert.equal(calls, 2, "a second deep call within the window is cached");
  assert.ok(again.timings);
  const plain = await cachedHealth("h", counting, 1004);
  assert.equal(plain.timings, undefined, "a plain call never gets the deep report");
});

test("?deep=1 times the schema check too, when there is one", async () => {
  const deep = await healthReport("mail.cumuluscloud.app", { ...ok, pendingMigrations: async () => 0 }, { deep: true });
  assert.equal(typeof deep.timings?.schema, "number");
  const withoutSchema = await healthReport("mail.cumuluscloud.app", ok, { deep: true });
  assert.equal(withoutSchema.timings?.schema, undefined);
});

test("a caller varying the Host header (or ?deep) on every request gets cached checks, with its own region", async () => {
  let calls = 0;
  const counting = { ...ok, db: async () => { calls += 1; return true; } };
  for (let i = 0; i < 50; i += 1) await cachedHealth(`h${i}.example`, counting, 1000 + i, { deep: i % 2 === 0 });
  assert.equal(calls, 2, "one plain and one deep measurement in the window, whatever the Host");
  const ru = await cachedHealth("mail.cumuluscloud.ru", counting, 2000);
  const us = await cachedHealth("mail.cumuluscloud.app", counting, 2001);
  assert.equal(calls, 2);
  assert.equal(ru.region, regionFor("mail.cumuluscloud.ru"));
  assert.equal(us.region, regionFor("mail.cumuluscloud.app"));
});

test("concurrent calls during a miss share one measurement", async () => {
  let calls = 0;
  const slow = { ...ok, db: async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return true; } };
  const reports = await Promise.all(Array.from({ length: 20 }, (_, i) => cachedHealth(`h${i}`, slow, 1000)));
  assert.equal(calls, 1);
  assert.ok(reports.every((r) => r.status === "ok"));
});
