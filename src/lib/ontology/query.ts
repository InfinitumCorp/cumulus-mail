/**
 * Ontology query engine.
 *
 * Read surface for people and AI agents over an OntologyStore, always evaluated for one
 * Principal through the OntologyPolicy:
 *  - search: filtered, sorted, paginated object search (eq / in / range / contains / prefix / exists);
 *  - neighbours: one-hop link traversal;
 *  - traverse: breadth-first reachability with a depth limit;
 *  - paths: every simple multi-hop path between two objects (depth- and count-limited);
 *  - aggregate: governed metric computation with where + group-by.
 *
 * Rows the principal may not see are skipped (and never used as stepping stones in traversal);
 * returned rows are redacted to readable columns. Filtering, sorting or grouping on a column the
 * principal cannot read is refused, so hidden values cannot be inferred through the query.
 */
import type { OntologyPolicy, Principal } from "./policy.ts";
import type { OntologyRecord, OntologyStore, Direction } from "./store.ts";
import type { MetricEngine, MetricResult, FilterValue } from "./metrics.ts";

export class OntologyQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OntologyQueryError";
  }
}

export type Scalar = string | number | boolean | null;

export type Condition =
  | Scalar
  | {
      eq?: Scalar;
      ne?: Scalar;
      in?: Scalar[];
      gt?: string | number;
      gte?: string | number;
      lt?: string | number;
      lte?: string | number;
      contains?: string;
      prefix?: string;
      exists?: boolean;
    };

export interface SearchQuery {
  type: string;
  where?: Record<string, Condition>;
  orderBy?: { property: string; direction?: "asc" | "desc" };
  limit?: number;
  offset?: number;
}

export interface SearchResult {
  type: string;
  total: number;
  objects: OntologyRecord[];
}

export interface ObjectRef {
  type: string;
  id: string;
}

export interface Hop {
  linkType: string;
  direction: "out" | "in";
  type: string;
  id: string;
}

export interface TraverseResult {
  start: ObjectRef;
  nodes: Array<ObjectRef & { depth: number; object: OntologyRecord }>;
  truncated: boolean;
}

export interface PathsResult {
  from: ObjectRef;
  to: ObjectRef;
  paths: Hop[][];
  truncated: boolean;
}

export const MAX_DEPTH = 6;
export const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 50;
const MAX_NODES = 10_000;

const OPS = new Set(["eq", "ne", "in", "gt", "gte", "lt", "lte", "contains", "prefix", "exists"]);

/** Orders numbers numerically, datetimes chronologically, everything else as strings; missing last. */
function compare(a: unknown, b: unknown): number {
  const an = a === undefined || a === null;
  const bn = b === undefined || b === null;
  if (an || bn) return an === bn ? 0 : an ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

const own = (r: OntologyRecord, k: string): unknown => (Object.hasOwn(r, k) ? r[k] : undefined);

function rangeValue(v: unknown, isDate: boolean): number | string | null {
  if (v === undefined || v === null) return null;
  if (isDate) {
    const t = typeof v === "number" ? v : Date.parse(String(v));
    return Number.isFinite(t) ? t : null;
  }
  return typeof v === "number" || typeof v === "string" ? v : null;
}

function matches(value: unknown, cond: Condition, isDate: boolean): boolean {
  const got = value === undefined ? null : value;
  if (cond === null || typeof cond !== "object") return got === cond;
  if ("eq" in cond && got !== cond.eq) return false;
  if ("ne" in cond && got === cond.ne) return false;
  if (cond.in !== undefined && !cond.in.some((w) => w === got)) return false;
  if (cond.exists !== undefined && (got !== null) !== cond.exists) return false;
  if (cond.contains !== undefined && (typeof got !== "string" || !got.toLowerCase().includes(cond.contains.toLowerCase()))) return false;
  if (cond.prefix !== undefined && (typeof got !== "string" || !got.startsWith(cond.prefix))) return false;
  for (const op of ["gt", "gte", "lt", "lte"] as const) {
    if (cond[op] === undefined) continue;
    const g = rangeValue(got, isDate);
    const w = rangeValue(cond[op], isDate);
    if (g === null || w === null || typeof g !== typeof w) return false;
    const c = compare(g, w);
    if ((op === "gt" && !(c > 0)) || (op === "gte" && !(c >= 0)) || (op === "lt" && !(c < 0)) || (op === "lte" && !(c <= 0))) return false;
  }
  return true;
}

function clampInt(v: unknown, fallback: number, min: number, max: number, name: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min) throw new OntologyQueryError(`${name} must be an integer >= ${min}.`);
  return Math.min(v, max);
}

export class OntologyQueryEngine {
  readonly store: OntologyStore;
  readonly policy: OntologyPolicy;
  readonly metrics?: MetricEngine;

  constructor(opts: { store: OntologyStore; policy: OntologyPolicy; metrics?: MetricEngine }) {
    this.store = opts.store;
    this.policy = opts.policy;
    this.metrics = opts.metrics;
  }

  private typeDef(type: string) {
    const def = this.store.registry.getObjectType(type);
    if (!def) throw new OntologyQueryError(`Object type '${type}' not registered.`);
    return def;
  }

  /** The redacted object, or null when the principal may not see the row. */
  private visible(principal: Principal, type: string, object: OntologyRecord): OntologyRecord | null {
    return this.policy.redact(principal, this.store.registry, type, object);
  }

  /** Refuses queries that touch a property that does not exist or that the principal cannot read on a row. */
  private requireReadable(principal: Principal, type: string, props: string[], rows: OntologyRecord[]): void {
    const def = this.typeDef(type);
    for (const p of props) if (!Object.hasOwn(def.properties, p)) throw new OntologyQueryError(`'${p}' is not a property of ${type}.`);
    for (const row of rows) {
      const cols = this.policy.readableColumns(principal, this.store.registry, type, row);
      for (const p of props) {
        if (!cols.has(p)) throw new OntologyQueryError(`Not permitted to query ${type}.${p}.`);
      }
    }
  }

  search(principal: Principal, q: SearchQuery): SearchResult {
    const def = this.typeDef(q.type);
    const limit = clampInt(q.limit, DEFAULT_LIMIT, 1, MAX_LIMIT, "limit");
    const offset = clampInt(q.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
    const where = q.where ?? {};
    for (const [p, cond] of Object.entries(where)) {
      if (cond !== null && typeof cond === "object") {
        for (const op of Object.keys(cond)) if (!OPS.has(op)) throw new OntologyQueryError(`Unknown operator '${op}' on ${q.type}.${p}.`);
        const c = cond as Record<string, unknown>;
        const bad = (op: string, want: string) => new OntologyQueryError(`Operator '${op}' on ${q.type}.${p} needs ${want}.`);
        if (c.in !== undefined && !Array.isArray(c.in)) throw bad("in", "an array");
        if (c.exists !== undefined && typeof c.exists !== "boolean") throw bad("exists", "a boolean");
        for (const op of ["contains", "prefix"]) if (c[op] !== undefined && typeof c[op] !== "string") throw bad(op, "a string");
        for (const op of ["gt", "gte", "lt", "lte"]) {
          if (c[op] !== undefined && typeof c[op] !== "string" && typeof c[op] !== "number") throw bad(op, "a string or number");
        }
      }
    }
    const props = [...Object.keys(where), ...(q.orderBy ? [q.orderBy.property] : [])];
    const rows = this.store.listObjects(q.type).filter((r) => this.visible(principal, q.type, r) !== null);
    this.requireReadable(principal, q.type, props, rows);
    const hits = rows.filter((r) =>
      Object.entries(where).every(([p, cond]) => matches(Object.hasOwn(r, p) ? r[p] : undefined, cond, def.properties[p].type === "datetime")),
    );
    if (q.orderBy) {
      const { property, direction = "asc" } = q.orderBy;
      if (direction !== "asc" && direction !== "desc") throw new OntologyQueryError(`orderBy.direction must be asc or desc.`);
      const isDate = def.properties[property].type === "datetime";
      const key = (r: OntologyRecord) => (isDate ? rangeValue(own(r, property), true) : own(r, property));
      hits.sort((a, b) => {
        const c = compare(key(a), key(b));
        const ka = key(a);
        const kb = key(b);
        // Missing values stay last in both directions.
        if (ka === undefined || ka === null || kb === undefined || kb === null) return c;
        return direction === "desc" ? -c : c;
      });
    } else {
      hits.sort((a, b) => compare(String(a[def.primaryKey]), String(b[def.primaryKey])));
    }
    return {
      type: q.type,
      total: hits.length,
      objects: hits.slice(offset, offset + limit).map((r) => this.visible(principal, q.type, r)!),
    };
  }

  get(principal: Principal, ref: ObjectRef): OntologyRecord | null {
    this.typeDef(ref.type);
    const obj = this.store.getObject(ref.type, ref.id);
    return obj ? this.visible(principal, ref.type, obj) : null;
  }

  private requireStart(principal: Principal, ref: ObjectRef): void {
    if (!this.get(principal, ref)) throw new OntologyQueryError(`${ref.type} '${ref.id}' not found.`);
  }

  private visibleNeighbours(principal: Principal, ref: ObjectRef, opts: { linkTypes?: string[]; direction?: Direction }) {
    for (const lt of opts.linkTypes ?? []) {
      if (!this.store.registry.getLinkType(lt)) throw new OntologyQueryError(`Link type '${lt}' not registered.`);
    }
    const all = this.store.neighbours(ref.type, ref.id, { direction: opts.direction });
    return all
      .filter((n) => !opts.linkTypes || opts.linkTypes.includes(n.linkType))
      .map((n) => ({ ...n, object: this.visible(principal, n.type, n.object) }))
      .filter((n): n is typeof n & { object: OntologyRecord } => n.object !== null);
  }

  neighbours(principal: Principal, ref: ObjectRef, opts: { linkTypes?: string[]; direction?: Direction } = {}) {
    this.requireStart(principal, ref);
    return this.visibleNeighbours(principal, ref, opts);
  }

  /** Breadth-first reachability up to maxDepth hops (default 2, capped at MAX_DEPTH). */
  traverse(principal: Principal, start: ObjectRef, opts: { maxDepth?: number; linkTypes?: string[]; direction?: Direction; limit?: number } = {}): TraverseResult {
    this.requireStart(principal, start);
    const maxDepth = clampInt(opts.maxDepth, 2, 1, MAX_DEPTH, "maxDepth");
    const limit = clampInt(opts.limit, MAX_LIMIT, 1, MAX_NODES, "limit");
    const k = (r: ObjectRef) => `${r.type}\u0000${r.id}`;
    const seen = new Set([k(start)]);
    const nodes: TraverseResult["nodes"] = [];
    let frontier: ObjectRef[] = [start];
    let truncated = false;
    for (let depth = 1; depth <= maxDepth && frontier.length && !truncated; depth++) {
      const next: ObjectRef[] = [];
      for (const ref of frontier) {
        for (const n of this.visibleNeighbours(principal, ref, opts)) {
          const nk = k(n);
          if (seen.has(nk)) continue;
          seen.add(nk);
          if (nodes.length >= limit) {
            truncated = true;
            break;
          }
          nodes.push({ type: n.type, id: n.id, depth, object: n.object });
          next.push({ type: n.type, id: n.id });
        }
        if (truncated) break;
      }
      frontier = next;
    }
    return { start, nodes, truncated };
  }

  /** Every simple path (no repeated object) from `from` to `to` of at most maxDepth hops. */
  paths(principal: Principal, from: ObjectRef, to: ObjectRef, opts: { maxDepth?: number; linkTypes?: string[]; maxPaths?: number } = {}): PathsResult {
    this.requireStart(principal, from);
    this.requireStart(principal, to);
    const maxDepth = clampInt(opts.maxDepth, 3, 1, MAX_DEPTH, "maxDepth");
    const maxPaths = clampInt(opts.maxPaths, 20, 1, MAX_LIMIT, "maxPaths");
    const k = (r: ObjectRef) => `${r.type}\u0000${r.id}`;
    const target = k(to);
    const found: Hop[][] = [];
    let truncated = false;
    let expanded = 0;
    const onPath = new Set([k(from)]);
    const walk = (ref: ObjectRef, hops: Hop[]): void => {
      if (truncated || hops.length >= maxDepth) return;
      if (++expanded > MAX_NODES) {
        truncated = true;
        return;
      }
      for (const n of this.visibleNeighbours(principal, ref, { linkTypes: opts.linkTypes })) {
        const nk = k(n);
        if (onPath.has(nk)) continue;
        const hop: Hop = { linkType: n.linkType, direction: n.direction, type: n.type, id: n.id };
        if (nk === target) {
          if (found.length >= maxPaths) {
            truncated = true;
            return;
          }
          found.push([...hops, hop]);
          continue;
        }
        onPath.add(nk);
        walk(n, [...hops, hop]);
        onPath.delete(nk);
        if (truncated) return;
      }
    };
    if (target !== k(from)) walk(from, []);
    found.sort((a, b) => a.length - b.length);
    return { from, to, paths: found, truncated };
  }

  /** Governed metric over the rows the principal can see; where/groupBy columns must be readable. */
  aggregate(principal: Principal, objectType: string, metric: string, query: { where?: Record<string, FilterValue | FilterValue[]>; groupBy?: string } = {}): MetricResult {
    if (!this.metrics) throw new OntologyQueryError("No metric engine configured.");
    const bound = this.metrics.list().find((m) => m.objectType === objectType && m.metric === metric);
    if (!bound) throw new OntologyQueryError(`Metric ${objectType}.${metric} is not available.`);
    const base = bound.baseType;
    const rowFilter = (r: OntologyRecord) => this.visible(principal, base, r) !== null;
    const rows = this.store.listObjects(base).filter(rowFilter);
    this.requireReadable(principal, base, [...Object.keys(query.where ?? {}), ...(query.groupBy ? [query.groupBy] : [])], rows);
    return this.metrics.compute(this.store, objectType, metric, { ...query, rowFilter });
  }
}
