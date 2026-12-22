/**
 * HTTP / agent surface for the Cumulus Mail ontology.
 *
 * One framework-free handler (`OntologyApi.handle`) serves the REST routes mounted under
 * /api/ontology by src/routes/api/ontology/*, so the same code runs behind the route handlers
 * and in the integration tests.
 *
 *   GET  /api/ontology/types    Object Types, Link Types, governed metrics (schema metadata)
 *   GET  /api/ontology/tools    MCP-style tool descriptors (query tools + action tools)
 *   POST /api/ontology/query    { op: search | get | neighbours | traverse | paths | aggregate | impact | provenance, ... }
 *   POST /api/ontology/actions  { action, objectId, dryRun?, params? } or flat { action, objectId, dryRun?, ...params }
 *   GET  /api/ontology/audit    hash-chained audit entries (admin role only)
 *
 * Every call runs as one Principal (the route resolves it from the signed-in session); there
 * is no unauthenticated read. Query results are policy-redacted, actions are checked by the
 * action executor (typed params, RBAC/ABAC rows and columns, preconditions, dry-run) and every
 * attempt is written to the audit log. The surface never sends mail.
 */
import { readCappedBytes } from "../csp-report.ts";
import type { ActionExecutor, ActionToolDescriptor } from "./actions.ts";
import type { AuditOutcome, OntologyAuditLog } from "./audit.ts";
import type { LineageGraph, LineageNode } from "./lineage.ts";
import type { FilterValue, MetricEngine } from "./metrics.ts";
import type { OntologyPolicy, Principal } from "./policy.ts";
import {
  OntologyQueryEngine,
  OntologyQueryError,
  type Condition,
  type ObjectRef,
  type SearchQuery,
} from "./query.ts";
import type { Direction, OntologyStore } from "./store.ts";

export const ONTOLOGY_API_PREFIX = "/api/ontology";
export const MAX_ONTOLOGY_BODY = 64 * 1024;
const AUDIT_DEFAULT_LIMIT = 100;
const AUDIT_MAX_LIMIT = 1000;
const MAX_IMPACT_DEPTH = 64;

/** JSON-schema style descriptor an agent (MCP client, HTTP client) can read to call a tool. */
export interface AgentToolDescriptor {
  name: string;
  kind: "query" | "action";
  description: string;
  /** Action tools only: the `action` value to send to POST /api/ontology/actions. */
  action?: string;
  inputSchema: Record<string, unknown>;
}

const REF_SCHEMA = {
  type: "object",
  properties: { type: { type: "string" }, id: { type: "string" } },
  required: ["type", "id"],
  additionalProperties: false,
};

const LINK_TYPES_SCHEMA = { type: "array", items: { type: "string" }, description: "Restrict to these Link Types" };
const DIRECTION_SCHEMA = { enum: ["out", "in", "both"], description: "Link direction to follow (default both)" };

const QUERY_TOOLS: readonly AgentToolDescriptor[] = [
  {
    name: "ontology_search",
    kind: "query",
    description:
      "Search objects of one Object Type with filters, sorting and paging. Only rows and columns the caller may read are returned.",
    inputSchema: {
      type: "object",
      properties: {
        op: { const: "search" },
        type: { type: "string", description: "Object Type, e.g. Message" },
        where: {
          type: "object",
          description: "property -> value or condition { eq, ne, in, gt, gte, lt, lte, contains, prefix, exists }",
        },
        orderBy: {
          type: "object",
          properties: { property: { type: "string" }, direction: { enum: ["asc", "desc"] } },
          required: ["property"],
          additionalProperties: false,
        },
        limit: { type: "integer", minimum: 1, maximum: 500 },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["op", "type"],
      additionalProperties: false,
    },
  },
  {
    name: "ontology_get",
    kind: "query",
    description: "Fetch one object by Object Type and primary key (redacted to the caller's readable columns).",
    inputSchema: {
      type: "object",
      properties: { op: { const: "get" }, type: { type: "string" }, id: { type: "string" } },
      required: ["op", "type", "id"],
      additionalProperties: false,
    },
  },
  {
    name: "ontology_neighbours",
    kind: "query",
    description: "List the objects one link away from an object, optionally limited to Link Types and a direction.",
    inputSchema: {
      type: "object",
      properties: {
        op: { const: "neighbours" },
        type: { type: "string" },
        id: { type: "string" },
        linkTypes: LINK_TYPES_SCHEMA,
        direction: DIRECTION_SCHEMA,
      },
      required: ["op", "type", "id"],
      additionalProperties: false,
    },
  },
  {
    name: "ontology_traverse",
    kind: "query",
    description: "Breadth-first reachability from an object up to maxDepth hops (max 6), skipping rows the caller may not see.",
    inputSchema: {
      type: "object",
      properties: {
        op: { const: "traverse" },
        type: { type: "string" },
        id: { type: "string" },
        maxDepth: { type: "integer", minimum: 1, maximum: 6 },
        linkTypes: LINK_TYPES_SCHEMA,
        direction: DIRECTION_SCHEMA,
        limit: { type: "integer", minimum: 1 },
      },
      required: ["op", "type", "id"],
      additionalProperties: false,
    },
  },
  {
    name: "ontology_paths",
    kind: "query",
    description: "Every simple multi-hop path between two objects (depth- and count-limited), shortest first.",
    inputSchema: {
      type: "object",
      properties: {
        op: { const: "paths" },
        from: REF_SCHEMA,
        to: REF_SCHEMA,
        maxDepth: { type: "integer", minimum: 1, maximum: 6 },
        linkTypes: LINK_TYPES_SCHEMA,
        maxPaths: { type: "integer", minimum: 1, maximum: 500 },
      },
      required: ["op", "from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "ontology_aggregate",
    kind: "query",
    description: "Compute one governed metric (registry formula, never caller-written) with optional filters and group-by.",
    inputSchema: {
      type: "object",
      properties: {
        op: { const: "aggregate" },
        type: { type: "string", description: "Object Type the metric is declared on" },
        metric: { type: "string", description: "Metric name, e.g. unread_count" },
        where: { type: "object", description: "property -> value or [values] on the metric's base objects" },
        groupBy: { type: "string", description: "Base-object property to group by" },
      },
      required: ["op", "type", "metric"],
      additionalProperties: false,
    },
  },
  {
    name: "ontology_impact",
    kind: "query",
    description: "Impact analysis: everything downstream (transitively) of an ontology object or one of its fields.",
    inputSchema: {
      type: "object",
      properties: {
        op: { const: "impact" },
        type: { type: "string" },
        id: { type: "string" },
        field: { type: "string", description: "Field/column name; omit for object-level impact" },
        maxDepth: { type: "integer", minimum: 1, maximum: 64 },
      },
      required: ["op", "type", "id"],
      additionalProperties: false,
    },
  },
  {
    name: "ontology_provenance",
    kind: "query",
    description: "Provenance: everything upstream (transitively) that an ontology object or one of its fields is derived from.",
    inputSchema: {
      type: "object",
      properties: {
        op: { const: "provenance" },
        type: { type: "string" },
        id: { type: "string" },
        field: { type: "string", description: "Field/column name; omit for object-level provenance" },
        maxDepth: { type: "integer", minimum: 1, maximum: 64 },
      },
      required: ["op", "type", "id"],
      additionalProperties: false,
    },
  },
];

export interface OntologyApiDeps {
  store: OntologyStore;
  policy: OntologyPolicy;
  actions: ActionExecutor;
  audit: OntologyAuditLog;
  metrics?: MetricEngine;
  lineage?: LineageGraph;
  /** Called after an action commits (e.g. to save the snapshot to disk). */
  persist?: () => Promise<void>;
}

type Json = Record<string, unknown>;

const NO_STORE = { "cache-control": "no-store" };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { ...NO_STORE, ...headers } });

const ACTION_STATUS: Record<AuditOutcome, number> = {
  committed: 200,
  dry_run: 200,
  denied: 403,
  invalid: 400,
  precondition_failed: 409,
  error: 500,
};

function requireString(v: unknown, name: string): string {
  if (typeof v !== "string" || v === "") throw new OntologyQueryError(`${name} must be a non-empty string.`);
  return v;
}

function optionalString(v: unknown, name: string): string | undefined {
  return v === undefined ? undefined : requireString(v, name);
}

function plainObject(v: unknown, name: string): Json | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new OntologyQueryError(`${name} must be an object.`);
  return v as Json;
}

function optionalStringArray(v: unknown, name: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) {
    throw new OntologyQueryError(`${name} must be an array of strings.`);
  }
  return v as string[];
}

function optionalDirection(v: unknown): Direction | undefined {
  if (v === undefined) return undefined;
  if (v !== "out" && v !== "in" && v !== "both") throw new OntologyQueryError("direction must be out, in or both.");
  return v;
}

function parseRef(v: unknown, name: string): ObjectRef {
  const raw = plainObject(v, name);
  if (!raw) throw new OntologyQueryError(`${name} must be an object with type and id.`);
  return { type: requireString(raw.type, `${name}.type`), id: requireString(raw.id, `${name}.id`) };
}

function optionalInteger(v: unknown, name: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new OntologyQueryError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return v;
}

async function readJsonBody(request: Request): Promise<{ ok: true; body: Json } | { ok: false; status: number }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_ONTOLOGY_BODY) return { ok: false, status: 413 };
  const bytes = await readCappedBytes(request, MAX_ONTOLOGY_BODY);
  if (bytes === null) return { ok: false, status: 413 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, status: 400 };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, status: 400 };
  return { ok: true, body: parsed as Json };
}

export class OntologyApi {
  readonly store: OntologyStore;
  readonly policy: OntologyPolicy;
  readonly query: OntologyQueryEngine;
  readonly actions: ActionExecutor;
  readonly audit: OntologyAuditLog;
  readonly lineage?: LineageGraph;
  private readonly persist?: () => Promise<void>;

  constructor(deps: OntologyApiDeps) {
    this.store = deps.store;
    this.policy = deps.policy;
    this.actions = deps.actions;
    this.audit = deps.audit;
    this.lineage = deps.lineage;
    this.persist = deps.persist;
    this.query = new OntologyQueryEngine({ store: deps.store, policy: deps.policy, metrics: deps.metrics });
  }

  /** MCP-style tool list: the query tools plus one tool per registered Action Type. */
  tools(): AgentToolDescriptor[] {
    const actions: AgentToolDescriptor[] = this.actions.descriptors().map((a: ActionToolDescriptor) => ({
      name: `ontology_${a.name}`,
      kind: "action",
      action: a.name,
      description: a.description,
      inputSchema: a.inputSchema,
    }));
    return [...QUERY_TOOLS.map((t) => ({ ...t })), ...actions];
  }

  /** Schema metadata: Object Types (properties, metrics, version, deprecation) and Link Types. */
  describeTypes(): { objectTypes: unknown[]; linkTypes: unknown[] } {
    const registry = this.store.registry;
    return {
      objectTypes: registry.listObjectTypes().map((t) => ({
        name: t.name,
        primaryKey: t.primaryKey,
        schemaVersion: t.schemaVersion,
        deprecated: t.deprecated === true,
        properties: Object.values(t.properties).map((p) => ({
          name: p.name,
          type: p.type,
          required: p.required === true,
          description: p.description,
        })),
        metrics: Object.values(t.metrics ?? {}).map((m) => ({
          name: m.name,
          description: m.description,
          canonicalComputation: m.canonicalComputation,
          ...(m.unit ? { unit: m.unit } : {}),
        })),
      })),
      linkTypes: registry.listLinkTypes().map((l) => ({
        name: l.name,
        sourceType: l.sourceType,
        targetType: l.targetType,
        cardinality: l.cardinality,
        description: l.description,
      })),
    };
  }

  async handle(request: Request, principal: Principal | null): Promise<Response> {
    const url = new URL(request.url);
    let path = url.pathname;
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    if (!path.startsWith(`${ONTOLOGY_API_PREFIX}/`)) return json({ error: "not_found" }, 404);
    const route = path.slice(ONTOLOGY_API_PREFIX.length + 1);
    const methods: Record<string, readonly string[]> = {
      tools: ["GET"],
      types: ["GET"],
      query: ["POST"],
      actions: ["POST"],
      audit: ["GET"],
    };
    const allowed = methods[route];
    if (!allowed) return json({ error: "not_found" }, 404);
    const method = request.method.toUpperCase();
    if (!allowed.includes(method)) return json({ error: "method_not_allowed" }, 405, { allow: allowed.join(", ") });
    if (!principal) return json({ error: "unauthorized" }, 401);

    try {
      if (route === "tools") return json({ tools: this.tools() });
      if (route === "types") return json(this.describeTypes());
      if (route === "audit") return this.handleAudit(principal, url);
      const read = await readJsonBody(request);
      if (!read.ok) {
        return json(
          { error: read.status === 413 ? "too_large" : "bad_request", message: "body must be a JSON object of at most 64 KiB" },
          read.status,
        );
      }
      if (route === "query") return this.handleQuery(principal, read.body);
      return await this.handleAction(principal, read.body);
    } catch (error) {
      if (error instanceof OntologyQueryError) return json({ error: "bad_request", message: error.message }, 400);
      console.error("[ontology] request failed:", error);
      return json({ error: "internal_error" }, 500);
    }
  }

  private handleQuery(principal: Principal, body: Json): Response {
    const op = typeof body.op === "string" ? body.op : "";
    switch (op) {
      case "search": {
        const q: SearchQuery = { type: requireString(body.type, "type") };
        const where = plainObject(body.where, "where");
        if (where) q.where = where as Record<string, Condition>;
        const orderBy = plainObject(body.orderBy, "orderBy");
        if (orderBy) {
          q.orderBy = {
            property: requireString(orderBy.property, "orderBy.property"),
            ...(orderBy.direction !== undefined ? { direction: orderBy.direction as "asc" | "desc" } : {}),
          };
        }
        if (body.limit !== undefined) q.limit = body.limit as number;
        if (body.offset !== undefined) q.offset = body.offset as number;
        return json({ op, ...this.query.search(principal, q) });
      }
      case "get": {
        const ref: ObjectRef = { type: requireString(body.type, "type"), id: requireString(body.id, "id") };
        const object = this.query.get(principal, ref);
        if (!object) return json({ error: "not_found", message: `${ref.type} '${ref.id}' not found.` }, 404);
        return json({ op, object });
      }
      case "neighbours": {
        const ref: ObjectRef = { type: requireString(body.type, "type"), id: requireString(body.id, "id") };
        const neighbours = this.query.neighbours(principal, ref, {
          linkTypes: optionalStringArray(body.linkTypes, "linkTypes"),
          direction: optionalDirection(body.direction),
        });
        return json({ op, object: ref, neighbours });
      }
      case "traverse": {
        const ref: ObjectRef = { type: requireString(body.type, "type"), id: requireString(body.id, "id") };
        const result = this.query.traverse(principal, ref, {
          maxDepth: body.maxDepth as number | undefined,
          linkTypes: optionalStringArray(body.linkTypes, "linkTypes"),
          direction: optionalDirection(body.direction),
          limit: body.limit as number | undefined,
        });
        return json({ op, ...result });
      }
      case "paths": {
        const from = parseRef(body.from, "from");
        const to = parseRef(body.to, "to");
        const result = this.query.paths(principal, from, to, {
          maxDepth: body.maxDepth as number | undefined,
          linkTypes: optionalStringArray(body.linkTypes, "linkTypes"),
          maxPaths: body.maxPaths as number | undefined,
        });
        return json({ op, ...result });
      }
      case "aggregate": {
        const type = requireString(body.type, "type");
        const metric = requireString(body.metric, "metric");
        const where = plainObject(body.where, "where") as Record<string, FilterValue | FilterValue[]> | undefined;
        const groupBy = optionalString(body.groupBy, "groupBy");
        return json({ op, ...this.query.aggregate(principal, type, metric, { where, groupBy }) });
      }
      case "impact": {
        if (!this.lineage) return json({ error: "not_available", message: "lineage graph is not configured." }, 501);
        const type = requireString(body.type, "type");
        const id = requireString(body.id, "id");
        const field = optionalString(body.field, "field");
        const maxDepth = optionalInteger(body.maxDepth, "maxDepth", 1, MAX_IMPACT_DEPTH);
        const node: LineageNode = { type, id, ...(field !== undefined ? { field } : {}) };
        const impact = this.lineage.impactAnalysis(node, maxDepth !== undefined ? { maxDepth } : {});
        return json({ op, node, impact });
      }
      case "provenance": {
        if (!this.lineage) return json({ error: "not_available", message: "lineage graph is not configured." }, 501);
        const type = requireString(body.type, "type");
        const id = requireString(body.id, "id");
        const field = optionalString(body.field, "field");
        const maxDepth = optionalInteger(body.maxDepth, "maxDepth", 1, MAX_IMPACT_DEPTH);
        const node: LineageNode = { type, id, ...(field !== undefined ? { field } : {}) };
        const provenance = this.lineage.provenance(node, maxDepth !== undefined ? { maxDepth } : {});
        return json({ op, node, provenance });
      }
      default:
        return json({ error: "bad_request", message: `Unknown query op '${op}'.` }, 400);
    }
  }

  private async handleAction(principal: Principal, body: Json): Promise<Response> {
    const action = typeof body.action === "string" ? body.action : "";
    const objectId = typeof body.objectId === "string" ? body.objectId : "";
    const dryRun = body.dryRun === true;
    // Parameters may be nested in `params` or given flat beside action/objectId/dryRun (the
    // shape of the tool descriptors returned by GET /api/ontology/tools).
    const flat: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if (k !== "action" && k !== "objectId" && k !== "dryRun" && k !== "params") flat[k] = v;
    }
    let params: Record<string, unknown>;
    if (body.params !== undefined) {
      if (Object.keys(flat).length > 0) {
        return json({ error: "bad_request", message: "give parameters inside params or flat beside action, not both." }, 400);
      }
      if (!body.params || typeof body.params !== "object" || Array.isArray(body.params)) {
        return json({ error: "bad_request", message: "params must be an object." }, 400);
      }
      params = body.params as Record<string, unknown>;
    } else {
      params = flat;
    }

    const result = this.actions.execute({ action, objectId, params, principal, dryRun });
    if (result.outcome === "committed" && this.persist) {
      try {
        await this.persist();
      } catch (error) {
        console.error("[ontology] persist after commit failed:", error);
        return json({ error: "persist_failed", result }, 500);
      }
    }
    return json(result, ACTION_STATUS[result.outcome] ?? 500);
  }

  private handleAudit(principal: Principal, url: URL): Response {
    if (!principal.roles.includes("admin")) return json({ error: "forbidden" }, 403);
    const param = (name: string) => url.searchParams.get(name) ?? undefined;
    const rawLimit = url.searchParams.get("limit");
    let limit = AUDIT_DEFAULT_LIMIT;
    if (rawLimit !== null) {
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 1) return json({ error: "bad_request", message: "limit must be an integer >= 1." }, 400);
      limit = Math.min(n, AUDIT_MAX_LIMIT);
    }
    const all = this.audit.list({ objectType: param("objectType"), objectId: param("objectId"), actor: param("actor") });
    const verified = this.audit.verify();
    return json({
      total: all.length,
      entries: all.slice(-limit),
      verified: verified.ok,
      problems: verified.problems,
    });
  }
}
