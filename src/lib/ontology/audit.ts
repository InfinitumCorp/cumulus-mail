/**
 * Append-only, hash-chained audit log for ontology actions.
 *
 * Every entry stores the SHA-256 of the previous entry (`prevHash`) and its own hash over the
 * canonical JSON of all its other fields. Entries are frozen and handed out as copies, there is
 * no update or delete, and verify() recomputes the whole chain, so an edited, removed, reordered
 * or inserted entry is detected. Optionally mirrored to a JSON-lines file (append only).
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { canonicalJson } from "./persistence.ts";

export const AUDIT_GENESIS_HASH = "0".repeat(64);

export type AuditOutcome = "committed" | "dry_run" | "denied" | "invalid" | "precondition_failed" | "error";

export interface AuditChange {
  kind: "set_property" | "add_link" | "remove_link";
  objectType: string;
  objectId: string;
  property?: string;
  before?: unknown;
  after?: unknown;
  linkType?: string;
  targetId?: string;
}

export interface AuditEntryInput {
  actor: string;
  action: string;
  objectType: string;
  objectId: string;
  params: Record<string, unknown>;
  outcome: AuditOutcome;
  changes: AuditChange[];
  reasons?: string[];
}

export interface AuditEntry extends AuditEntryInput {
  seq: number;
  at: string;
  reasons: string[];
  prevHash: string;
  hash: string;
}

export class AuditChainError extends Error {
  readonly seq: number;
  constructor(seq: number, message: string) {
    super(`audit entry ${seq}: ${message}`);
    this.name = "AuditChainError";
    this.seq = seq;
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function auditEntryHash(entry: Omit<AuditEntry, "hash">): string {
  return sha256(canonicalJson(entry));
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Checks a list of entries as a chain; returns the problems found (empty when intact). */
export function verifyAuditChain(entries: readonly AuditEntry[]): string[] {
  const problems: string[] = [];
  let prev = AUDIT_GENESIS_HASH;
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) problems.push(`entry ${i + 1}: seq is ${e.seq}`);
    if (e.prevHash !== prev) problems.push(`entry ${i + 1}: prevHash does not match the previous entry`);
    const { hash, ...rest } = e;
    if (auditEntryHash(rest) !== hash) problems.push(`entry ${i + 1}: hash does not match its contents`);
    prev = hash;
  });
  return problems;
}

export class OntologyAuditLog {
  private readonly entries: AuditEntry[] = [];
  private readonly now: () => Date;
  private readonly file?: string;

  /**
   * @param opts.file JSON-lines file to mirror to. Existing entries are loaded and verified first;
   *   a broken chain refuses to open rather than appending to it.
   */
  constructor(opts: { now?: () => Date; file?: string } = {}) {
    this.now = opts.now ?? (() => new Date());
    this.file = opts.file;
    if (this.file && existsSync(this.file)) {
      const lines = readFileSync(this.file, "utf8").split("\n").filter((l) => l.trim() !== "");
      const loaded: AuditEntry[] = lines.map((l, i) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(l);
        } catch {
          throw new AuditChainError(i + 1, "line is not valid JSON");
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new AuditChainError(i + 1, "line is not a JSON object");
        }
        return parsed as AuditEntry;
      });
      const problems = verifyAuditChain(loaded);
      if (problems.length) throw new AuditChainError(Number(/^entry (\d+)/.exec(problems[0])?.[1] ?? 0), `existing log is broken: ${problems.join("; ")}`);
      for (const e of loaded) this.entries.push(deepFreeze(e));
    }
  }

  get length(): number {
    return this.entries.length;
  }

  get headHash(): string {
    return this.entries.at(-1)?.hash ?? AUDIT_GENESIS_HASH;
  }

  append(input: AuditEntryInput): AuditEntry {
    const body: Omit<AuditEntry, "hash"> = {
      ...clone(input),
      reasons: clone(input.reasons ?? []),
      seq: this.entries.length + 1,
      at: this.now().toISOString(),
      prevHash: this.headHash,
    };
    const entry: AuditEntry = { ...body, hash: auditEntryHash(body) };
    if (this.file) appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    this.entries.push(deepFreeze(entry));
    return clone(entry);
  }

  /** Copies of the entries; changing them does not change the log. */
  list(filter: { objectType?: string; objectId?: string; actor?: string } = {}): AuditEntry[] {
    return this.entries
      .filter((e) => (filter.objectType === undefined || e.objectType === filter.objectType)
        && (filter.objectId === undefined || e.objectId === filter.objectId)
        && (filter.actor === undefined || e.actor === filter.actor))
      .map(clone);
  }

  verify(): { ok: boolean; problems: string[] } {
    const problems = verifyAuditChain(this.entries);
    return { ok: problems.length === 0, problems };
  }
}
