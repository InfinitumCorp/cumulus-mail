/**
 * Ontology object and link store.
 *
 * Holds object instances (validated against their registered Object Type on every write) and
 * link instances (checked against the Link Type's source/target types and cardinality).
 * Persistence and the query engine build on this; it keeps no global state.
 */
import type { OntologyRegistry, LinkTypeDefinition } from "./registry.ts";

export type OntologyRecord = Record<string, unknown>;

export interface LinkInstance {
  linkType: string;
  sourceId: string;
  targetId: string;
  createdAt: string;
}

export type Direction = "out" | "in" | "both";

export interface Neighbour {
  linkType: string;
  direction: "out" | "in";
  type: string;
  id: string;
  object: OntologyRecord;
}

export class OntologyValidationError extends Error {
  readonly errors: string[];
  constructor(message: string, errors: string[] = [message]) {
    super(message);
    this.name = "OntologyValidationError";
    this.errors = errors;
  }
}

const key = (type: string, id: string) => `${type}\u0000${id}`;

/** Deep copy so callers can never mutate stored records through nested arrays/objects. */
const cloneRecord = (r: OntologyRecord): OntologyRecord => structuredClone(r);

export class OntologyStore {
  readonly registry: OntologyRegistry;
  private readonly now: () => Date;
  private readonly objects = new Map<string, Map<string, OntologyRecord>>();
  private readonly links: LinkInstance[] = [];

  constructor(registry: OntologyRegistry, opts: { now?: () => Date } = {}) {
    this.registry = registry;
    this.now = opts.now ?? (() => new Date());
  }

  /** Inserts or replaces an object; the record must satisfy its Object Type. Returns the primary key. */
  upsertObject(type: string, record: OntologyRecord): string {
    const def = this.registry.getObjectType(type);
    if (!def) throw new OntologyValidationError(`Object type '${type}' not registered.`);
    if (def.deprecated) throw new OntologyValidationError(`Object type '${type}' is deprecated; writes are refused.`);
    const result = this.registry.validateObject(type, record);
    if (!result.valid) throw new OntologyValidationError(`Invalid ${type}: ${result.errors.join(" ")}`, result.errors);
    const id = record[def.primaryKey];
    if (typeof id !== "string" && typeof id !== "number") {
      throw new OntologyValidationError(`Primary key '${def.primaryKey}' of ${type} must be a string or number.`);
    }
    const pk = String(id);
    let bucket = this.objects.get(type);
    if (!bucket) this.objects.set(type, (bucket = new Map()));
    bucket.set(pk, cloneRecord(record));
    return pk;
  }

  getObject(type: string, id: string): OntologyRecord | undefined {
    const rec = this.objects.get(type)?.get(id);
    return rec ? cloneRecord(rec) : undefined;
  }

  /** Object type names that currently hold at least one object. */
  objectTypes(): string[] {
    return [...this.objects.entries()].filter(([, b]) => b.size > 0).map(([t]) => t);
  }

  listObjects(type: string): OntologyRecord[] {
    return [...(this.objects.get(type)?.values() ?? [])].map(cloneRecord);
  }

  /** Deletes an object and every link that touches it. Returns false if it did not exist. */
  deleteObject(type: string, id: string): boolean {
    const bucket = this.objects.get(type);
    if (!bucket?.delete(id)) return false;
    for (let i = this.links.length - 1; i >= 0; i--) {
      const l = this.links[i];
      const def = this.registry.getLinkType(l.linkType);
      if (!def) continue;
      if ((def.sourceType === type && l.sourceId === id) || (def.targetType === type && l.targetId === id)) {
        this.links.splice(i, 1);
      }
    }
    return true;
  }

  private linkDef(linkType: string): LinkTypeDefinition {
    const def = this.registry.getLinkType(linkType);
    if (!def) throw new OntologyValidationError(`Link type '${linkType}' not registered.`);
    return def;
  }

  /** Adds a link; both ends must exist and the Link Type's cardinality must still hold. */
  addLink(linkType: string, sourceId: string, targetId: string, opts: { createdAt?: string } = {}): LinkInstance {
    const def = this.linkDef(linkType);
    if (opts.createdAt !== undefined && Number.isNaN(Date.parse(opts.createdAt))) {
      throw new OntologyValidationError(`${linkType}: createdAt '${opts.createdAt}' is not a valid timestamp.`);
    }
    if (!this.objects.get(def.sourceType)?.has(sourceId)) {
      throw new OntologyValidationError(`${linkType}: source ${def.sourceType} '${sourceId}' does not exist.`);
    }
    if (!this.objects.get(def.targetType)?.has(targetId)) {
      throw new OntologyValidationError(`${linkType}: target ${def.targetType} '${targetId}' does not exist.`);
    }
    const same = this.links.filter((l) => l.linkType === linkType);
    if (same.some((l) => l.sourceId === sourceId && l.targetId === targetId)) {
      throw new OntologyValidationError(`${linkType}: link '${sourceId}' -> '${targetId}' already exists.`);
    }
    // many-to-one / one-to-one: a source points at most at one target.
    if ((def.cardinality === "many-to-one" || def.cardinality === "one-to-one") && same.some((l) => l.sourceId === sourceId)) {
      throw new OntologyValidationError(`${linkType} is ${def.cardinality}: ${def.sourceType} '${sourceId}' already has a ${def.targetType}.`);
    }
    // one-to-many / one-to-one: a target has at most one source.
    if ((def.cardinality === "one-to-many" || def.cardinality === "one-to-one") && same.some((l) => l.targetId === targetId)) {
      throw new OntologyValidationError(`${linkType} is ${def.cardinality}: ${def.targetType} '${targetId}' already has a ${def.sourceType}.`);
    }
    const link: LinkInstance = { linkType, sourceId, targetId, createdAt: opts.createdAt ?? this.now().toISOString() };
    this.links.push(link);
    return { ...link };
  }

  removeLink(linkType: string, sourceId: string, targetId: string): boolean {
    const i = this.links.findIndex((l) => l.linkType === linkType && l.sourceId === sourceId && l.targetId === targetId);
    if (i < 0) return false;
    this.links.splice(i, 1);
    return true;
  }

  listLinks(linkType?: string): LinkInstance[] {
    return this.links.filter((l) => linkType === undefined || l.linkType === linkType).map((l) => ({ ...l }));
  }

  /** Objects one link away from (type, id), optionally limited to one link type and direction. */
  neighbours(type: string, id: string, opts: { linkType?: string; direction?: Direction } = {}): Neighbour[] {
    const direction = opts.direction ?? "both";
    const out: Neighbour[] = [];
    const seen = new Set<string>();
    for (const l of this.links) {
      if (opts.linkType !== undefined && l.linkType !== opts.linkType) continue;
      const def = this.registry.getLinkType(l.linkType);
      if (!def) continue;
      const hits: Array<[ "out" | "in", string, string ]> = [];
      if (direction !== "in" && def.sourceType === type && l.sourceId === id) hits.push(["out", def.targetType, l.targetId]);
      if (direction !== "out" && def.targetType === type && l.targetId === id) hits.push(["in", def.sourceType, l.sourceId]);
      for (const [dir, nType, nId] of hits) {
        const k = `${l.linkType}\u0000${dir}\u0000${key(nType, nId)}`;
        const object = this.objects.get(nType)?.get(nId);
        if (seen.has(k) || !object) continue;
        seen.add(k);
        out.push({ linkType: l.linkType, direction: dir, type: nType, id: nId, object: cloneRecord(object) });
      }
    }
    return out;
  }
}
