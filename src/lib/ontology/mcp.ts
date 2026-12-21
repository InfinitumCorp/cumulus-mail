/**
 * MCP (Model Context Protocol) JSON-RPC 2.0 adapter over OntologyApi.
 *
 * Handles `initialize`, `ping`, `tools/list` and `tools/call` (plus the `notifications/*`
 * messages, which get no reply). Every tool call is turned into the same internal request an
 * HTTP client would send, so policy checks, dry-run, audit logging and persistence are shared
 * with /api/ontology/* and cannot be bypassed here. Framework-free: the caller supplies the
 * already-authenticated Principal and moves messages over its own transport.
 */
import type { OntologyApi } from "./api.ts";
import type { Principal } from "./policy.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = { name: "cumulus-mail-ontology", version: "1.0.0" } as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function rpcError(id: JsonRpcResponse["id"], code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function callTool(
  api: OntologyApi,
  principal: Principal,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const tool = api.tools().find((t) => t.name === name);
  if (!tool) throw new RangeError(`Unknown tool '${name}'.`);
  let route: string;
  let body: Record<string, unknown>;
  if (tool.kind === "action") {
    route = "actions";
    body = { ...args, action: tool.action };
  } else {
    route = "query";
    // The op is fixed by the tool; a client cannot switch operations through arguments.
    body = { ...args, op: name.replace(/^ontology_/, "") };
  }
  const res = await api.handle(
    new Request(`http://mcp.local/api/ontology/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    principal,
  );
  const text = await res.text();
  // Dry runs and policy denials are normal results for the agent; only HTTP-level failures
  // (4xx/5xx) are flagged, with the structured body kept so the agent can read the reason.
  return { content: [{ type: "text", text }], ...(res.ok ? {} : { isError: true }) };
}

/** Handle one parsed JSON-RPC message. Returns null for notifications (no reply expected). */
export async function handleMcpMessage(
  api: OntologyApi,
  principal: Principal | null,
  message: unknown,
): Promise<JsonRpcResponse | null> {
  if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(null, INVALID_REQUEST, "Invalid JSON-RPC request.");
  }
  const hasId = "id" in message && message.id !== undefined;
  const id = hasId ? (message.id as string | number | null) : null;
  const method = message.method;
  if (!hasId) return null; // notification
  if (!principal) return rpcError(id, -32001, "Unauthorized.");
  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: MCP_SERVER_INFO,
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: api.tools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
          },
        };
      case "tools/call": {
        const params = message.params;
        if (!isObject(params) || typeof params.name !== "string") {
          return rpcError(id, INVALID_PARAMS, "tools/call needs params.name.");
        }
        if (params.arguments !== undefined && !isObject(params.arguments)) {
          return rpcError(id, INVALID_PARAMS, "params.arguments must be an object.");
        }
        const result = await callTool(api, principal, params.name, (params.arguments as Record<string, unknown>) ?? {});
        return { jsonrpc: "2.0", id, result };
      }
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Method '${method}' not found.`);
    }
  } catch (error) {
    if (error instanceof RangeError) return rpcError(id, INVALID_PARAMS, error.message);
    console.error("[ontology] mcp request failed:", error);
    return rpcError(id, -32603, "Internal error.");
  }
}

/** Parse raw text and handle a single message or a batch. Returns null when nothing to send. */
export async function handleMcpText(
  api: OntologyApi,
  principal: Principal | null,
  text: string,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return rpcError(null, PARSE_ERROR, "Parse error.");
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return rpcError(null, INVALID_REQUEST, "Empty batch.");
    if (parsed.length > 20) return rpcError(null, INVALID_REQUEST, "Batch too large.");
    const out: JsonRpcResponse[] = [];
    for (const m of parsed) {
      const r = await handleMcpMessage(api, principal, m);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  return handleMcpMessage(api, principal, parsed);
}
