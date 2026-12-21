/**
 * Ontology persistence: JSON snapshot of an OntologyStore (objects + links) and a LineageGraph.
 *
 * - The snapshot records each object type's schemaVersion at save time and a SHA-256 checksum
 *   of the payload; loading refuses a tampered/corrupt file and a schema newer than the code.
 * - Loading replays every object and link through the store, so all registry validation and
 *   cardinality checks run again (a file cannot smuggle in invalid data).
 * - saveOntologyFile writes to a temp file in the same directory and renames it into place,
 *   so a crash mid-write never leaves a half-written snapshot.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { dirname, basename, join, resolve } from "node:path";
import type { OntologyRegistry } from "./registry.ts";
import { OntologyStore, type LinkInstance, type OntologyRecord } from "./store.ts";
import { LineageGraph, type LineageEdge } from "./lineage.ts";

export const ONTOLOGY_SNAPSHOT_FORMAT = "cumulus-ontology-snapshot";
export const ONTOLOGY_SNAPSHOT_VERSION = 1;

export interface OntologySnapshotPayload {
  savedAt: string;
  schemaVersions: Record<string, number>;
  objects: Record<string, OntologyRecord[]>;
  links: LinkInstance[];
  lineage: LineageEdge[];
}

export interface OntologySnapshot {
  format: typeof ONTOLOGY_SNAPSHOT_FORMAT;
  version: number;
  checksum: string;
  payload: OntologySnapshotPayload;
}

export class OntologyPersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OntologyPersistenceError";
  }
}

/** Deterministic JSON (sorted object keys) so the checksum does not depend on key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Shared with the action audit log so both hash the same canonical form. */
export const canonicalJson = canonical;

/** SHA-256 over the canonical JSON of a payload (exported for tooling and tests). */
export const ontologySnapshotChecksum = (payload: OntologySnapshotPayload): string =>
  createHash("sha256").update(canonical(payload)).digest("hex");

export function snapshotOntology(
  store: OntologyStore,
  lineage?: LineageGraph,
  opts: { now?: () => Date } = {},
): OntologySnapshot {
  // fromEntries defines own properties, so a type named "__proto__" is kept instead of mutating the prototype.
  const types = store.objectTypes().sort();
  const objects: Record<string, OntologyRecord[]> = Object.fromEntries(types.map((t) => [t, store.listObjects(t)]));
  const schemaVersions: Record<string, number> = Object.fromEntries(
    types.flatMap((t) => {
      const def = store.registry.getObjectType(t);
      return def ? [[t, def.schemaVersion] as const] : [];
    }),
  );
  const payload: OntologySnapshotPayload = {
    savedAt: (opts.now?.() ?? new Date()).toISOString(),
    schemaVersions,
    objects,
    links: store.listLinks(),
    lineage: lineage?.listEdges() ?? [],
  };
  return { format: ONTOLOGY_SNAPSHOT_FORMAT, version: ONTOLOGY_SNAPSHOT_VERSION, checksum: ontologySnapshotChecksum(payload), payload };
}

function assertSnapshot(raw: unknown): asserts raw is OntologySnapshot {
  const s = raw as Partial<OntologySnapshot> | null;
  if (!s || typeof s !== "object" || s.format !== ONTOLOGY_SNAPSHOT_FORMAT) {
    throw new OntologyPersistenceError("Not an ontology snapshot.");
  }
  if (s.version !== ONTOLOGY_SNAPSHOT_VERSION) {
    throw new OntologyPersistenceError(`Unsupported snapshot version ${String(s.version)}.`);
  }
  const p = s.payload as Partial<OntologySnapshotPayload> | undefined;
  if (
    !p || typeof p !== "object" || typeof p.savedAt !== "string" ||
    !p.schemaVersions || typeof p.schemaVersions !== "object" || Array.isArray(p.schemaVersions) ||
    !p.objects || typeof p.objects !== "object" || Array.isArray(p.objects) ||
    !Array.isArray(p.links) || !Array.isArray(p.lineage)
  ) {
    throw new OntologyPersistenceError("Snapshot payload is malformed.");
  }
  if (typeof s.checksum !== "string" || s.checksum !== ontologySnapshotChecksum(p as OntologySnapshotPayload)) {
    throw new OntologyPersistenceError("Snapshot checksum mismatch: the file is corrupt or was edited.");
  }
}

/**
 * Rebuilds a store (and lineage graph) from a snapshot. Every object and link is re-validated;
 * the first invalid entry aborts the load and nothing partial is returned.
 */
export function restoreOntology(
  registry: OntologyRegistry,
  raw: unknown,
  opts: { now?: () => Date } = {},
): { store: OntologyStore; lineage: LineageGraph; savedAt: string } {
  assertSnapshot(raw);
  const { payload } = raw;
  for (const [type, version] of Object.entries(payload.schemaVersions)) {
    const def = registry.getObjectType(type);
    if (!def) throw new OntologyPersistenceError(`Snapshot uses object type '${type}' which is not registered.`);
    if (typeof version !== "number" || version > def.schemaVersion) {
      throw new OntologyPersistenceError(
        `Snapshot ${type} schema v${String(version)} is newer than the registered v${def.schemaVersion}.`,
      );
    }
  }
  // Every object type must declare its schema version, otherwise the "newer than code" gate above
  // could be bypassed by simply omitting the type from schemaVersions.
  for (const type of Object.keys(payload.objects)) {
    if (!Object.hasOwn(payload.schemaVersions, type)) {
      throw new OntologyPersistenceError(`Snapshot has objects of '${type}' but no schema version for it.`);
    }
  }
  const store = new OntologyStore(registry, opts);
  const lineage = new LineageGraph(opts);
  try {
    for (const [type, records] of Object.entries(payload.objects)) {
      if (!Array.isArray(records)) throw new OntologyPersistenceError(`Objects of '${type}' must be a list.`);
      for (const rec of records) store.upsertObject(type, rec);
    }
    for (const l of payload.links) store.addLink(l.linkType, l.sourceId, l.targetId, { createdAt: l.createdAt });
    for (const e of payload.lineage) lineage.addEdge(e);
  } catch (err) {
    if (err instanceof OntologyPersistenceError) throw err;
    throw new OntologyPersistenceError(`Snapshot rejected: ${(err as Error).message}`);
  }
  return { store, lineage, savedAt: payload.savedAt };
}

const saveQueues = new Map<string, Promise<unknown>>();

/**
 * Atomically writes a snapshot as JSON (temp file + rename in the same directory).
 * Saves to the same path in this process run one at a time (concurrent renames onto one
 * target can fail on Windows), each with its own unique temp file.
 */
export function saveOntologyFile(
  path: string,
  store: OntologyStore,
  lineage?: LineageGraph,
  opts: { now?: () => Date } = {},
): Promise<OntologySnapshot> {
  const key = resolve(path);
  const run = (saveQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(() => writeSnapshotFile(path, store, lineage, opts));
  saveQueues.set(key, run);
  const cleanup = () => { if (saveQueues.get(key) === run) saveQueues.delete(key); };
  run.then(cleanup, cleanup);
  return run;
}

async function writeSnapshotFile(
  path: string,
  store: OntologyStore,
  lineage?: LineageGraph,
  opts: { now?: () => Date } = {},
): Promise<OntologySnapshot> {
  const snap = snapshotOntology(store, lineage, opts);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(snap, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return snap;
}

/** Loads a snapshot written by saveOntologyFile. Missing file -> empty store unless `required`. */
export async function loadOntologyFile(
  path: string,
  registry: OntologyRegistry,
  opts: { now?: () => Date; required?: boolean } = {},
): Promise<{ store: OntologyStore; lineage: LineageGraph; savedAt: string | null }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !opts.required) {
      return { store: new OntologyStore(registry, opts), lineage: new LineageGraph(opts), savedAt: null };
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new OntologyPersistenceError(`Snapshot ${path} is not valid JSON.`);
  }
  return restoreOntology(registry, raw, opts);
}
