import test from "node:test";
import assert from "node:assert/strict";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { defaultMailPolicy, type Principal } from "./policy.ts";
import { MetricEngine, registerMailMetrics } from "./metrics.ts";
import { ActionExecutor, mailActionTypes } from "./actions.ts";
import { OntologyAuditLog } from "./audit.ts";
import { OntologyApi } from "./api.ts";
import { handleMcpMessage, handleMcpText, MCP_PROTOCOL_VERSION } from "./mcp.ts";

const now = () => new Date("2026-12-21T10:00:00Z");
const owner: Principal = { id: "user:alice", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } };
const outsider: Principal = { id: "user:bob", roles: ["owner"], attributes: { mailboxIds: ["mb2"] } };

function setup() {
  const store = new OntologyStore(globalOntologyRegistry, { now });
  store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test", name: "Alice" });
  store.upsertObject("Mailbox", { id: "mb2", email: "b@example.test", name: "Bob" });
  store.upsertObject("Thread", { id: "t1", subject: "Hi" });
  store.upsertObject("Message", { id: "m1", threadId: "t1", mailboxId: "mb1", subject: "Hi", unread: true, folder: "inbox", direction: "inbound", receivedAt: "2026-12-01T09:00:00Z" });
  store.addLink("Message-in-Thread", "m1", "t1");
  const policy = defaultMailPolicy();
  const audit = new OntologyAuditLog({ now });
  const actions = new ActionExecutor({ store, policy, audit });
  for (const def of mailActionTypes()) actions.register(def);
  const metrics = registerMailMetrics(new MetricEngine(globalOntologyRegistry));
  return { store, audit, api: new OntologyApi({ store, policy, metrics, actions, audit }) };
}

const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: "2.0" as const, id, method, params });

test("mcp: initialize, ping, tools/list and notifications", async () => {
  const { api } = setup();
  const init = await handleMcpMessage(api, owner, rpc(1, "initialize"));
  assert.equal((init?.result as any).protocolVersion, MCP_PROTOCOL_VERSION);
  assert.deepEqual((await handleMcpMessage(api, owner, rpc(2, "ping")))?.result, {});
  const list = (await handleMcpMessage(api, owner, rpc(3, "tools/list")))?.result as any;
  const names = list.tools.map((t: any) => t.name);
  assert.ok(names.includes("ontology_search") && names.includes("ontology_mark_read"));
  assert.equal(await handleMcpMessage(api, owner, { jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal((await handleMcpMessage(api, owner, rpc(4, "nope")))?.error?.code, -32601);
  assert.equal((await handleMcpMessage(api, null, rpc(5, "tools/list")))?.error?.code, -32001);
  assert.equal((await handleMcpMessage(api, owner, { id: 1 }))?.error?.code, -32600);
});

test("mcp: query tool is policy-scoped and its op cannot be overridden", async () => {
  const { api } = setup();
  const call = async (p: Principal, args: unknown) =>
    (await handleMcpMessage(api, p, rpc(1, "tools/call", { name: "ontology_search", arguments: args })))?.result as any;
  const mine = await call(owner, { type: "Message", op: "get", id: "m1" });
  assert.equal(JSON.parse(mine.content[0].text).op, "search");
  assert.equal(JSON.parse(mine.content[0].text).total, 1);
  const theirs = JSON.parse((await call(outsider, { type: "Message" })).content[0].text);
  assert.equal(theirs.total, 0);
  assert.deepEqual(theirs.objects, []);
  const bad = await call(owner, {});
  assert.equal(bad.isError, true);
});

test("mcp: action tool dry-run does not change data; commit and denial are audited", async () => {
  const { api, store, audit } = setup();
  const act = async (p: Principal, args: unknown) =>
    JSON.parse(((await handleMcpMessage(api, p, rpc(1, "tools/call", { name: "ontology_mark_read", arguments: args })))?.result as any).content[0].text);
  const dry = await act(owner, { objectId: "m1", dryRun: true });
  assert.equal(dry.outcome, "dry_run");
  assert.equal(store.getObject("Message", "m1")?.unread, true);
  const denied = await act(outsider, { objectId: "m1" });
  assert.notEqual(denied.outcome, "committed");
  assert.equal(store.getObject("Message", "m1")?.unread, true);
  const done = await act(owner, { objectId: "m1" });
  assert.equal(done.outcome, "committed");
  assert.equal(store.getObject("Message", "m1")?.unread, false);
  assert.ok(audit.list().length >= 3);
  assert.equal(audit.verify().ok, true);
});

test("mcp: unknown tool, bad params, parse errors and batches", async () => {
  const { api } = setup();
  assert.equal((await handleMcpMessage(api, owner, rpc(1, "tools/call", { name: "nope" })))?.error?.code, -32602);
  assert.equal((await handleMcpMessage(api, owner, rpc(2, "tools/call", {})))?.error?.code, -32602);
  assert.equal((await handleMcpMessage(api, owner, rpc(3, "tools/call", { name: "ontology_get", arguments: [] })))?.error?.code, -32602);
  assert.equal(((await handleMcpText(api, owner, "{bad")) as any).error.code, -32700);
  assert.equal(((await handleMcpText(api, owner, "[]")) as any).error.code, -32600);
  const batch = (await handleMcpText(api, owner, JSON.stringify([rpc(1, "ping"), { jsonrpc: "2.0", method: "notifications/x" }, rpc(2, "ping")]))) as any[];
  assert.equal(batch.length, 2);
  assert.equal(await handleMcpText(api, owner, JSON.stringify([{ jsonrpc: "2.0", method: "notifications/x" }])), null);
});

test("mcp: oversized batch and wrong jsonrpc version are rejected; tool schemas are well-formed", async () => {
  const { api } = setup();
  const big = JSON.stringify(Array.from({ length: 21 }, (_, i) => rpc(i, "ping")));
  assert.equal(((await handleMcpText(api, owner, big)) as any).error.code, -32600);
  assert.equal((await handleMcpMessage(api, owner, { jsonrpc: "1.0", id: 1, method: "ping" }))?.error?.code, -32600);
  const list = (await handleMcpMessage(api, owner, rpc(1, "tools/list")))?.result as any;
  for (const t of list.tools) {
    assert.equal(typeof t.description, "string");
    assert.equal(t.inputSchema.type, "object");
  }
});

test("mcp: missing principal is unauthorized, method-not-found and bad arguments are rejected", async () => {
  const { api } = setup();
  const unauth = await handleMcpMessage(api, null, rpc(1, "tools/list"));
  assert.equal(unauth?.error?.code, -32001);
  const notifyOnly = await handleMcpMessage(api, null, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notifyOnly, null);
  const unknown = await handleMcpMessage(api, owner, rpc(2, "resources/list"));
  assert.equal(unknown?.error?.code, -32601);
  const badArgs = await handleMcpMessage(api, owner, rpc(3, "tools/call", { name: "x", arguments: "nope" }));
  assert.equal(badArgs?.error?.code, -32602);
  const noName = await handleMcpMessage(api, owner, rpc(4, "tools/call", {}));
  assert.equal(noName?.error?.code, -32602);
});

test("mcp: action tool binding cannot be switched through arguments", async () => {
  const { api, store } = setup();
  const res = await handleMcpMessage(api, owner, rpc(7, "tools/call", {
    name: "ontology_mark_read",
    arguments: { objectId: "m1", action: "move_to_folder", folder: "trash" },
  }));
  const body = JSON.parse((res?.result as any).content[0].text);
  // The tool is bound to mark_read, so the foreign "folder" param is rejected, not rerouted.
  assert.equal(body.outcome, "invalid");
  const m = store.getObject("Message", "m1");
  assert.equal(m?.folder, "inbox");
  assert.equal(m?.unread, true);
});

test("mcp: aggregate tool computes the governed unread_count and respects mailbox scope", async () => {
  const { api } = setup();
  const call = async (p: Principal) =>
    (await handleMcpMessage(api, p, rpc(1, "tools/call", { name: "ontology_aggregate", arguments: { type: "Mailbox", metric: "unread_count" } })))?.result as any;
  const mine = await call(owner);
  assert.notEqual(mine.isError, true);
  assert.equal(JSON.stringify(JSON.parse(mine.content[0].text)).includes("1"), true);
  const theirs = JSON.parse((await call(outsider)).content[0].text);
  assert.equal(JSON.stringify(theirs).includes("\"value\":1"), false);
});
