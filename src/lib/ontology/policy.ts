/**
 * RBAC + ABAC policy for ontology actions and reads.
 *
 * A principal holds roles (RBAC) and attributes (ABAC; here the mailboxes it may touch).
 * A role grant names the actions it allows, its row scope ("all" or only objects whose
 * mailboxId is one of the principal's mailboxIds) and, per Object Type, the columns it may read
 * and write. Links written by an action count as the column "link:<LinkType>".
 * An action is allowed when ONE role grants the action, passes the row scope and may write
 * every column the action changes. Reads are redacted to the union of readable columns; the
 * primary key is always kept. Unknown roles grant nothing (deny by default).
 */
import type { OntologyRegistry } from "./registry.ts";
import type { OntologyRecord } from "./store.ts";

export interface Principal {
  id: string;
  roles: string[];
  attributes?: { mailboxIds?: string[] };
}

export type ColumnList = "*" | readonly string[];

export interface RoleGrant {
  actions: "*" | readonly string[];
  rowScope: "all" | "own-mailbox";
  columns: Record<string, { read?: ColumnList; write?: ColumnList }>;
}

export interface PolicyDecision {
  allowed: boolean;
  reasons: string[];
}

const includes = (list: ColumnList | undefined, item: string) =>
  list === "*" || (Array.isArray(list) && list.includes(item));

export class OntologyPolicy {
  private readonly roles: Record<string, RoleGrant>;

  constructor(roles: Record<string, RoleGrant>) {
    this.roles = roles;
  }

  /** Own-property lookup so role names like "constructor" or "__proto__" never resolve to Object.prototype members. */
  private grantFor(roleName: string): RoleGrant | undefined {
    return Object.hasOwn(this.roles, roleName) ? this.roles[roleName] : undefined;
  }

  roleNames(): string[] {
    return Object.keys(this.roles);
  }

  private rowAllowed(grant: RoleGrant, principal: Principal, object: OntologyRecord, objectType?: string): string | null {
    if (grant.rowScope === "all") return null;
    // A Mailbox row is scoped by its own primary key; everything else by its mailboxId column.
    const mailboxId = objectType === "Mailbox" && object.mailboxId === undefined ? object.id : object.mailboxId;
    if (typeof mailboxId !== "string") return "row scope own-mailbox needs an object with a mailboxId";
    // Array.isArray: a malformed string/object attribute must not substring-match (e.g. "mb10" matching "mb1").
    const owned = principal.attributes?.mailboxIds;
    return Array.isArray(owned) && owned.includes(mailboxId)
      ? null
      : `mailbox '${mailboxId}' is not one of the principal's mailboxes`;
  }

  checkAction(principal: Principal, action: string, objectType: string, object: OntologyRecord, writes: readonly string[]): PolicyDecision {
    const reasons: string[] = [];
    if (principal.roles.length === 0) return { allowed: false, reasons: ["principal has no roles"] };
    for (const roleName of principal.roles) {
      const grant = this.grantFor(roleName);
      if (!grant) {
        reasons.push(`role '${roleName}' is not defined`);
        continue;
      }
      if (!includes(grant.actions, action)) {
        reasons.push(`role '${roleName}' does not grant action '${action}'`);
        continue;
      }
      const row = this.rowAllowed(grant, principal, object, objectType);
      if (row) {
        reasons.push(`role '${roleName}': ${row}`);
        continue;
      }
      const writable = grant.columns[objectType]?.write;
      const denied = writes.filter((c) => !includes(writable, c));
      if (denied.length) {
        reasons.push(`role '${roleName}' may not write ${objectType}.${denied.join(", ")}`);
        continue;
      }
      return { allowed: true, reasons: [] };
    }
    return { allowed: false, reasons };
  }

  /** Columns of a type the principal may read on this row (primary key always included). */
  readableColumns(principal: Principal, registry: OntologyRegistry, objectType: string, object: OntologyRecord): Set<string> {
    const def = registry.getObjectType(objectType);
    const cols = new Set<string>();
    if (!def) return cols;
    for (const roleName of principal.roles) {
      const grant = this.grantFor(roleName);
      if (!grant || this.rowAllowed(grant, principal, object, objectType)) continue;
      const readable = grant.columns[objectType]?.read;
      for (const p of Object.keys(def.properties)) if (includes(readable, p)) cols.add(p);
    }
    if (cols.size > 0) cols.add(def.primaryKey);
    return cols;
  }

  /** The record with unreadable columns removed, or null when the row itself is not visible. */
  redact(principal: Principal, registry: OntologyRegistry, objectType: string, object: OntologyRecord): OntologyRecord | null {
    const cols = this.readableColumns(principal, registry, objectType, object);
    if (cols.size === 0) return null;
    return Object.fromEntries(Object.entries(object).filter(([k]) => cols.has(k)));
  }
}

const MESSAGE_AGENT_READ = ["id", "threadId", "mailboxId", "subject", "unread", "receivedAt", "folder", "direction", "deliveryStatus", "inReplyTo", "sentAt"] as const;

/**
 * Default Cumulus Mail policy.
 * - admin: everything, every mailbox.
 * - owner: all mail actions on their own mailboxes; reads every column there.
 * - agent: AI agents; mark_read and apply_label only, own mailboxes only, no message snippets.
 */
export function defaultMailPolicy(): OntologyPolicy {
  return new OntologyPolicy({
    admin: { actions: "*", rowScope: "all", columns: new Proxy({}, { get: () => ({ read: "*", write: "*" }) }) },
    owner: {
      actions: ["apply_label", "move_to_folder", "mark_read"],
      rowScope: "own-mailbox",
      columns: {
        Message: { read: "*", write: ["unread", "folder", "link:Message-has-Label"] },
        Label: { read: "*" },
        Mailbox: { read: "*" },
        Attachment: { read: "*" },
      },
    },
    agent: {
      actions: ["apply_label", "mark_read"],
      rowScope: "own-mailbox",
      columns: {
        Message: { read: MESSAGE_AGENT_READ, write: ["unread", "link:Message-has-Label"] },
        Label: { read: ["id", "mailboxId", "name"] },
        Mailbox: { read: ["id", "email", "name"] },
      },
    },
  });
}
