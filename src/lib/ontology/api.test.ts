import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { defaultMailPolicy, type Principal } from "./policy.ts";
import { MetricEngine, registerMailMetrics } from "./metrics.ts";
import { ActionExecutor, mailActionTypes } from "./actions.ts";
import { OntologyAuditLog } from "./audit.ts";
import { LineageGraph } from "./lineage.ts";
import { OntologyApi } from "./api.ts";
import { loadOntologyRuntime, principalForUser } from "./runtime.server.ts";

const fixedNow = () => new Date("2026-12-21T10:00:00Z");
const admin: Principal = { id: "user:root", roles: ["admin"] };
const owner: Principal = { id: "user:alice", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } };
const agent: Principal = { id: "agent:triage", roles: ["agent"], attributes: { mailboxIds: ["mb1"] } };
const outsider: Principal = { id: "user:bob", roles: ["owner"], attributes: { mailboxIds: ["mb2"] } };

function setup() {
  const store = new OntologyStore(globalOntologyRegistry, { now: fixedNow });
  store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test", name: "Alice" });
  store.upsertObject("Mailbox", { id: "mb2", email: "b@example.test", name: "Bob" });
  store.upsertObject("Thread", { id: "t1", subject: "Quarterly report" });
  store.upsertObject("Contact", { email: "carol@example.test", name: "Carol" });
  store.upsertObject("Label", { id: "l1", mailboxId: "mb1", name: "Work" });
  store.upsertObject("Label", { id: "l2", mailboxId: "mb2", name: "Work" });
  const messages = [
    { id: "m1", threadId: "t1", mailboxId: "mb1", subject: "Quarterly report", snippet: "secret numbers", unread: true, folder: "inbox", direction: "inbound", receivedAt: "2026-12-01T09:00:00Z" },
    { id: "m2", threadId: "t1", mailboxId: "mb1", subject: "Re: Quarterly report", unread: false, folder: "sent", direction: "outbound", deliveryStatus: "delivered", inReplyTo: "m1", sentAt: "2026-12-01T10:00:00Z", receivedAt: "2026-12-01T10:00:00Z" },
    { id: "m3", threadId: "t1", mailboxId: "mb1", subject: "Lunch?", unread: true, folder: "archive", direction: "inbound", receivedAt: "2026-12-03T12:00:00Z" },
    { id: "m5", threadId: "t1", mailboxId: "mb1", subject: "Quarantined", unread: true, folder: "quarantine", direction: "inbound", receivedAt: "2026-12-05T09:00:00Z" },
    { id: "x1", threadId: "t1", mailboxId: "mb2", subject: "Quarterly report (Bob)", snippet: "bob only", unread: true, folder: "inbox", direction: "inbound", receivedAt: "2026-12-02T09:00:00Z" },
  ];
  for (const m of messages) store.upsertObject("Message", m);
  for (const id of ["m1", "m2", "m3", "m5", "x1"]) store.addLink("Message-in-Thread", id, "t1");
  store.addLink("Message-from-Contact", "m1", "carol@example.test");
  store.addLink("Mailbox-has-Label", "mb1", "l1");
  store.addLink("Mailbox-has-Label", "mb2", "l2");
  store.addLink("Message-has-Label", "m1", "l1");

  const policy = defaultMailPolicy();
  const metrics = registerMailMetrics(new MetricEngine(globalOntologyRegistry));
  const audit = new OntologyAuditLog({ now: fixedNow });
  const actions = new ActionExecutor({ store, policy, audit });
  for (const def of mailActionTypes()) actions.register(def);
  const lineage = new LineageGraph({ now: fixedNow });
  lineage.addEdge({
    id: "e1",
    source: { type: "Message", id: "m1", field: "receivedAt" },
    target: { type: "Metric", id: "response_time" },
    edgeType: "derived-from",
  });
  lineage.addEdge({
    id: "e2",
    source: { type: "Metric", id: "response_time" },
    target: { type: "Agent", id: "triage" },
    edgeType: "consumed-by",
  });
  lineage.addEdge({
    id: "e3",
    source: { type: "Message", id: "m1", field: "snippet" },
    target: { type: "Agent", id: "digest" },
    edgeType: "consumed-by",
  });
  let persisted = 0;
  const api = new OntologyApi({
    store,
    policy,
    metrics,
    lineage,
    actions,
    audit,
    persist: async () => {
      persisted++;
    },
  });
  return { store, api, audit, persisted: () => persisted };
}

type CallResult = { status: number; body: any; headers: Headers };

async function call(
  api: OntologyApi,
  principal: Principal | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<CallResult> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const res = await api.handle(new Request(`http://localhost${path}`, init), principal);
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

test("api: auth, routing, methods and body limits", async () => {
  const { api } = setup();
  assert.equal((await call(api, null, "GET", "/api/ontology/tools")).status, 401);
  assert.equal((await call(api, owner, "GET", "/api/ontology/nope")).status, 404);
  assert.equal((await call(api, owner, "GET", "/other")).status, 404);
  const wrongMethod = await call(api, owner, "GET", "/api/ontology/query");
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
  assert.equal((await call(api, owner, "POST", "/api/ontology/tools", {})).status, 405);
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", "not json")).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", [1, 2])).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", { op: "nope" })).status, 400);
  const huge = JSON.stringify({ op: "search", type: "Message", pad: "x".repeat(70 * 1024) });
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", huge)).status, 413);
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", { op: "search", type: "Nope" })).status, 400);
  assert.equal((await call(api, owner, "GET", "/api/ontology/tools")).headers.get("cache-control"), "no-store");
});

test("api: tools are MCP-style descriptors for the query surface and every action", async () => {
  const { api } = setup();
  const res = await call(api, agent, "GET", "/api/ontology/tools");
  assert.equal(res.status, 200);
  const tools = res.body.tools as Array<{ name: string; kind: string; action?: string; description: string; inputSchema: any }>;
  assert.deepEqual(
    tools.filter((t) => t.kind === "query").map((t) => t.name),
    ["ontology_search", "ontology_get", "ontology_neighbours", "ontology_traverse", "ontology_paths", "ontology_aggregate", "ontology_impact", "ontology_provenance"],
  );
  const actionTools = tools.filter((t) => t.kind === "action");
  assert.deepEqual(actionTools.map((t) => t.action).sort(), ["apply_label", "mark_read", "move_to_folder"]);
  const markRead = actionTools.find((t) => t.action === "mark_read")!;
  assert.equal(markRead.name, "ontology_mark_read");
  assert.equal(markRead.inputSchema.type, "object");
  assert.deepEqual(markRead.inputSchema.required, ["objectId"]);
  assert.equal(markRead.inputSchema.additionalProperties, false);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.equal(typeof t.description, "string");
    assert.ok(t.description.length > 0);
  }
  // The flat tool arguments are accepted directly by POST /api/ontology/actions.
  const flat = await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1", read: true, dryRun: true });
  assert.equal(flat.status, 200);
  assert.equal(flat.body.outcome, "dry_run");
});

test("api: types exposes governed schema metadata without row data", async () => {
  const { api } = setup();
  const res = await call(api, agent, "GET", "/api/ontology/types");
  assert.equal(res.status, 200);
  const names = (res.body.objectTypes as Array<{ name: string }>).map((t) => t.name).sort();
  assert.deepEqual(names, ["Attachment", "Contact", "Domain", "Label", "Mailbox", "Message", "Thread"]);
  const message = (res.body.objectTypes as any[]).find((t) => t.name === "Message");
  assert.equal(message.primaryKey, "id");
  assert.equal(message.schemaVersion, 1);
  assert.equal(message.deprecated, false);
  assert.ok(message.properties.some((p: any) => p.name === "unread" && p.type === "boolean" && p.required));
  assert.deepEqual(message.metrics.map((m: any) => m.name).sort(), ["bounce_rate", "delivery_rate", "response_time"]);
  assert.ok(message.metrics.some((m: any) => m.name === "response_time" && m.unit === "seconds"));
  const mailbox = (res.body.objectTypes as any[]).find((t) => t.name === "Mailbox");
  assert.ok(mailbox.metrics.some((m: any) => m.name === "unread_count" && typeof m.canonicalComputation === "string"));
  assert.ok((res.body.linkTypes as any[]).some((l) => l.name === "Message-in-Thread" && l.cardinality === "many-to-one"));
  // Schema metadata only: no object records leak through this route.
  assert.equal(JSON.stringify(res.body).includes("secret numbers"), false);
  assert.equal(JSON.stringify(res.body).includes("m1"), false);
});

test("api: query search/get are policy-redacted for the caller", async () => {
  const { api } = setup();
  const asOwner = await call(api, owner, "POST", "/api/ontology/query", {
    op: "search",
    type: "Message",
    where: { unread: true },
    orderBy: { property: "id" },
  });
  assert.equal(asOwner.status, 200);
  assert.equal(asOwner.body.total, 3);
  assert.deepEqual(asOwner.body.objects.map((o: any) => o.id), ["m1", "m3", "m5"]);
  assert.equal(asOwner.body.objects[0].snippet, "secret numbers", "owner reads every column of their mailbox");

  const asAgent = await call(api, agent, "POST", "/api/ontology/query", { op: "search", type: "Message", where: { unread: true } });
  assert.equal(asAgent.status, 200);
  assert.equal(asAgent.body.total, 3);
  for (const o of asAgent.body.objects) assert.equal(Object.hasOwn(o, "snippet"), false, "agent never receives snippets");

  const refused = await call(api, agent, "POST", "/api/ontology/query", { op: "search", type: "Message", where: { snippet: { contains: "secret" } } });
  assert.equal(refused.status, 400);
  assert.match(refused.body.message, /Not permitted/);

  const asOutsider = await call(api, outsider, "POST", "/api/ontology/query", { op: "search", type: "Message", where: { unread: true } });
  assert.equal(asOutsider.status, 200);
  assert.deepEqual(asOutsider.body.objects.map((o: any) => o.id), ["x1"]);

  const got = await call(api, agent, "POST", "/api/ontology/query", { op: "get", type: "Message", id: "m1" });
  assert.equal(got.status, 200);
  assert.equal(got.body.object.id, "m1");
  assert.equal(Object.hasOwn(got.body.object, "snippet"), false);

  const hidden = await call(api, outsider, "POST", "/api/ontology/query", { op: "get", type: "Message", id: "m1" });
  assert.equal(hidden.status, 404);
  const missing = await call(api, admin, "POST", "/api/ontology/query", { op: "get", type: "Message", id: "nope" });
  assert.equal(missing.status, 404);
});

test("api: query neighbours, traverse and paths respect links, limits and hidden rows", async () => {
  const { api } = setup();
  const neighbours = await call(api, admin, "POST", "/api/ontology/query", {
    op: "neighbours",
    type: "Message",
    id: "m1",
    linkTypes: ["Message-from-Contact", "Message-has-Label"],
    direction: "out",
  });
  assert.equal(neighbours.status, 200);
  assert.deepEqual(
    neighbours.body.neighbours.map((n: any) => `${n.linkType}:${n.type}:${n.id}`).sort(),
    ["Message-from-Contact:Contact:carol@example.test", "Message-has-Label:Label:l1"],
  );

  // An agent cannot see Contacts, so that neighbour is dropped rather than leaked.
  const agentNeighbours = await call(api, agent, "POST", "/api/ontology/query", {
    op: "neighbours",
    type: "Message",
    id: "m1",
    linkTypes: ["Message-from-Contact", "Message-has-Label"],
    direction: "out",
  });
  assert.equal(agentNeighbours.status, 200);
  assert.deepEqual(agentNeighbours.body.neighbours.map((n: any) => n.id), ["l1"]);

  const traverse = await call(api, admin, "POST", "/api/ontology/query", { op: "traverse", type: "Mailbox", id: "mb1", maxDepth: 2 });
  assert.equal(traverse.status, 200);
  assert.equal(traverse.body.truncated, false);
  const depth1 = traverse.body.nodes.filter((n: any) => n.depth === 1).map((n: any) => `${n.type}:${n.id}`);
  assert.deepEqual(depth1, ["Label:l1"]);
  const depth2 = traverse.body.nodes.filter((n: any) => n.depth === 2).map((n: any) => `${n.type}:${n.id}`).sort();
  assert.deepEqual(depth2, ["Message:m1"]);
  assert.equal((await call(api, admin, "POST", "/api/ontology/query", { op: "traverse", type: "Mailbox", id: "mb1", maxDepth: 0 })).status, 400);
  assert.equal((await call(api, admin, "POST", "/api/ontology/query", { op: "traverse", type: "Mailbox", id: "mb1", direction: "sideways" })).status, 400);
  assert.equal((await call(api, admin, "POST", "/api/ontology/query", { op: "traverse", type: "Mailbox", id: "mb1", linkTypes: ["No-Such-Link"] })).status, 400);
  // Outsider cannot start a traversal from a mailbox they do not own.
  assert.equal((await call(api, outsider, "POST", "/api/ontology/query", { op: "traverse", type: "Mailbox", id: "mb1" })).status, 400);

  const paths = await call(api, admin, "POST", "/api/ontology/query", { op: "paths", from: { type: "Mailbox", id: "mb1" }, to: { type: "Message", id: "m1" } });
  assert.equal(paths.status, 200);
  assert.equal(paths.body.paths.length, 1);
  assert.deepEqual(
    paths.body.paths[0].map((h: any) => `${h.linkType}:${h.direction}:${h.type}:${h.id}`),
    ["Mailbox-has-Label:out:Label:l1", "Message-has-Label:in:Message:m1"],
  );
  assert.equal((await call(api, admin, "POST", "/api/ontology/query", { op: "paths", from: { type: "Mailbox", id: "mb1" }, to: "m1" })).status, 400);
});

test("api: query aggregate computes governed metrics with group-by and policy", async () => {
  const { api } = setup();
  const all = await call(api, admin, "POST", "/api/ontology/query", { op: "aggregate", type: "Mailbox", metric: "unread_count", groupBy: "mailboxId" });
  assert.equal(all.status, 200);
  assert.equal(all.body.metric, "unread_count");
  assert.equal(all.body.baseType, "Message");
  assert.deepEqual(
    (all.body.groups as any[]).map((g) => [g.key, g.value]).sort(),
    [["mb1", 3], ["mb2", 1]],
  );

  // An agent's metric is computed only over rows it may see: mb2 disappears entirely.
  const scoped = await call(api, agent, "POST", "/api/ontology/query", { op: "aggregate", type: "Mailbox", metric: "unread_count", groupBy: "mailboxId" });
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.body.groups, [{ key: "mb1", value: 3, count: 4 }]);

  const total = await call(api, owner, "POST", "/api/ontology/query", { op: "aggregate", type: "Mailbox", metric: "unread_count" });
  assert.equal(total.status, 200);
  assert.equal(total.body.value, 3);

  const groupedBySnippet = await call(api, agent, "POST", "/api/ontology/query", { op: "aggregate", type: "Mailbox", metric: "unread_count", groupBy: "snippet" });
  assert.equal(groupedBySnippet.status, 400);
  assert.match(groupedBySnippet.body.message, /Not permitted/);
  const unknown = await call(api, admin, "POST", "/api/ontology/query", { op: "aggregate", type: "Mailbox", metric: "made_up" });
  assert.equal(unknown.status, 400);
  assert.equal((await call(api, admin, "POST", "/api/ontology/query", { op: "aggregate", type: "Mailbox", metric: "unread_count", where: [] })).status, 400);
});

test("api: query impact returns downstream lineage for an object or a field", async () => {
  const { api } = setup();
  const field = await call(api, owner, "POST", "/api/ontology/query", { op: "impact", type: "Message", id: "m1", field: "receivedAt" });
  assert.equal(field.status, 200);
  assert.deepEqual(
    field.body.impact.map((e: any) => `${e.depth}:${e.node.type}:${e.node.id}:${e.via.join(",")}`),
    ["1:Metric:response_time:e1", "2:Agent:triage:e1,e2"],
  );

  const object = await call(api, owner, "POST", "/api/ontology/query", { op: "impact", type: "Message", id: "m1" });
  assert.equal(object.status, 200);
  assert.deepEqual(
    object.body.impact.map((e: any) => `${e.depth}:${e.node.type}:${e.node.id}`).sort(),
    ["1:Agent:digest", "1:Metric:response_time", "2:Agent:triage"],
  );

  const none = await call(api, owner, "POST", "/api/ontology/query", { op: "impact", type: "Message", id: "m1", field: "subject" });
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.impact, []);
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", { op: "impact", type: "Message", id: "m1", maxDepth: 0 })).status, 400);
});

test("api: actions validate, deny, dry-run without committing and commit with persistence", async () => {
  const { api, store, audit, persisted } = setup();
  const before = audit.length;

  const dry = await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1", dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.ok, true);
  assert.equal(dry.body.outcome, "dry_run");
  assert.equal(dry.body.dryRun, true);
  assert.deepEqual(dry.body.changes, [
    { kind: "set_property", objectType: "Message", objectId: "m1", property: "unread", before: true, after: false },
  ]);
  assert.equal(store.getObject("Message", "m1")!.unread, true, "dry run did not change the store");
  assert.equal(persisted(), 0);
  assert.equal(audit.length, before + 1, "dry run is audited");

  const committed = await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1" });
  assert.equal(committed.status, 200);
  assert.equal(committed.body.outcome, "committed");
  assert.equal(store.getObject("Message", "m1")!.unread, false);
  assert.equal(persisted(), 1);
  assert.equal(audit.length, before + 2);

  const moved = await call(api, owner, "POST", "/api/ontology/actions", { action: "move_to_folder", objectId: "m1", params: { folder: "archive" } });
  assert.equal(moved.status, 200);
  assert.equal(store.getObject("Message", "m1")!.folder, "archive");
  assert.equal(persisted(), 2);

  const labelled = await call(api, owner, "POST", "/api/ontology/actions", { action: "apply_label", objectId: "m3", labelId: "l1" });
  assert.equal(labelled.status, 200);
  assert.ok(store.listLinks("Message-has-Label").some((l) => l.sourceId === "m3" && l.targetId === "l1"));
  assert.equal(persisted(), 3);

  // RBAC: the agent role may not move messages; the denial is audited and changes nothing.
  const denied = await call(api, agent, "POST", "/api/ontology/actions", { action: "move_to_folder", objectId: "m1", folder: "trash" });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.outcome, "denied");
  assert.equal(store.getObject("Message", "m1")!.folder, "archive");
  assert.equal(persisted(), 3);
  assert.equal(audit.list().at(-1)!.outcome, "denied");

  // ABAC row scope: an owner of another mailbox may not touch m1.
  const crossTenant = await call(api, outsider, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1" });
  assert.equal(crossTenant.status, 403);
  assert.equal(store.getObject("Message", "m1")!.unread, false);

  // ABAC column scope: an agent may apply labels but not move.
  const agentLabel = await call(api, agent, "POST", "/api/ontology/actions", { action: "apply_label", objectId: "m1", labelId: "l1" });
  assert.equal(agentLabel.status, 200);

  // Preconditions: a label from another mailbox, and a quarantined message.
  const wrongLabel = await call(api, agent, "POST", "/api/ontology/actions", { action: "apply_label", objectId: "m3", labelId: "l2" });
  assert.equal(wrongLabel.status, 409);
  assert.equal(wrongLabel.body.outcome, "precondition_failed");
  const quarantined = await call(api, owner, "POST", "/api/ontology/actions", { action: "move_to_folder", objectId: "m5", folder: "inbox" });
  assert.equal(quarantined.status, 409);
  assert.equal(store.getObject("Message", "m5")!.folder, "quarantine");

  // Typed params: enum, required, unknown, and the flat/nested mix.
  assert.equal((await call(api, owner, "POST", "/api/ontology/actions", { action: "move_to_folder", objectId: "m1", folder: "spam" })).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/actions", { action: "apply_label", objectId: "m1" })).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1", params: {}, read: false })).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1", params: [] })).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/actions", { action: "send_mail", objectId: "m1" })).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "missing" })).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1", sneaky: true })).status, 400);

  const verified = audit.verify();
  assert.equal(verified.ok, true);
  assert.equal(audit.list().every((e) => typeof e.hash === "string" && e.hash.length === 64), true);
});

test("api: audit endpoint is admin-only, filterable and reports chain verification", async () => {
  const { api } = setup();
  assert.equal((await call(api, owner, "GET", "/api/ontology/audit")).status, 403);
  assert.equal((await call(api, agent, "GET", "/api/ontology/audit")).status, 403);

  await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m1", dryRun: true });
  await call(api, owner, "POST", "/api/ontology/actions", { action: "mark_read", objectId: "m3" });
  await call(api, agent, "POST", "/api/ontology/actions", { action: "move_to_folder", objectId: "m1", folder: "trash" });

  const res = await call(api, admin, "GET", "/api/ontology/audit");
  assert.equal(res.status, 200);
  assert.equal(res.body.total, 3);
  assert.equal(res.body.verified, true);
  assert.deepEqual(res.body.problems, []);
  assert.deepEqual(res.body.entries.map((e: any) => [e.seq, e.action, e.outcome]), [
    [1, "mark_read", "dry_run"],
    [2, "mark_read", "committed"],
    [3, "move_to_folder", "denied"],
  ]);

  const filtered = await call(api, admin, "GET", "/api/ontology/audit?objectId=m3");
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.total, 1);
  assert.equal(filtered.body.entries[0].objectId, "m3");

  const limited = await call(api, admin, "GET", "/api/ontology/audit?limit=1");
  assert.equal(limited.status, 200);
  assert.equal(limited.body.total, 3);
  assert.deepEqual(limited.body.entries.map((e: any) => e.seq), [3]);

  assert.equal((await call(api, admin, "GET", "/api/ontology/audit?limit=0")).status, 400);
  assert.equal((await call(api, admin, "GET", "/api/ontology/audit?limit=abc")).status, 400);
});

test("runtime: action commit persists snapshot and audit; reload serves the same state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cumulus-ontology-api-"));
  try {
    const env = { ONTOLOGY_DATA_DIR: dir };
    const rt1 = await loadOntologyRuntime(env);
    rt1.store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test", name: "Alice" });
    rt1.store.upsertObject("Label", { id: "l1", mailboxId: "mb1", name: "Work" });
    rt1.store.upsertObject("Message", { id: "m1", threadId: "t1", mailboxId: "mb1", unread: true, folder: "inbox" });
    rt1.store.addLink("Mailbox-has-Label", "mb1", "l1");
    rt1.store.addLink("Message-has-Label", "m1", "l1");

    const principal = principalForUser("mb1", env);
    assert.deepEqual(principal, { id: "user:mb1", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } });

    const dry = await rt1.api.handle(
      new Request("http://localhost/api/ontology/actions", { method: "POST", body: JSON.stringify({ action: "mark_read", objectId: "m1", dryRun: true }) }),
      principal,
    );
    assert.equal(dry.status, 200);
    const committed = await rt1.api.handle(
      new Request("http://localhost/api/ontology/actions", { method: "POST", body: JSON.stringify({ action: "apply_label", objectId: "m1", labelId: "l1", dryRun: false }) }),
      principal,
    );
    assert.equal(committed.status, 200);
    assert.equal((await committed.json()).outcome, "committed");

    // Reload from disk in a fresh runtime: the committed label link and the audit log are there.
    const rt2 = await loadOntologyRuntime(env);
    assert.ok(rt2.store.listLinks("Message-has-Label").some((l) => l.sourceId === "m1" && l.targetId === "l1"));
    assert.equal(rt2.store.getObject("Message", "m1")!.unread, true, "the dry run was not persisted");
    assert.equal(rt2.audit.length, 2);
    assert.equal(rt2.audit.verify().ok, true);

    const search = await rt2.api.handle(
      new Request("http://localhost/api/ontology/query", { method: "POST", body: JSON.stringify({ op: "search", type: "Message", where: { unread: true } }) }),
      principal,
    );
    assert.equal(search.status, 200);
    const found = await search.json();
    assert.equal(found.total, 1);
    assert.equal(found.objects[0].id, "m1");

    // A corrupt snapshot refuses to load instead of serving wrong data.
    await writeFile(rt1.dataPath, "{ not a snapshot", "utf8");
    await assert.rejects(loadOntologyRuntime(env));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runtime: principalForUser grants admin only to listed user ids", () => {
  const env = { ONTOLOGY_ADMIN_USER_IDS: "root, ops " };
  assert.deepEqual(principalForUser("root", env), { id: "user:root", roles: ["admin"] });
  assert.deepEqual(principalForUser("ops", env), { id: "user:ops", roles: ["admin"] });
  assert.deepEqual(principalForUser("alice", env), { id: "user:alice", roles: ["owner"], attributes: { mailboxIds: ["alice"] } });
});

test("runtime: principalForUser maps agent ids to the agent role, admin wins", () => {
  const env = { ONTOLOGY_ADMIN_USER_IDS: "root", ONTOLOGY_AGENT_USER_IDS: "bot, root" };
  assert.deepEqual(principalForUser("bot", env), { id: "user:bot", roles: ["agent"], attributes: { mailboxIds: ["bot"] } });
  assert.deepEqual(principalForUser("root", env), { id: "user:root", roles: ["admin"] });
});

test("api: query provenance returns upstream lineage and validates input", async () => {
  const { api } = setup();
  const res = await call(api, owner, "POST", "/api/ontology/query", { op: "provenance", type: "Agent", id: "triage" });
  assert.equal(res.status, 200);
  const ids = res.body.provenance.map((e: any) => `${e.node.type}:${e.node.id}`);
  assert.ok(ids.includes("Metric:response_time"));
  const limited = await call(api, owner, "POST", "/api/ontology/query", { op: "provenance", type: "Agent", id: "triage", maxDepth: 1 });
  assert.equal(limited.body.provenance.length, 1);
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", { op: "provenance", type: "Agent", id: "triage", maxDepth: 0 })).status, 400);
  assert.equal((await call(api, owner, "POST", "/api/ontology/query", { op: "provenance", type: "Agent" })).status, 400);
});
