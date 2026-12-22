/**
 * Lineage and provenance graph.
 *
 * Nodes are (type, id, field?) triples: upstream sources (e.g. a D1 table), transformations,
 * ontology objects/metrics and downstream consumers (routes, agents). An edge without a field
 * is object-level and carries every field of its source. impactAnalysis() walks everything
 * downstream of a node so a schema or data change can be checked before it ships.
 */

export type LineageEdgeType = "transformation" | "derived-from" | "source-of" | "consumed-by";

export interface LineageNode {
  type: string;
  id: string;
  field?: string;
}

export interface LineageEdge {
  id: string;
  source: LineageNode;
  target: LineageNode;
  edgeType: LineageEdgeType;
  /** ISO timestamp; filled in by addEdge when omitted. */
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface ImpactEntry {
  node: LineageNode;
  /** Number of hops from the node analysed (1 = direct dependant). */
  depth: number;
  /** Edge ids from the analysed node to this one (first path found, breadth-first). */
  via: string[];
}

const EDGE_TYPES: ReadonlySet<string> = new Set(["transformation", "derived-from", "source-of", "consumed-by"]);

const copyEdge = (e: LineageEdge): LineageEdge => ({ ...e, source: { ...e.source }, target: { ...e.target } });

const nodeKey = (n: LineageNode) => `${n.type}\u0000${n.id}\u0000${n.field ?? ""}`;

function checkNode(n: LineageNode | undefined, side: string): void {
  if (!n || typeof n.type !== "string" || !n.type || typeof n.id !== "string" || !n.id) {
    throw new Error(`Lineage edge ${side} needs a non-empty type and id.`);
  }
  if (n.field !== undefined && (typeof n.field !== "string" || !n.field)) {
    throw new Error(`Lineage edge ${side} field must be a non-empty string when given.`);
  }
}

/** True if an edge leaving `edgeSource` carries data from `node`. */
function carries(edgeSource: LineageNode, node: LineageNode): boolean {
  if (edgeSource.type !== node.type || edgeSource.id !== node.id) return false;
  if (node.field === undefined) return true; // the whole object: every edge out of it
  return edgeSource.field === undefined || edgeSource.field === node.field;
}

/** True if an edge arriving at `edgeTarget` feeds `node` (object-level edges feed every field). */
function feeds(edgeTarget: LineageNode, node: LineageNode): boolean {
  if (edgeTarget.type !== node.type || edgeTarget.id !== node.id) return false;
  if (node.field === undefined) return true;
  return edgeTarget.field === undefined || edgeTarget.field === node.field;
}

export class LineageGraph {
  private readonly edges: LineageEdge[] = [];
  private readonly ids = new Set<string>();
  private readonly now: () => Date;

  constructor(opts: { now?: () => Date } = {}) {
    this.now = opts.now ?? (() => new Date());
  }

  addEdge(edge: Omit<LineageEdge, "timestamp"> & { timestamp?: string }): LineageEdge {
    if (!edge.id || typeof edge.id !== "string") throw new Error("Lineage edge needs an id.");
    if (this.ids.has(edge.id)) throw new Error(`Lineage edge '${edge.id}' already exists.`);
    if (!EDGE_TYPES.has(edge.edgeType)) throw new Error(`Unknown lineage edge type '${String(edge.edgeType)}'.`);
    checkNode(edge.source, "source");
    checkNode(edge.target, "target");
    if (nodeKey(edge.source) === nodeKey(edge.target)) throw new Error("Lineage edge cannot point at itself.");
    const stored: LineageEdge = {
      ...edge,
      source: { ...edge.source },
      target: { ...edge.target },
      timestamp: edge.timestamp ?? this.now().toISOString(),
    };
    this.edges.push(stored);
    this.ids.add(stored.id);
    return copyEdge(stored);
  }

  listEdges(): LineageEdge[] {
    return this.edges.map(copyEdge);
  }

  getUpstream(targetType: string, targetId: string, targetField?: string): LineageEdge[] {
    return this.edges.filter(
      (e) =>
        e.target.type === targetType &&
        e.target.id === targetId &&
        (targetField === undefined || e.target.field === targetField),
    ).map(copyEdge);
  }

  getDownstream(sourceType: string, sourceId: string, sourceField?: string): LineageEdge[] {
    return this.edges.filter(
      (e) =>
        e.source.type === sourceType &&
        e.source.id === sourceId &&
        (sourceField === undefined || e.source.field === sourceField),
    ).map(copyEdge);
  }

  /**
   * Everything that depends on `node`, transitively, breadth-first and cycle-safe.
   * For a field, object-level edges out of its object count too (they carry all fields).
   */
  impactAnalysis(node: LineageNode, opts: { maxDepth?: number } = {}): ImpactEntry[] {
    checkNode(node, "query");
    const maxDepth = opts.maxDepth ?? 32;
    const seen = new Set<string>([nodeKey(node)]);
    const result: ImpactEntry[] = [];
    let frontier: ImpactEntry[] = [{ node, depth: 0, via: [] }];
    while (frontier.length && frontier[0].depth < maxDepth) {
      const next: ImpactEntry[] = [];
      for (const cur of frontier) {
        for (const e of this.edges) {
          if (!carries(e.source, cur.node)) continue;
          const k = nodeKey(e.target);
          if (seen.has(k)) continue;
          seen.add(k);
          const entry: ImpactEntry = { node: { ...e.target }, depth: cur.depth + 1, via: [...cur.via, e.id] };
          result.push(entry);
          next.push(entry);
        }
      }
      frontier = next;
    }
    return result;
  }

  /**
   * Provenance: everything `node` is built from, transitively, breadth-first and cycle-safe.
   * Mirror image of impactAnalysis; `via` lists edge ids from the node outwards to the origin.
   */
  provenance(node: LineageNode, opts: { maxDepth?: number } = {}): ImpactEntry[] {
    checkNode(node, "query");
    const maxDepth = opts.maxDepth ?? 32;
    const seen = new Set<string>([nodeKey(node)]);
    const result: ImpactEntry[] = [];
    let frontier: ImpactEntry[] = [{ node, depth: 0, via: [] }];
    while (frontier.length && frontier[0].depth < maxDepth) {
      const next: ImpactEntry[] = [];
      for (const cur of frontier) {
        for (const e of this.edges) {
          if (!feeds(e.target, cur.node)) continue;
          const k = nodeKey(e.source);
          if (seen.has(k)) continue;
          seen.add(k);
          const entry: ImpactEntry = { node: { ...e.source }, depth: cur.depth + 1, via: [...cur.via, e.id] };
          result.push(entry);
          next.push(entry);
        }
      }
      frontier = next;
    }
    return result;
  }
}

export const globalLineageGraph = new LineageGraph();
