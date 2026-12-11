/**
 * `GET /api/health`: is this copy up, which build and region is it, and can it reach its database and
 * blob storage. It reports only yes/no, timings, the storage kind and a coarse error class: never a
 * connection string, host name, key or error message. Results are cached briefly so the endpoint cannot
 * be used to load the database. Checks are read-only.
 */
import { regionFor, type Region } from "./region.ts";

declare const __APP_COMMIT__: string | undefined;

export type Check = { ok: boolean; ms: number; error?: "timeout" | "unreachable" };

export type HealthReport = {
  status: "ok" | "degraded";
  service: "cumulus-mail";
  commit: string;
  region: Region;
  db: Check & { source?: "postgres" | "pglite" };
  storage: Check & { kind?: "filesystem" | "s3" };
  /** Migrations in this build not yet recorded in the database's `_migrations` (a count, never names). */
  schema?: Check & { pending?: number };
  /** Only with `?deep=1`. Milliseconds per check; never a host, a query or an error message. */
  timings?: Timings;
  time: string;
};

/** Build commit: stamped at build time, else `APP_COMMIT` from the environment, else "unknown". */
export function buildCommit(env: { APP_COMMIT?: string } = process.env): string {
  const stamped = typeof __APP_COMMIT__ === "string" ? __APP_COMMIT__ : "";
  const value = stamped || env.APP_COMMIT?.trim() || "unknown";
  return /^[0-9a-f]{7,40}$|^unknown$/i.test(value) ? value : "unknown";
}

export async function timed(run: () => Promise<boolean>, timeoutMs = 3000): Promise<Check> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ok = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
    return { ok, ms: Date.now() - started, ...(ok ? {} : { error: "unreachable" as const }) };
  } catch (error) {
    const timeout = error instanceof Error && error.message === "timeout";
    return { ok: false, ms: Date.now() - started, error: timeout ? "timeout" : "unreachable" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** `?deep=1`: what each check cost, so a slow copy can be told from a broken one. */
export type Timings = { db: number; storage: number; schema?: number; total: number };

export type HealthDeps = {
  db: () => Promise<boolean>;
  dbSource: () => "postgres" | "pglite";
  storage: () => Promise<boolean>;
  storageKind: () => "filesystem" | "s3";
  /** How many of this build's migrations the database has not applied. */
  pendingMigrations?: () => Promise<number>;
  now?: () => Date;
};

export async function healthReport(host: string | null, deps: HealthDeps, options: { deep?: boolean } = {}): Promise<HealthReport> {
  const started = Date.now();
  let pending: number | undefined;
  const schemaCheck = deps.pendingMigrations
    ? async () => {
        pending = await deps.pendingMigrations!();
        return pending === 0;
      }
    : undefined;
  const [db, storage, schema] = await Promise.all([
    timed(deps.db),
    timed(deps.storage),
    schemaCheck ? timed(schemaCheck) : Promise.resolve(undefined),
  ]);
  let source: "postgres" | "pglite" | undefined;
  let kind: "filesystem" | "s3" | undefined;
  try {
    source = deps.dbSource();
  } catch {
    source = undefined;
  }
  try {
    kind = deps.storageKind();
  } catch {
    kind = undefined;
  }
  return {
    status: db.ok && storage.ok && (schema?.ok ?? true) ? "ok" : "degraded",
    service: "cumulus-mail",
    commit: buildCommit(),
    region: regionFor(host),
    db: { ...db, ...(source ? { source } : {}) },
    storage: { ...storage, ...(kind ? { kind } : {}) },
    // A reachable database with migrations pending is not "unreachable": report the count, no error.
    ...(schema ? { schema: pending === undefined ? schema : { ok: schema.ok, ms: schema.ms, pending } } : {}),
    ...(options.deep
      ? { timings: { db: db.ms, storage: storage.ms, ...(schema ? { schema: schema.ms } : {}), total: Date.now() - started } }
      : {}),
    time: (deps.now?.() ?? new Date()).toISOString(),
  };
}

const CACHE_MS = 30_000;
type CacheSlot = { at: number; report: Promise<HealthReport> };
// One slot per kind of call (plain, deep), not per Host header: the checks do not depend on the host, so
// a caller varying Host (or flipping ?deep) on every request must not get a fresh database and storage
// probe each time. Only `region` is per host, and it is filled in per request from the shared result.
let cached: { plain?: CacheSlot; deep?: CacheSlot } = {};

/**
 * The report for a request, reusing one measured in the last 30 seconds. A `?deep=1` call is cached
 * separately: its whole point is a fresh measurement, so it must not be served a plain one, nor hand
 * its timings to a plain call. Concurrent calls during a miss share one measurement.
 */
export async function cachedHealth(
  host: string | null,
  deps: HealthDeps,
  now = Date.now(),
  options: { deep?: boolean } = {},
): Promise<HealthReport> {
  const kind = options.deep === true ? "deep" : "plain";
  let slot = cached[kind];
  if (!slot || now - slot.at >= CACHE_MS) {
    const report = healthReport(null, deps, { deep: kind === "deep" });
    slot = { at: now, report };
    cached[kind] = slot;
    // A failed measurement is not kept: the next call measures again.
    report.catch(() => {
      if (cached[kind] === slot) delete cached[kind];
    });
  }
  return { ...(await slot.report), region: regionFor(host) };
}

export function resetHealthCache(): void {
  cached = {};
}
