/**
 * Governed Action Types.
 *
 * An Action Type is bound to one Object Type, declares typed parameters and the columns it may
 * write, has precondition checks, and plans its change as a list of AuditChange records.
 * ActionExecutor.execute() runs: action lookup -> parameter validation -> object lookup ->
 * policy (RBAC/ABAC row + column) -> preconditions -> plan -> schema validation of the result
 * -> commit (or, with dryRun, return the plan without committing). Every attempt, including
 * denials and dry runs, is written to the hash-chained audit log.
 *
 * Actions only change the ontology store. None of them sends mail.
 */
import type { AuditChange, AuditEntry, AuditOutcome, OntologyAuditLog } from "./audit.ts";
import type { OntologyPolicy, Principal } from "./policy.ts";
import type { OntologyRecord, OntologyStore } from "./store.ts";

export interface ActionParameter {
  type: "string" | "number" | "boolean";
  description: string;
  required?: boolean;
  enum?: readonly string[];
  maxLength?: number;
  default?: string | number | boolean;
}

export interface ActionContext {
  store: OntologyStore;
  objectType: string;
  objectId: string;
  object: OntologyRecord;
  params: Record<string, unknown>;
  principal: Principal;
}

export interface ActionTypeDefinition {
  name: string;
  description: string;
  objectType: string;
  parameters: Record<string, ActionParameter>;
  /** Columns (properties, or "link:<LinkType>") this action may change; checked by the policy. */
  writes: readonly string[];
  /** Each returns a reason when the action may not run, or null. */
  preconditions?: ReadonlyArray<(ctx: ActionContext) => string | null>;
  /** The changes to make; [] means nothing to do. */
  plan(ctx: ActionContext): AuditChange[];
}

export interface ActionRequest {
  action: string;
  objectId: string;
  params?: Record<string, unknown>;
  principal: Principal;
  dryRun?: boolean;
}

export interface ActionResult {
  ok: boolean;
  outcome: AuditOutcome;
  dryRun: boolean;
  changes: AuditChange[];
  reasons: string[];
  audit: Pick<AuditEntry, "seq" | "hash">;
}

/** JSON-schema style descriptor so agents (MCP tools, HTTP clients) can discover actions. */
export interface ActionToolDescriptor {
  name: string;
  description: string;
  objectType: string;
  inputSchema: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: false;
  };
}

const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export class ActionExecutor {
  private readonly store: OntologyStore;
  private readonly policy: OntologyPolicy;
  private readonly audit: OntologyAuditLog;
  private readonly actions = new Map<string, ActionTypeDefinition>();

  constructor(opts: { store: OntologyStore; policy: OntologyPolicy; audit: OntologyAuditLog }) {
    this.store = opts.store;
    this.policy = opts.policy;
    this.audit = opts.audit;
  }

  register(def: ActionTypeDefinition): void {
    const reg = this.store.registry;
    if (!def.name || !PARAM_NAME.test(def.name)) throw new Error(`Action name '${def.name}' is invalid.`);
    if (this.actions.has(def.name)) throw new Error(`Action '${def.name}' is already registered.`);
    const type = reg.getObjectType(def.objectType);
    if (!type) throw new Error(`Action '${def.name}': object type '${def.objectType}' is not registered.`);
    for (const [name, p] of Object.entries(def.parameters)) {
      if (!PARAM_NAME.test(name)) throw new Error(`Action '${def.name}': parameter name '${name}' is invalid.`);
      if (p.enum && p.type !== "string") throw new Error(`Action '${def.name}': enum only applies to string parameters.`);
    }
    for (const col of def.writes) {
      if (col.startsWith("link:")) {
        const link = reg.getLinkType(col.slice(5));
        if (!link || (link.sourceType !== def.objectType && link.targetType !== def.objectType)) {
          throw new Error(`Action '${def.name}': '${col}' is not a link type of ${def.objectType}.`);
        }
      } else if (!Object.hasOwn(type.properties, col)) {
        throw new Error(`Action '${def.name}': ${def.objectType} has no property '${col}'.`);
      } else if (col === type.primaryKey) {
        throw new Error(`Action '${def.name}': the primary key may not be written.`);
      }
    }
    this.actions.set(def.name, def);
  }

  get(name: string): ActionTypeDefinition | undefined {
    return this.actions.get(name);
  }

  descriptors(): ActionToolDescriptor[] {
    return [...this.actions.values()].map((a) => {
      const properties: Record<string, Record<string, unknown>> = {
        objectId: { type: "string", description: `Primary key of the ${a.objectType}` },
        dryRun: { type: "boolean", description: "Return the planned change without committing" },
      };
      const required = ["objectId"];
      for (const [name, p] of Object.entries(a.parameters)) {
        const prop: Record<string, unknown> = { type: p.type, description: p.description };
        if (p.enum) prop.enum = [...p.enum];
        if (p.maxLength !== undefined) prop.maxLength = p.maxLength;
        if (p.default !== undefined) prop.default = p.default;
        properties[name] = prop;
        if (p.required) required.push(name);
      }
      return {
        name: a.name,
        description: a.description,
        objectType: a.objectType,
        inputSchema: { type: "object", properties, required, additionalProperties: false },
      };
    });
  }

  /** Checks params against the declaration; returns the params with defaults filled in, or errors. */
  validateParams(def: ActionTypeDefinition, raw: unknown): { params: Record<string, unknown>; errors: string[] } {
    const errors: string[] = [];
    const params: Record<string, unknown> = {};
    if (raw !== undefined && (raw === null || typeof raw !== "object" || Array.isArray(raw))) {
      return { params, errors: ["params must be an object"] };
    }
    const given = (raw ?? {}) as Record<string, unknown>;
    for (const name of Object.keys(given)) {
      if (!Object.hasOwn(def.parameters, name)) errors.push(`unknown parameter '${name}'`);
    }
    for (const [name, p] of Object.entries(def.parameters)) {
      let v = Object.hasOwn(given, name) ? given[name] : undefined;
      if (v === undefined || v === null) {
        if (p.default !== undefined) v = p.default;
        else {
          if (p.required) errors.push(`parameter '${name}' is required`);
          continue;
        }
      }
      if (typeof v !== p.type || (p.type === "number" && !Number.isFinite(v))) {
        errors.push(`parameter '${name}' must be a ${p.type}`);
        continue;
      }
      if (p.enum && !p.enum.includes(v as string)) errors.push(`parameter '${name}' must be one of ${p.enum.join(", ")}`);
      if (p.maxLength !== undefined && typeof v === "string" && v.length > p.maxLength) {
        errors.push(`parameter '${name}' is longer than ${p.maxLength}`);
      }
      params[name] = v;
    }
    return { params, errors };
  }

  execute(req: ActionRequest): ActionResult {
    const dryRun = req.dryRun === true;
    const def = this.actions.get(req.action);
    const objectType = def?.objectType ?? "";
    const finish = (outcome: AuditOutcome, changes: AuditChange[], reasons: string[], params: Record<string, unknown>): ActionResult => {
      const entry = this.audit.append({
        actor: req.principal?.id ?? "",
        action: req.action,
        objectType,
        objectId: String(req.objectId ?? ""),
        params,
        outcome,
        changes,
        reasons,
      });
      const ok = outcome === "committed" || outcome === "dry_run";
      return { ok, outcome, dryRun, changes, reasons, audit: { seq: entry.seq, hash: entry.hash } };
    };
    const rawParams = (req.params && typeof req.params === "object" ? { ...req.params } : {}) as Record<string, unknown>;

    if (!req.principal || typeof req.principal.id !== "string" || !Array.isArray(req.principal.roles)) {
      return finish("denied", [], ["a principal with an id and roles is required"], rawParams);
    }
    if (!def) return finish("invalid", [], [`action '${req.action}' is not registered`], rawParams);
    if (typeof req.objectId !== "string" || req.objectId === "") {
      return finish("invalid", [], ["objectId must be a non-empty string"], rawParams);
    }
    const { params, errors } = this.validateParams(def, req.params);
    if (errors.length) return finish("invalid", [], errors, rawParams);

    const object = this.store.getObject(def.objectType, req.objectId);
    if (!object) return finish("invalid", [], [`${def.objectType} '${req.objectId}' does not exist`], params);

    const decision = this.policy.checkAction(req.principal, def.name, def.objectType, object, def.writes);
    if (!decision.allowed) return finish("denied", [], decision.reasons, params);

    const ctx: ActionContext = { store: this.store, objectType: def.objectType, objectId: req.objectId, object, params, principal: req.principal };
    const failed = (def.preconditions ?? []).map((p) => p(ctx)).filter((r): r is string => r !== null);
    if (failed.length) return finish("precondition_failed", [], failed, params);

    let changes: AuditChange[];
    try {
      changes = def.plan(ctx);
    } catch (e) {
      return finish("error", [], [`plan failed: ${(e as Error).message}`], params);
    }
    const planErrors = this.checkPlan(def, ctx, changes);
    if (planErrors.length) return finish("error", [], planErrors, params);

    if (dryRun) return finish("dry_run", changes, [], params);
    try {
      this.commit(def, ctx, changes);
    } catch (e) {
      return finish("error", [], [`commit failed: ${(e as Error).message}`], params);
    }
    return finish("committed", changes, [], params);
  }

  /** The plan may only touch this object and the declared columns, and must leave a valid record. */
  private checkPlan(def: ActionTypeDefinition, ctx: ActionContext, changes: AuditChange[]): string[] {
    const errors: string[] = [];
    const next = { ...ctx.object };
    for (const c of changes) {
      if (c.objectType !== def.objectType || c.objectId !== ctx.objectId) {
        errors.push(`plan touches ${c.objectType} '${c.objectId}', not the action's object`);
      } else if (c.kind === "set_property") {
        if (!c.property || !def.writes.includes(c.property)) errors.push(`plan writes undeclared column '${c.property}'`);
        else next[c.property] = c.after;
      } else if (!c.linkType || !def.writes.includes(`link:${c.linkType}`) || !c.targetId) {
        errors.push(`plan changes undeclared link '${c.linkType}'`);
      } else if (c.kind === "add_link") {
        const link = this.store.registry.getLinkType(c.linkType)!;
        if (!this.store.getObject(link.targetType, c.targetId)) errors.push(`${link.targetType} '${c.targetId}' does not exist`);
      }
    }
    const v = this.store.registry.validateObject(def.objectType, next);
    if (!v.valid) errors.push(...v.errors);
    return errors;
  }

  /** Links first (they can fail on cardinality), then the record; links are rolled back on failure. */
  private commit(def: ActionTypeDefinition, ctx: ActionContext, changes: AuditChange[]): void {
    const undo: Array<() => void> = [];
    try {
      for (const c of changes) {
        if (c.kind === "add_link") {
          this.store.addLink(c.linkType!, ctx.objectId, c.targetId!);
          undo.push(() => this.store.removeLink(c.linkType!, ctx.objectId, c.targetId!));
        } else if (c.kind === "remove_link") {
          const existing = this.store.listLinks(c.linkType).find((l) => l.sourceId === ctx.objectId && l.targetId === c.targetId);
          if (existing && this.store.removeLink(c.linkType!, ctx.objectId, c.targetId!)) {
            undo.push(() => this.store.addLink(c.linkType!, ctx.objectId, c.targetId!, { createdAt: existing.createdAt }));
          }
        }
      }
      const props = changes.filter((c) => c.kind === "set_property");
      if (props.length) {
        const next = { ...ctx.object };
        for (const c of props) next[c.property!] = c.after;
        this.store.upsertObject(def.objectType, next);
      }
    } catch (e) {
      for (const u of undo.reverse()) u();
      throw e;
    }
  }
}

export const MOVE_TARGET_FOLDERS = ["inbox", "archive", "trash"] as const;

/** The seeded Cumulus Mail actions: mark_read, move_to_folder, apply_label. */
export function mailActionTypes(): ActionTypeDefinition[] {
  const setIfChanged = (ctx: ActionContext, property: string, after: unknown): AuditChange[] =>
    ctx.object[property] === after
      ? []
      : [{ kind: "set_property", objectType: ctx.objectType, objectId: ctx.objectId, property, before: ctx.object[property] ?? null, after }];

  return [
    {
      name: "mark_read",
      description: "Mark a message read (or unread with read=false).",
      objectType: "Message",
      parameters: { read: { type: "boolean", description: "true = read, false = unread", default: true } },
      writes: ["unread"],
      plan: (ctx) => setIfChanged(ctx, "unread", !(ctx.params.read as boolean)),
    },
    {
      name: "move_to_folder",
      description: "Move a message to inbox, archive or trash.",
      objectType: "Message",
      parameters: { folder: { type: "string", description: "Target folder", required: true, enum: MOVE_TARGET_FOLDERS } },
      writes: ["folder"],
      preconditions: [
        (ctx) => (ctx.object.folder === "quarantine" ? "quarantined messages are released by quarantine review, not moved" : null),
        (ctx) => (ctx.object.direction === "outbound" && (ctx.object.deliveryStatus === "queued" || ctx.object.deliveryStatus === "sending")
          ? `message is still being sent (${String(ctx.object.deliveryStatus)})`
          : null),
      ],
      plan: (ctx) => setIfChanged(ctx, "folder", ctx.params.folder),
    },
    {
      name: "apply_label",
      description: "Apply one of the mailbox's labels to a message.",
      objectType: "Message",
      parameters: { labelId: { type: "string", description: "Label ID (same mailbox)", required: true, maxLength: 256 } },
      writes: ["link:Message-has-Label"],
      preconditions: [
        (ctx) => {
          const label = ctx.store.getObject("Label", ctx.params.labelId as string);
          if (!label) return `label '${String(ctx.params.labelId)}' does not exist`;
          return label.mailboxId === ctx.object.mailboxId ? null : "label belongs to a different mailbox";
        },
      ],
      plan: (ctx) => {
        const labelId = ctx.params.labelId as string;
        const has = ctx.store.listLinks("Message-has-Label").some((l) => l.sourceId === ctx.objectId && l.targetId === labelId);
        return has ? [] : [{ kind: "add_link", objectType: ctx.objectType, objectId: ctx.objectId, linkType: "Message-has-Label", targetId: labelId }];
      },
    },
  ];
}
