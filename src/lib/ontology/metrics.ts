/**
 * Governed metric engine.
 *
 * Every metric is declared on an Object Type in the registry (name, description, unit,
 * canonicalComputation text) and has exactly ONE executable implementation here. Agents ask
 * for a metric by name; they never write their own formula. Results can be filtered on the
 * base objects' properties and grouped by one of their properties.
 */
import type { OntologyRegistry, MetricDefinition } from "./registry.ts";
import type { OntologyRecord, OntologyStore } from "./store.ts";

export type FilterValue = string | number | boolean | null;

export interface MetricImplementation {
  /** Object Type whose instances the metric is computed over (e.g. Message for unread_count). */
  baseType: string;
  /** Turns the (filtered) group of base objects into one value; null means "no data". */
  compute(rows: OntologyRecord[], ctx: { store: OntologyStore; rowFilter?: (row: OntologyRecord) => boolean }): number | null;
}

export interface MetricQuery {
  /** Equality filter on base-object properties; arrays mean "one of". */
  where?: Record<string, FilterValue | FilterValue[]>;
  /** Base-object property to group by. */
  groupBy?: string;
  /** Extra row predicate applied before where/groupBy (used by the query engine for row-level policy). */
  rowFilter?: (row: OntologyRecord) => boolean;
}

export interface MetricGroup {
  key: string | null;
  value: number | null;
  count: number;
}

export interface MetricResult {
  metric: string;
  objectType: string;
  baseType: string;
  unit?: string;
  canonicalComputation: string;
  value: number | null;
  count: number;
  groups?: MetricGroup[];
}

export class MetricError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetricError";
  }
}

/** Accepts ISO strings, epoch milliseconds and Date objects; returns epoch ms or null. */
export function toEpochMs(v: unknown): number | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

const mkey = (objectType: string, metric: string) => `${objectType}\u0000${metric}`;
const label = (objectType: string, metric: string) => `${objectType}.${metric}`;

export function matchesWhere(rec: OntologyRecord, where?: MetricQuery["where"]): boolean {
  if (!where) return true;
  for (const [prop, want] of Object.entries(where)) {
    const got = Object.hasOwn(rec, prop) && rec[prop] !== undefined ? rec[prop] : null;
    if (Array.isArray(want)) {
      if (!want.some((w) => w === got)) return false;
    } else if (want !== got) return false;
  }
  return true;
}

export class MetricEngine {
  readonly registry: OntologyRegistry;
  private readonly impls = new Map<string, MetricImplementation>();

  constructor(registry: OntologyRegistry) {
    this.registry = registry;
  }

  private definition(objectType: string, metric: string): MetricDefinition {
    const type = this.registry.getObjectType(objectType);
    if (!type) throw new MetricError(`Object type '${objectType}' not registered.`);
    const def = type.metrics && Object.hasOwn(type.metrics, metric) ? type.metrics[metric] : undefined;
    if (!def) throw new MetricError(`Metric '${metric}' is not defined on '${objectType}'.`);
    return def;
  }

  /** Binds the single canonical implementation of a registry-declared metric. */
  register(objectType: string, metric: string, impl: MetricImplementation): void {
    this.definition(objectType, metric);
    if (!this.registry.getObjectType(impl.baseType)) {
      throw new MetricError(`Base type '${impl.baseType}' of ${label(objectType, metric)} is not registered.`);
    }
    const k = mkey(objectType, metric);
    if (this.impls.has(k)) throw new MetricError(`${label(objectType, metric)} already has a canonical computation.`);
    this.impls.set(k, impl);
  }

  has(objectType: string, metric: string): boolean {
    return this.impls.has(mkey(objectType, metric));
  }

  list(): Array<{ objectType: string; metric: string; baseType: string; definition: MetricDefinition }> {
    return [...this.impls.entries()].map(([k, impl]) => {
      const [objectType, metric] = k.split("\u0000");
      return { objectType, metric, baseType: impl.baseType, definition: this.definition(objectType, metric) };
    });
  }

  compute(store: OntologyStore, objectType: string, metric: string, query: MetricQuery = {}): MetricResult {
    const def = this.definition(objectType, metric);
    const impl = this.impls.get(mkey(objectType, metric));
    if (!impl) throw new MetricError(`${label(objectType, metric)} has no canonical computation bound.`);
    const baseDef = this.registry.getObjectType(impl.baseType)!;
    for (const prop of [...Object.keys(query.where ?? {}), ...(query.groupBy ? [query.groupBy] : [])]) {
      if (!Object.hasOwn(baseDef.properties, prop)) throw new MetricError(`'${prop}' is not a property of ${impl.baseType}.`);
    }
    const rows = store
      .listObjects(impl.baseType)
      .filter((r) => (query.rowFilter ? query.rowFilter(r) : true) && matchesWhere(r, query.where));
    const ctx = { store, rowFilter: query.rowFilter };
    const result: MetricResult = {
      metric,
      objectType,
      baseType: impl.baseType,
      unit: def.unit,
      canonicalComputation: def.canonicalComputation,
      value: impl.compute(rows, ctx),
      count: rows.length,
    };
    if (query.groupBy) {
      const by = new Map<string | null, OntologyRecord[]>();
      for (const r of rows) {
        const v = Object.hasOwn(r, query.groupBy) ? r[query.groupBy] : undefined;
        const k = v === undefined || v === null ? null : String(v);
        let g = by.get(k);
        if (!g) by.set(k, (g = []));
        g.push(r);
      }
      result.groups = [...by.entries()]
        .map(([k, g]) => ({ key: k, value: impl.compute(g, ctx), count: g.length }))
        .sort((a, b) => (a.key === b.key ? 0 : a.key === null ? 1 : b.key === null ? -1 : a.key < b.key ? -1 : 1));
    }
    return result;
  }
}

const round = (n: number, places = 4) => Math.round(n * 10 ** places) / 10 ** places;

/** Outbound messages whose delivery reached a final state. */
const terminalOutbound = (rows: OntologyRecord[]) =>
  rows.filter((r) => r.direction === "outbound" && (r.deliveryStatus === "delivered" || r.deliveryStatus === "bounced"));

/** Binds the Cumulus Mail seed metrics (unread_count, response_time, delivery_rate, bounce_rate). */
export function registerMailMetrics(engine: MetricEngine): MetricEngine {
  engine.register("Mailbox", "unread_count", {
    baseType: "Message",
    compute: (rows) => rows.filter((r) => r.unread === true).length,
  });
  engine.register("Message", "response_time", {
    baseType: "Message",
    // For each outbound reply in the group: reply time minus the received time of the message it answers.
    compute: (rows, { store, rowFilter }) => {
      const gaps: number[] = [];
      for (const r of rows) {
        if (r.direction !== "outbound" || typeof r.inReplyTo !== "string") continue;
        const orig = store.getObject("Message", r.inReplyTo);
        if (!orig || (rowFilter && !rowFilter(orig))) continue;
        const sent = toEpochMs(r.sentAt ?? r.receivedAt);
        const got = toEpochMs(orig.receivedAt);
        if (sent === null || got === null || sent < got) continue;
        gaps.push((sent - got) / 1000);
      }
      return gaps.length ? round(gaps.reduce((a, b) => a + b, 0) / gaps.length, 3) : null;
    },
  });
  engine.register("Message", "delivery_rate", {
    baseType: "Message",
    compute: (rows) => {
      const done = terminalOutbound(rows);
      return done.length ? round((done.filter((r) => r.deliveryStatus === "delivered").length / done.length) * 100) : null;
    },
  });
  engine.register("Message", "bounce_rate", {
    baseType: "Message",
    compute: (rows) => {
      const done = terminalOutbound(rows);
      return done.length ? round((done.filter((r) => r.deliveryStatus === "bounced").length / done.length) * 100) : null;
    },
  });
  return engine;
}
