/**
 * Process-wide ontology runtime behind the /api/ontology routes (server only).
 *
 * - Loads the JSON snapshot (ONTOLOGY_DATA_PATH, default <cwd>/.data/ontology.json) and the
 *   hash-chained audit log (ONTOLOGY_AUDIT_PATH, default <cwd>/.data/ontology-audit.jsonl).
 *   A missing snapshot starts an empty store; a corrupt one refuses to load.
 * - Wires the registry's mail Object Types with the mail metrics, the default RBAC/ABAC
 *   policy and the mail Action Types, and saves the snapshot after every committed action.
 * - Maps a signed-in user to a Principal: an id in ONTOLOGY_ADMIN_USER_IDS is `admin`
 *   (every mailbox); an id in ONTOLOGY_AGENT_USER_IDS is `agent` in its own mailbox; anyone else is `owner` of their own mailbox (their tenant id).
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ActionExecutor, mailActionTypes } from "./actions.ts";
import { MAX_ONTOLOGY_BODY, OntologyApi } from "./api.ts";
import { handleMcpText } from "./mcp.ts";
import { OntologyAuditLog } from "./audit.ts";
import { LineageGraph } from "./lineage.ts";
import { MetricEngine, registerMailMetrics } from "./metrics.ts";
import { loadOntologyFile, saveOntologyFile } from "./persistence.ts";
import { defaultMailPolicy, type Principal } from "./policy.ts";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { SyncThrottle } from "./sync-throttle.ts";

/** Throttle for `POST /api/ontology/sync?auto=1` (one automatic sync per mailbox per minute). */
export const autoSyncThrottle = new SyncThrottle(60_000);

export interface OntologyRuntime {
  api: OntologyApi;
  store: OntologyStore;
  lineage: LineageGraph;
  audit: OntologyAuditLog;
  dataPath: string;
  auditPath: string;
}

export function ontologyPaths(env: NodeJS.ProcessEnv = process.env): { dataPath: string; auditPath: string } {
  const dir = env.ONTOLOGY_DATA_DIR?.trim() || join(process.cwd(), ".data");
  return {
    dataPath: env.ONTOLOGY_DATA_PATH?.trim() || join(dir, "ontology.json"),
    auditPath: env.ONTOLOGY_AUDIT_PATH?.trim() || join(dir, "ontology-audit.jsonl"),
  };
}

/** Signed-in user -> ontology Principal. Unknown roles grant nothing; admin must be listed. */
export function principalForUser(userId: string, env: NodeJS.ProcessEnv = process.env): Principal {
  const list = (v: string | undefined) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  if (list(env.ONTOLOGY_ADMIN_USER_IDS).includes(userId)) return { id: `user:${userId}`, roles: ["admin"] };
  // Agent accounts act inside their own mailbox with the narrower agent column policy (admin wins).
  if (list(env.ONTOLOGY_AGENT_USER_IDS).includes(userId)) {
    return { id: `user:${userId}`, roles: ["agent"], attributes: { mailboxIds: [userId] } };
  }
  return { id: `user:${userId}`, roles: ["owner"], attributes: { mailboxIds: [userId] } };
}

export async function loadOntologyRuntime(env: NodeJS.ProcessEnv = process.env): Promise<OntologyRuntime> {
  const { dataPath, auditPath } = ontologyPaths(env);
  const loaded = await loadOntologyFile(dataPath, globalOntologyRegistry);
  const store = loaded.store;
  const lineage = loaded.lineage;
  await mkdir(dirname(auditPath), { recursive: true, mode: 0o700 });
  const audit = new OntologyAuditLog({ file: auditPath });
  const policy = defaultMailPolicy();
  const metrics = registerMailMetrics(new MetricEngine(globalOntologyRegistry));
  const actions = new ActionExecutor({ store, policy, audit });
  for (const def of mailActionTypes()) actions.register(def);
  const api = new OntologyApi({
    store,
    policy,
    metrics,
    lineage,
    actions,
    audit,
    persist: async () => {
      await saveOntologyFile(dataPath, store, lineage);
    },
  });
  return { api, store, lineage, audit, dataPath, auditPath };
}

let runtimePromise: Promise<OntologyRuntime> | null = null;

/** One runtime per process; a failed load is not cached, so the next request retries. */
export function getOntologyRuntime(env: NodeJS.ProcessEnv = process.env): Promise<OntologyRuntime> {
  if (!runtimePromise) {
    runtimePromise = loadOntologyRuntime(env).catch((error) => {
      runtimePromise = null;
      throw error;
    });
  }
  return runtimePromise;
}

/**
 * Resolve the caller (session cookie or preview bearer token) to a Principal, then hand the
 * request to the ontology API. `sameSite` applies the repo's cross-site guard to POSTs.
 */
export async function authenticateOntologyRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Principal | null> {
  const auth = request.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() || undefined : undefined;
  const { requireUserId } = await import("@/lib/auth/verify.server");
  let userId: string;
  try {
    userId = await requireUserId(bearer);
  } catch {
    return null;
  }
  return principalForUser(userId, env);
}

export async function handleOntologyRoute(
  request: Request,
  opts: { sameSite?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<Response> {
  const env = opts.env ?? process.env;
  const headers = { "cache-control": "no-store" };
  if (opts.sameSite) {
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    try {
      assertSameSiteRequest();
    } catch {
      return Response.json({ error: "forbidden" }, { status: 403, headers });
    }
  }
  const principal = await authenticateOntologyRequest(request, env);
  if (!principal) return Response.json({ error: "unauthorized" }, { status: 401, headers });
  let runtime: OntologyRuntime;
  try {
    runtime = await getOntologyRuntime(env);
  } catch (error) {
    console.error("[ontology] runtime unavailable:", error);
    return Response.json({ error: "ontology_unavailable" }, { status: 503, headers });
  }
  return runtime.api.handle(request, principal);
}

/** `POST /api/ontology/mcp`: MCP JSON-RPC over the same runtime, principal mapping and limits. */
export async function handleOntologyMcpRoute(
  request: Request,
  opts: { sameSite?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<Response> {
  const env = opts.env ?? process.env;
  const headers = { "cache-control": "no-store" };
  if (request.method.toUpperCase() !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { ...headers, allow: "POST" } });
  }
  if (opts.sameSite) {
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    try {
      assertSameSiteRequest();
    } catch {
      return Response.json({ error: "forbidden" }, { status: 403, headers });
    }
  }
  const principal = await authenticateOntologyRequest(request, env);
  if (!principal) return Response.json({ error: "unauthorized" }, { status: 401, headers });
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_ONTOLOGY_BODY) {
    return Response.json({ error: "too_large" }, { status: 413, headers });
  }
  let runtime: OntologyRuntime;
  try {
    runtime = await getOntologyRuntime(env);
  } catch (error) {
    console.error("[ontology] runtime unavailable:", error);
    return Response.json({ error: "ontology_unavailable" }, { status: 503, headers });
  }
  const reply = await handleMcpText(runtime.api, principal, text);
  if (reply === null) return new Response(null, { status: 202, headers });
  return Response.json(reply, { headers });
}

/**
 * `POST /api/ontology/sync`: refresh the caller's own mailbox into the ontology (read-only on
 * the mail side; bodies are never copied) and save the snapshot. Only the signed-in user's
 * mailbox is synced, whatever the role.
 */
export async function handleOntologySyncRoute(
  request: Request,
  opts: { sameSite?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<Response> {
  const env = opts.env ?? process.env;
  const headers = { "cache-control": "no-store" };
  if (request.method.toUpperCase() !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { ...headers, allow: "POST" } });
  }
  if (opts.sameSite) {
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    try {
      assertSameSiteRequest();
    } catch {
      return Response.json({ error: "forbidden" }, { status: 403, headers });
    }
  }
  const auth = request.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() || undefined : undefined;
  const { requireUserId } = await import("@/lib/auth/verify.server");
  let userId: string;
  try {
    userId = await requireUserId(bearer);
  } catch {
    return Response.json({ error: "unauthorized" }, { status: 401, headers });
  }
  const auto = new URL(request.url).searchParams.get("auto") === "1";
  if (auto && !autoSyncThrottle.claim(userId)) {
    return Response.json({ ok: true, skipped: "throttled" }, { headers });
  }
  try {
    const runtime = await getOntologyRuntime(env);
    const { readMailboxForSession } = await import("@/lib/mail/mailbox.server");
    const { mailboxToSyncSnapshot } = await import("./mail-adapter.ts");
    const { syncMailSnapshot } = await import("./sync.ts");
    const box = await readMailboxForSession(userId, bearer);
    const report = syncMailSnapshot(runtime.store, mailboxToSyncSnapshot(userId, box), runtime.lineage);
    await saveOntologyFile(runtime.dataPath, runtime.store, runtime.lineage);
    return Response.json({ ok: true, report }, { headers });
  } catch (error) {
    if (auto) autoSyncThrottle.release(userId);
    console.error("[ontology] sync failed:", error);
    return Response.json({ error: "ontology_unavailable" }, { status: 503, headers });
  }
}
