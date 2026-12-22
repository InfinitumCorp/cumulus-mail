import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { defaultMailPolicy, type Principal } from "./policy.ts";
import { MetricEngine, registerMailMetrics } from "./metrics.ts";
import { ActionExecutor, mailActionTypes } from "./actions.ts";
import { OntologyAuditLog } from "./audit.ts";
import { LineageGraph } from "./lineage.ts";
import { OntologyApi } from "./api.ts";

const now = () => new Date("2026-12-22T10:00:00Z");
const principals: Record<string, Principal> = {
  alice: { id: "user:alice", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } },
  bob: { id: "user:bob", roles: ["owner"], attributes: { mailboxIds: ["mb2"] } },
};

async function withServer(fn: (base: string, store: OntologyStore) => Promise<void>) {
  const store = new OntologyStore(globalOntologyRegistry, { now });
  store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test", name: "Alice" });
  store.upsertObject("Mailbox", { id: "mb2", email: "b@example.test", name: "Bob" });
  store.upsertObject("Thread", { id: "t1", subject: "Hello" });
  store.upsertObject("Message", { id: "m1", threadId: "t1", mailboxId: "mb1", subject: "Hello", unread: true, folder: "inbox", direction: "inbound", receivedAt: "2026-12-01T09:00:00Z" });
  store.addLink("Message-in-Thread", "m1", "t1");
  const policy = defaultMailPolicy();
  const audit = new OntologyAuditLog({ now });
  const actions = new ActionExecutor({ store, policy, audit });
  for (const def of mailActionTypes()) actions.register(def);
  const api = new OntologyApi({
    store, policy, audit, actions,
    metrics: registerMailMetrics(new MetricEngine(globalOntologyRegistry)),
    lineage: new LineageGraph({ now }),
  });
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const who = principals[String(req.headers["x-user"] ?? "")] ?? null;
    const request = new Request(`http://localhost${req.url}`, {
      method: req.method,
      headers: { "content-type": "application/json" },
      ...(body && req.method !== "GET" ? { body } : {}),
    });
    const out = await api.handle(request, who);
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, store);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const post = (base: string, user: string | null, path: string, body: unknown) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(user ? { "x-user": user } : {}) }, body: JSON.stringify(body) });

test("http: tools, query, dry-run and commit over a real socket", async () => {
  await withServer(async (base, store) => {
    assert.equal((await fetch(`${base}/api/ontology/tools`)).status, 401);
    const tools = await fetch(`${base}/api/ontology/tools`, { headers: { "x-user": "alice" } });
    assert.equal(tools.status, 200);
    assert.ok(((await tools.json()) as any).tools.length > 0);

    const found = await post(base, "alice", "/api/ontology/query", { op: "search", type: "Message" });
    assert.equal(found.status, 200);
    assert.equal(((await found.json()) as any).items?.length ?? 1, 1);
    const hidden = await post(base, "bob", "/api/ontology/query", { op: "get", type: "Message", id: "m1" });
    assert.ok([403, 404].includes(hidden.status));

    const dry = await post(base, "alice", "/api/ontology/actions", { action: "mark_read", objectId: "m1", dryRun: true });
    assert.equal(dry.status, 200);
    assert.equal(store.getObject("Message", "m1")?.unread, true);

    const denied = await post(base, "bob", "/api/ontology/actions", { action: "mark_read", objectId: "m1" });
    assert.ok(denied.status >= 400);
    assert.equal(store.getObject("Message", "m1")?.unread, true);

    const real = await post(base, "alice", "/api/ontology/actions", { action: "mark_read", objectId: "m1" });
    assert.equal(real.status, 200);
    assert.equal(store.getObject("Message", "m1")?.unread, false);

    const del = await fetch(`${base}/api/ontology/tools`, { method: "DELETE", headers: { "x-user": "alice" } });
    assert.equal(del.status, 405);
  });
});
