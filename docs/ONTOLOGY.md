# Databricks-style Ontology for Cumulus Mail

A governed semantic layer for the Cumulus Mail domain (Databricks Unity Ontology / Palantir-style):
define once how business data connects and how metrics are calculated, so people and AI agents
stop guessing where to look and how to compute answers. Everything here is real code in
`src/lib/ontology/` (TypeScript/Node), with no simulated engine.

## Layout

| File | Role |
| --- | --- |
| `registry.ts` | Object Types, Link Types, Metric Definitions; schema validation; version bumps; the seeded Cumulus Mail domain (`globalOntologyRegistry`). |
| `store.ts` | `OntologyStore`: objects and link instances, validated on every write, cardinality checks, neighbours, cascade delete. |
| `metrics.ts` | `MetricEngine`: one canonical implementation per governed metric (`unread_count`, `response_time`, `delivery_rate`, `bounce_rate`). |
| `lineage.ts` | `LineageGraph`: object- and field-level provenance edges, upstream/downstream, `impactAnalysis`. |
| `policy.ts` | `OntologyPolicy`: RBAC + ABAC row and column rules; `defaultMailPolicy()`; `Principal`. |
| `audit.ts` | `OntologyAuditLog`: append-only, SHA-256 hash-chained audit entries (optional JSON-lines mirror). |
| `actions.ts` | `ActionExecutor`: Action Types (`mark_read`, `move_to_folder`, `apply_label`), typed params, preconditions, dry-run, commit. |
| `query.ts` | `OntologyQueryEngine`: filtered search, get, neighbours, depth-limited traversal, multi-hop paths, metric aggregation — always evaluated for one `Principal`. |
| `persistence.ts` | Checksummed JSON snapshot of store + lineage; atomic save; re-validating load. |
| `api.ts` | Framework-free HTTP/agent surface (`OntologyApi`): routes, tool descriptors, status codes. |
| `runtime.server.ts` | Process-wide wiring for the HTTP routes: load snapshot + audit log, map a signed-in user to a `Principal`, persist after commit. |
| `src/routes/api/ontology/*.ts` | TanStack Start route files mounting `OntologyApi` at `/api/ontology/*`. |

Tests live next to the code (`*.test.ts`) and run with the repo's `npm test`.

## 1. Object Types

An Object Type is declared with `OntologyRegistry.registerObjectType`:

- `name`, `primaryKey` (a string or number property), typed `properties` (`string | number | boolean | datetime | array`; each has `description`, optional `required` / `indexed`), optional `metrics`, `metadata`, `deprecated`, and `schemaVersion`.
- Registering a type that already exists bumps its `schemaVersion` (`existing.schemaVersion + 1`) and records the new version. Version bumps are kept in the registry.
- `validateObject(type, record)` checks the primary key, required properties and property types (`datetime` accepts an ISO string, a `Date` or an epoch number). Unknown extra properties are allowed by the schema check.
- Writes go through `OntologyStore.upsertObject`, which validates first and refuses writes to a deprecated type (`deprecated: true`).

Seeded Object Types: **Mailbox** (pk `id`), **Message** (pk `id`; `threadId`, `mailboxId`, `subject`, `snippet`, `unread`, `receivedAt`, `direction`, `deliveryStatus`, `inReplyTo`, `sentAt`, `folder`), **Thread** (pk `id`), **Attachment** (pk `id`), **Label** (pk `id`), **Contact** (pk `email`), **Domain** (pk `domain`).

## 2. Link Types

`registerLinkType({ name, sourceType, targetType, cardinality, description })` declares a typed, directional relationship. Both ends must be registered Object Types. Cardinality is enforced by the store on `addLink`:

- `many-to-one` / `one-to-one`: a source points at at most one target.
- `one-to-many` / `one-to-one`: a target has at most one source.
- `many-to-many`: both sides may repeat.

Links need existing source and target objects; a duplicate link is refused; `createdAt` is recorded. `deleteObject` removes every link touching the object. `neighbours(type, id, { linkType, direction })` walks out, in or both.

Seeded Link Types: `Message-in-Thread` (Message → Thread, many-to-one), `Message-from-Contact` (Message → Contact, many-to-one), `Message-to-Contact` (Message → Contact, many-to-many), `Message-has-Attachment` (Message → Attachment, one-to-many), `Mailbox-has-Label` (Mailbox → Label, one-to-many), `Message-has-Label` (Message → Label, many-to-many).

## 3. Metric Definitions

Metrics are declared on an Object Type (`metrics: { name: { name, description, canonicalComputation, unit? } }`) and bound to **exactly one** executable implementation in `MetricEngine.register(objectType, metric, { baseType, compute })`. Registering an undeclared metric, a duplicate implementation or an unknown base type is refused. Callers ask for a metric by name; they never write a formula.

`compute(store, objectType, metric, { where?, groupBy?, rowFilter? })` returns `{ metric, objectType, baseType, unit, canonicalComputation, value, count, groups? }`. `where` filters base-object properties (equality or one-of arrays), `groupBy` groups by one base-object property (missing keys last), and a metric with no data returns `null`. The query engine passes a `rowFilter` so only rows the caller may see are counted.

Seeded metrics: `Mailbox.unread_count` (count of unread messages, base `Message`), `Message.response_time` (average seconds between an answered message's `receivedAt` and the reply's `sentAt`), `Message.delivery_rate` and `Message.bounce_rate` (percentages over outbound messages whose status is `delivered` or `bounced`).

## 4. Lineage and Provenance

`LineageGraph` holds edges `{ id, source, target, edgeType, timestamp, metadata? }` where a node is `{ type, id, field? }`. Edge types: `transformation`, `derived-from`, `source-of`, `consumed-by`. Edges are validated (unique id, known type, non-empty nodes, no self-edge) and timestamped when added.

- `getUpstream(type, id, field?)` / `getDownstream(type, id, field?)` return direct edges.
- `impactAnalysis(node, { maxDepth })` walks everything downstream transitively (breadth-first, cycle-safe, default depth 32). An edge without a `field` on its source carries every field of that object, so field-level impact includes object-level edges out of the same object.
- `provenance(node, { maxDepth })` is the mirror image: everything the node is built from, transitively, with `via` listing edge ids from the node out to the origin.

`snapshotOntology` saves the lineage edges with the store; `restoreOntology` replays them.

## 5. Governed Action Types

An Action Type (`ActionTypeDefinition`) is bound to one Object Type and declares:

- `parameters`: typed (`string | number | boolean`) with `required`, `enum`, `maxLength`, `default`, `description`. Unknown parameters are refused.
- `writes`: the columns it may change — properties or `link:<LinkType>`.
- `preconditions`: functions returning a reason string when the action may not run, or `null`.
- `plan(ctx)`: returns the list of changes (`set_property`, `add_link`, `remove_link`); `[]` means nothing to do.

`ActionExecutor.register` checks the name, the bound Object Type, parameter declarations, and that every written column exists (the primary key may not be written; a `link:` must be a Link Type of the bound type).

`ActionExecutor.execute({ action, objectId, params, principal, dryRun })` runs, in order:
1. principal shape → action lookup → `objectId` → typed parameter validation;
2. object lookup;
3. policy (RBAC/ABAC rows and columns — see below);
4. preconditions;
5. `plan()`, then a plan check: it may only touch this object and declared columns, and the resulting record must still validate against the Object Type;
6. `dryRun: true` returns the planned changes **without committing**;
7. commit: links first (they can fail on cardinality), rolled back on failure, then the record.

Every attempt — committed, dry run, denied, invalid, precondition failure or error — appends an audit entry. Result: `{ ok, outcome, dryRun, changes, reasons, audit: { seq, hash } }`.

Seeded actions (none of them sends mail):

| Action | Object | Params | Writes | Preconditions |
| --- | --- | --- | --- | --- |
| `mark_read` | Message | `read?: boolean` (default `true`) | `unread` | — |
| `move_to_folder` | Message | `folder: inbox \| archive \| trash` | `folder` | refuses quarantined messages and outbound messages still queued/sending |
| `apply_label` | Message | `labelId: string` | `link:Message-has-Label` | label must exist and belong to the same mailbox |

`ActionExecutor.descriptors()` returns JSON-schema style tool descriptors (`name`, `description`, `objectType`, `inputSchema` with `objectId`, `dryRun` and the action's parameters) so agents can discover actions.

## 6. Policies (RBAC + ABAC)

`Principal` = `{ id, roles, attributes?: { mailboxIds?: string[] } }`. `OntologyPolicy` is built from role grants:

- `actions`: `"*"` or a list of allowed action names.
- `rowScope`: `"all"` or `"own-mailbox"` (the object's `mailboxId` must be one of the principal's `mailboxIds`; a `Mailbox` row is scoped by its own id).
- `columns`: per Object Type, `read` and `write` column lists (`"*"` or names; links written by actions count as `link:<LinkType>`).

An action is allowed when **one** role grants the action, passes the row scope and may write every column the action changes. Unknown roles grant nothing; an empty role list is denied (deny by default).

Reads are redacted to the union of readable columns (the primary key is kept when anything is readable). Rows the principal cannot see are dropped from search, neighbours, traversal and paths, and are never used as stepping stones. Filtering, sorting or grouping on a column the principal cannot read is refused, so hidden values cannot be inferred through a query. Metric aggregation is computed only over visible rows (`response_time` also ignores answered messages the caller cannot see).

`defaultMailPolicy()`:

- `admin`: every action, every mailbox, every column.
- `owner`: `apply_label`, `move_to_folder`, `mark_read` on their own mailboxes; reads every column of Message, Label, Mailbox, Attachment.
- `agent`: `apply_label`, `mark_read` on their own mailboxes; Message reads exclude `snippet`; Label and Mailbox reads are limited to id/mailboxId/name/email.

## 7. Audit Log

`OntologyAuditLog` is append-only and hash-chained. Each entry stores `seq`, `at`, `actor`, `action`, `objectType`, `objectId`, `params`, `outcome`, `changes`, `reasons`, `prevHash` and `hash`, where `hash = SHA-256(canonicalJson(entry without hash))` and `prevHash` is the previous entry's hash (genesis is 64 zeros). Entries are frozen and handed out as copies; there is no update or delete. `verify()` recomputes the chain and reports edited, removed, reordered or inserted entries.

An optional JSON-lines mirror (`new OntologyAuditLog({ file })`) is appended with mode `0600`; opening an existing file re-verifies the chain and refuses to open a broken one.

## 8. Query Engine

`OntologyQueryEngine({ store, policy, metrics? })` — every method takes the caller's `Principal` first:

- `search(principal, { type, where?, orderBy?, limit?, offset? })` → `{ type, total, objects }`. `where` conditions: scalar equality or `{ eq, ne, in, gt, gte, lt, lte, contains, prefix, exists }` (datetimes compared as dates). `limit` is capped at 500 (default 50), `offset` ≥ 0. Default order is by primary key.
- `get(principal, { type, id })` → redacted object or `null`.
- `neighbours(principal, ref, { linkTypes?, direction? })` → visible neighbours with redacted objects.
- `traverse(principal, start, { maxDepth?, linkTypes?, direction?, limit? })` → breadth-first `{ start, nodes: [{ type, id, depth, object }], truncated }`; `maxDepth` default 2, capped at 6.
- `paths(principal, from, to, { maxDepth?, linkTypes?, maxPaths? })` → every simple path without a repeated object, shortest first, with a truncated flag.
- `aggregate(principal, objectType, metric, { where?, groupBy? })` → governed metric result, policy-scoped.

Errors are `OntologyQueryError` (unknown type/property/operator, unreadable column, bad limits, missing start object, …).

## 9. Persistence

`snapshotOntology(store, lineage?, { now? })` produces a `cumulus-ontology-snapshot` v1 document containing `savedAt`, each object type's `schemaVersion`, all objects, links (with `createdAt`) and lineage edges, plus a SHA-256 `checksum` over the canonical (key-sorted) JSON payload.

- `saveOntologyFile(path, store, lineage?)` writes a temp file in the same directory and renames it into place (mode `0600`), so a crash never leaves a half-written snapshot.
- `loadOntologyFile(path, registry, { required? })` (and `restoreOntology(registry, raw)`) refuse foreign files, unknown versions, a checksum mismatch, a schema newer than the registered code, and any invalid object or link (everything is replayed through the store's validation and cardinality checks). A missing file loads an empty store unless `required` is set.

## 10. HTTP / Agent Surface

Mounted by `src/routes/api/ontology/*.ts`; the same handler (`OntologyApi.handle(request, principal)`) runs behind the routes and in the integration tests. All responses are JSON with `cache-control: no-store`. Every route needs a signed-in session (cookie, or the preview bearer token); there is no unauthenticated read. POST routes also apply the repo's same-site guard.

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/ontology/types` | GET | Object Types (primary key, properties, metrics, `schemaVersion`, `deprecated`) and Link Types (source/target, cardinality). Schema metadata only — no rows. |
| `/api/ontology/tools` | GET | MCP-style tool descriptors: `ontology_search`, `ontology_get`, `ontology_neighbours`, `ontology_traverse`, `ontology_paths`, `ontology_aggregate`, `ontology_impact`, `ontology_provenance`, plus one `ontology_<action>` tool per Action Type (with `action` naming the Action Type). |
| `/api/ontology/query` | POST | `{ op, ... }` for `search`, `get`, `neighbours`, `traverse`, `paths`, `aggregate`, `impact`, `provenance` (upstream trace; same params as `impact`). |
| `/api/ontology/actions` | POST | `{ action, objectId, dryRun?, params? }` or flat `{ action, objectId, dryRun?, ...params }` (the shape of the action tool descriptors). |
| `/api/ontology/audit` | GET | Hash-chained audit entries and chain verification. **Admin role only.** Optional `objectType`, `objectId`, `actor`, `limit` (default 100, max 1000). |

Query examples (bodies of `POST /api/ontology/query`):

```json
{ "op": "search", "type": "Message", "where": { "unread": true, "subject": { "contains": "invoice" } }, "orderBy": { "property": "receivedAt", "direction": "desc" }, "limit": 20 }
{ "op": "neighbours", "type": "Message", "id": "m1", "linkTypes": ["Message-has-Label"], "direction": "out" }
{ "op": "traverse", "type": "Mailbox", "id": "mb1", "maxDepth": 2 }
{ "op": "paths", "from": { "type": "Mailbox", "id": "mb1" }, "to": { "type": "Message", "id": "m1" } }
{ "op": "aggregate", "type": "Mailbox", "metric": "unread_count", "groupBy": "mailboxId" }
{ "op": "impact", "type": "Message", "id": "m1", "field": "receivedAt" }
```

Query responses: `{ op, ...result }` (`search` → `{ op, type, total, objects }`; `get` → `{ op, object }`; `neighbours` → `{ op, object, neighbours }`; `traverse` → `{ op, start, nodes, truncated }`; `paths` → `{ op, from, to, paths, truncated }`; `aggregate` → the metric result; `impact` → `{ op, node, impact }`).

Action responses: the `ActionResult` (`{ ok, outcome, dryRun, changes, reasons, audit }`) with status `200` for `committed`/`dry_run`, `403` for `denied`, `400` for `invalid`, `409` for `precondition_failed`, `500` for `error`.

Other statuses: `400` bad request / invalid JSON / unknown op or bad field, `401` unauthenticated, `403` forbidden (cross-site or non-admin audit), `404` unknown route or object, `405` wrong method (with `allow`), `413` body over 64 KiB, `501` impact when no lineage graph is configured.

### Authentication and principals (`runtime.server.ts`)

`principalForUser(userId)` maps the signed-in user to a `Principal`: a user id listed in `ONTOLOGY_ADMIN_USER_IDS` (comma-separated) becomes `{ roles: ["admin"] }`; anyone else is `{ roles: ["owner"], attributes: { mailboxIds: [userId] } }` — the product's tenant id is the mailbox id, so an owner can only see and act on their own mailbox. A user id listed in `ONTOLOGY_AGENT_USER_IDS` becomes `{ roles: ["agent"], attributes: { mailboxIds: [userId] } }` (agent column policy: no snippets; admin wins if listed in both).

Runtime environment variables:

- `ONTOLOGY_DATA_DIR` (default `<cwd>/.data`) — directory for the snapshot and audit log.
- `ONTOLOGY_DATA_PATH` — snapshot file (default `<dir>/ontology.json`).
- `ONTOLOGY_AUDIT_PATH` — audit JSON-lines file (default `<dir>/ontology-audit.jsonl`).
- `ONTOLOGY_ADMIN_USER_IDS` — comma-separated user ids granted the `admin` role.
- `ONTOLOGY_AGENT_USER_IDS` — comma-separated user ids granted the `agent` role (own mailbox only).

The runtime loads the snapshot and audit log once per process, registers the mail metrics and actions, and saves the snapshot after every committed action. A missing snapshot starts an empty store; a corrupt snapshot or broken audit chain refuses to load (the routes answer `503` rather than serve wrong data).

### MCP endpoint

`POST /api/ontology/mcp` speaks MCP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; `notifications/*` get HTTP 202). `src/lib/ontology/mcp.ts` turns each `tools/call` into the same internal request the REST routes handle, so policy, dry-run (`dryRun: true`), the audit log and persistence are shared. The query `op` is fixed by the tool name. Same-site guard, session auth, 64 KiB cap and batches of at most 20 messages apply. HTTP-level failures set `isError`; the structured JSON result is in `content[0].text`.

## 11. Tests

- `registry.test.ts` — registration, versioning, validation, link-type constraints.
- `ontology.test.ts` — seeded domain, store validation, link cardinality, deprecated types, neighbours, delete cascade, lineage impact.
- `metrics.test.ts` — metric computations, where/group-by, governance refusals.
- `persistence.test.ts` — snapshot round-trip, checksum tamper detection, invalid data refusal, schema version guard, atomic file save/load.
- `actions.test.ts` — registration, descriptors, parameter validation, policy denial, preconditions, dry-run, commit, audit immutability.
- `query.test.ts` — search operators, policy redaction, traversal, paths, aggregation, persistence round-trip.
- `api.test.ts` — integration through `OntologyApi`: auth, routing/methods/body limits, tool descriptors, types, redacted search/get, neighbours/traverse/paths, metric aggregation, lineage impact, action dry-run/commit/denial/preconditions, admin-only audit, and a runtime save/reload round-trip.

## 12. Extending the ontology

- **New Object Type**: call `globalOntologyRegistry.registerObjectType({ name, primaryKey, schemaVersion: 1, properties: { ... } })` in `registry.ts` (or on your own `OntologyRegistry`). Registering an existing name bumps its `schemaVersion`.
- **New Link Type**: `registerLinkType({ name, sourceType, targetType, cardinality, description })` after both Object Types exist.
- **New Metric**: declare it under `metrics` on the Object Type, then `engine.register(objectType, metric, { baseType, compute })` — exactly one implementation. For a mail metric, add it in `registerMailMetrics` (`metrics.ts`).
- **New Action**: define an `ActionTypeDefinition` (parameters, writes, preconditions, plan) and register it with the executor (add it to `mailActionTypes()` for the mail seed). Give the policy role the action name and the columns it writes.
- **New role / policy**: extend the roles passed to `new OntologyPolicy({ ... })` or `defaultMailPolicy()`.
- **Lineage**: add edges with `lineage.addEdge({ id, source: { type, id, field? }, target: { type, id, field? }, edgeType })`; they are saved with the snapshot.
- **New route or tool**: add a case to `OntologyApi.handleQuery` and a descriptor to `QUERY_TOOLS` in `api.ts`; the `/api/ontology/tools` list is generated from it.
- **Loading data**: `store.upsertObject(type, record)` and `store.addLink(linkType, sourceId, targetId)` (or `loadOntologyFile` for a saved snapshot). There is no automatic mail-to-ontology sync yet; tests and callers seed the store explicitly.

## Boundaries

- Actions only change the ontology store; none of them sends mail.
- The ontology store is separate from the mail database; there is no automatic ingestion of live mailboxes yet.
- The HTTP surface is session-authenticated; agent roles are assigned by the caller of `OntologyApi` (the route maps every signed-in user to `owner`, or `admin` when listed).

## Mail sync

`src/lib/ontology/sync.ts` exports `syncMailSnapshot(store, snapshot, lineage?)`. Hand it plain rows (mailboxes, labels, messages with sender, recipients, label ids and attachments) read from the mail database. It upserts Objects, derives Contacts, Domains and Thread message counts, and adds the missing Links. It is idempotent and never sends or changes mail. Rows that fail validation are skipped and listed in the report. With a `LineageGraph` it records `source-table:mail -> <Type>` edges, so `impact` shows what depends on the mail source.

## Live mailbox sync

`POST /api/ontology/sync` (same-site, signed in) reads the caller's own mailbox through
`readMailboxForSession`, maps it with `mailboxToSyncSnapshot` (`mail-adapter.ts`) and runs the
idempotent `syncMailSnapshot`, then saves the snapshot. Message bodies, headers and attachment
bytes are never copied; labels become `<mailboxId>:<name>` Label objects; sent/outbox/drafts are
`outbound`. Only the caller's mailbox is synced, whatever their role. It never sends mail.

### Auto-sync throttle

`SyncThrottle` (`sync-throttle.ts`) limits automatic mailbox syncs to one per mailbox per interval (default 60 s); `release()` allows an immediate retry after a failure. `POST /api/ontology/sync` without parameters is a manual sync and is not throttled. `POST /api/ontology/sync?auto=1` claims the throttle first and answers `{ok:true, skipped:"throttled"}` when the mailbox synced within the last minute; a failed auto sync releases the claim.
