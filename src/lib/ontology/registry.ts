/**
 * Databricks-style Unity Ontology Engine for Cumulus Mail
 * 1. Semantic Object and Relationship Layer (Unity Catalog style)
 */

export interface PropertyDefinition {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'datetime' | 'array';
  description: string;
  required?: boolean;
  indexed?: boolean;
}

export interface MetricDefinition {
  name: string;
  description: string;
  canonicalComputation: string; // e.g., "count(Message WHERE unread = true)"
  unit?: string;
}

export interface ObjectTypeDefinition {
  name: string; // e.g. "Mailbox", "Message", "Thread", "Attachment", "Label", "Contact", "Domain"
  primaryKey: string;
  properties: Record<string, PropertyDefinition>;
  metrics?: Record<string, MetricDefinition>;
  schemaVersion: number;
  metadata?: Record<string, string>;
  deprecated?: boolean;
}

export interface LinkTypeDefinition {
  name: string; // e.g. "Message-in-Thread", "Message-from-Contact"
  sourceType: string;
  targetType: string;
  cardinality: 'one-to-one' | 'one-to-many' | 'many-to-one' | 'many-to-many';
  description: string;
  metadata?: Record<string, string>;
}

export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectTypeDefinition>();
  private linkTypes = new Map<string, LinkTypeDefinition>();
  private versions = new Map<string, number>();

  registerObjectType(def: ObjectTypeDefinition): void {
    if (!def.name || !def.primaryKey || !def.properties) {
      throw new Error(`Invalid ObjectType definition: missing name, primaryKey, or properties.`);
    }
    if (!Object.prototype.hasOwnProperty.call(def.properties, def.primaryKey)) {
      throw new Error(`Invalid ObjectType definition: primaryKey '${def.primaryKey}' is not a declared property.`);
    }
    for (const [key, prop] of Object.entries(def.properties)) {
      if (!['string', 'number', 'boolean', 'datetime', 'array'].includes(prop?.type)) {
        throw new Error(`Invalid ObjectType definition: property '${key}' has unsupported type '${prop?.type}'.`);
      }
    }
    const existing = this.objectTypes.get(def.name);
    const newVersion = existing ? existing.schemaVersion + 1 : (def.schemaVersion || 1);
    
    // Defensive deep copy so callers cannot mutate registered schemas afterwards.
    const finalizedDef: ObjectTypeDefinition = {
      ...structuredClone(def),
      schemaVersion: newVersion,
    };

    this.objectTypes.set(def.name, finalizedDef);
    this.versions.set(def.name, newVersion);
  }

  registerLinkType(def: LinkTypeDefinition): void {
    if (!def.name || !def.sourceType || !def.targetType || !def.cardinality) {
      throw new Error(`Invalid LinkType definition: missing required fields.`);
    }
    if (!this.objectTypes.has(def.sourceType)) {
      throw new Error(`Source object type '${def.sourceType}' is not registered.`);
    }
    if (!this.objectTypes.has(def.targetType)) {
      throw new Error(`Target object type '${def.targetType}' is not registered.`);
    }
    if (!['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many'].includes(def.cardinality)) {
      throw new Error(`Invalid cardinality '${def.cardinality}' for link type '${def.name}'.`);
    }
    if (this.linkTypes.has(def.name)) {
      throw new Error(`Link type '${def.name}' is already registered.`);
    }
    this.linkTypes.set(def.name, structuredClone(def));
  }

  getObjectType(name: string): ObjectTypeDefinition | undefined {
    return this.objectTypes.get(name);
  }

  getLinkType(name: string): LinkTypeDefinition | undefined {
    return this.linkTypes.get(name);
  }

  listObjectTypes(): ObjectTypeDefinition[] {
    return Array.from(this.objectTypes.values());
  }

  listLinkTypes(): LinkTypeDefinition[] {
    return Array.from(this.linkTypes.values());
  }

  validateObject(objectTypeName: string, record: Record<string, any>): { valid: boolean; errors: string[] } {
    const objType = this.objectTypes.get(objectTypeName);
    if (!objType) {
      return { valid: false, errors: [`Object type '${objectTypeName}' not registered.`] };
    }

    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      return { valid: false, errors: ['Record must be an object.'] };
    }
    const errors: string[] = [];
    if (record[objType.primaryKey] === undefined || record[objType.primaryKey] === null) {
      errors.push(`Missing primary key '${objType.primaryKey}' for object type '${objectTypeName}'.`);
    }

    for (const [propName, propDef] of Object.entries(objType.properties)) {
      const val = record[propName];
      if (propDef.required && (val === undefined || val === null)) {
        errors.push(`Required property '${propName}' is missing.`);
      } else if (val !== undefined && val !== null) {
        const actualType = Array.isArray(val) ? 'array' : typeof val;
        if (propDef.type === 'datetime') {
          // Accept ISO string or Date object or number timestamp
          if (typeof val !== 'string' && !(val instanceof Date) && typeof val !== 'number') {
            errors.push(`Property '${propName}' must be a datetime representation.`);
          } else if (Number.isNaN(new Date(val as string | number | Date).getTime())) {
            errors.push(`Property '${propName}' is not a valid datetime.`);
          }
        } else if (propDef.type === 'number' && actualType === 'number' && !Number.isFinite(val)) {
          errors.push(`Property '${propName}' must be a finite number.`);
        } else if (propDef.type !== actualType) {
          errors.push(`Property '${propName}' expected type '${propDef.type}', got '${actualType}'.`);
        }
      }
    }

    return { valid: errors.length === 0, errors };
  }
}

// Singleton global registry instance seeded with Cumulus Mail domain
export const globalOntologyRegistry = new OntologyRegistry();

// Seed core Cumulus Mail domain objects
globalOntologyRegistry.registerObjectType({
  name: 'Mailbox',
  primaryKey: 'id',
  schemaVersion: 1,
  properties: {
    id: { name: 'id', type: 'string', description: 'Unique mailbox ID', required: true },
    email: { name: 'email', type: 'string', description: 'Email address', required: true },
    name: { name: 'name', type: 'string', description: 'Display name' },
    paused: { name: 'paused', type: 'boolean', description: 'Whether mailbox is paused' }
  },
  metrics: {
    unread_count: {
      name: 'unread_count',
      description: 'Count of unread messages in mailbox',
      canonicalComputation: 'count(Message WHERE unread = true), grouped by mailboxId'
    }
  }
});

globalOntologyRegistry.registerObjectType({
  name: 'Message',
  primaryKey: 'id',
  schemaVersion: 1,
  properties: {
    id: { name: 'id', type: 'string', description: 'Unique message ID', required: true },
    threadId: { name: 'threadId', type: 'string', description: 'Thread ID', required: true },
    mailboxId: { name: 'mailboxId', type: 'string', description: 'Mailbox ID', required: true },
    subject: { name: 'subject', type: 'string', description: 'Email subject' },
    snippet: { name: 'snippet', type: 'string', description: 'Email preview snippet' },
    unread: { name: 'unread', type: 'boolean', description: 'Unread status', required: true },
    receivedAt: { name: 'receivedAt', type: 'datetime', description: 'Timestamp received' },
    direction: { name: 'direction', type: 'string', description: 'inbound or outbound' },
    deliveryStatus: { name: 'deliveryStatus', type: 'string', description: 'Outbound state: queued, sending, delivered, bounced, failed' },
    inReplyTo: { name: 'inReplyTo', type: 'string', description: 'ID of the Message this one answers' },
    sentAt: { name: 'sentAt', type: 'datetime', description: 'Timestamp sent (outbound)' },
    folder: { name: 'folder', type: 'string', description: 'Folder: inbox, sent, drafts, archive, trash, quarantine' }
  },
  metrics: {
    response_time: {
      name: 'response_time',
      description: 'Average response time in seconds',
      canonicalComputation: 'avg(Reply.sentAt - Message[Reply.inReplyTo].receivedAt) over outbound replies',
      unit: 'seconds'
    },
    delivery_rate: {
      name: 'delivery_rate',
      description: 'Percentage of successfully delivered outbound messages',
      canonicalComputation: 'count(outbound, deliveryStatus = delivered) / count(outbound, deliveryStatus IN (delivered, bounced)) * 100',
      unit: '%'
    },
    bounce_rate: {
      name: 'bounce_rate',
      description: 'Percentage of outbound messages that bounced',
      canonicalComputation: 'count(outbound, deliveryStatus = bounced) / count(outbound, deliveryStatus IN (delivered, bounced)) * 100',
      unit: '%'
    }
  }
});

globalOntologyRegistry.registerObjectType({
  name: 'Thread',
  primaryKey: 'id',
  schemaVersion: 1,
  properties: {
    id: { name: 'id', type: 'string', description: 'Thread ID', required: true },
    subject: { name: 'subject', type: 'string', description: 'Thread subject' },
    messageCount: { name: 'messageCount', type: 'number', description: 'Total messages in thread' }
  }
});

globalOntologyRegistry.registerObjectType({
  name: 'Attachment',
  primaryKey: 'id',
  schemaVersion: 1,
  properties: {
    id: { name: 'id', type: 'string', description: 'Attachment ID', required: true },
    messageId: { name: 'messageId', type: 'string', description: 'Parent message ID', required: true },
    filename: { name: 'filename', type: 'string', description: 'File name', required: true },
    size: { name: 'size', type: 'number', description: 'File size in bytes' }
  }
});

globalOntologyRegistry.registerObjectType({
  name: 'Label',
  primaryKey: 'id',
  schemaVersion: 1,
  properties: {
    id: { name: 'id', type: 'string', description: 'Label ID', required: true },
    mailboxId: { name: 'mailboxId', type: 'string', description: 'Mailbox ID', required: true },
    name: { name: 'name', type: 'string', description: 'Label name', required: true }
  }
});

globalOntologyRegistry.registerObjectType({
  name: 'Contact',
  primaryKey: 'email',
  schemaVersion: 1,
  properties: {
    email: { name: 'email', type: 'string', description: 'Contact email', required: true },
    name: { name: 'name', type: 'string', description: 'Contact name' }
  }
});

globalOntologyRegistry.registerObjectType({
  name: 'Domain',
  primaryKey: 'domain',
  schemaVersion: 1,
  properties: {
    domain: { name: 'domain', type: 'string', description: 'Domain name', required: true },
    mxValid: { name: 'mxValid', type: 'boolean', description: 'MX records configured correctly' }
  }
});

// Seed Link Types
globalOntologyRegistry.registerLinkType({
  name: 'Message-in-Thread',
  sourceType: 'Message',
  targetType: 'Thread',
  cardinality: 'many-to-one',
  description: 'Message belongs to a Thread'
});

globalOntologyRegistry.registerLinkType({
  name: 'Message-from-Contact',
  sourceType: 'Message',
  targetType: 'Contact',
  cardinality: 'many-to-one',
  description: 'Message sent by Contact'
});

globalOntologyRegistry.registerLinkType({
  name: 'Message-to-Contact',
  sourceType: 'Message',
  targetType: 'Contact',
  cardinality: 'many-to-many',
  description: 'Message addressed to Contact (To/Cc/Bcc)'
});

globalOntologyRegistry.registerLinkType({
  name: 'Message-has-Attachment',
  sourceType: 'Message',
  targetType: 'Attachment',
  cardinality: 'one-to-many',
  description: 'Message contains attachments'
});

globalOntologyRegistry.registerLinkType({
  name: 'Mailbox-has-Label',
  sourceType: 'Mailbox',
  targetType: 'Label',
  cardinality: 'one-to-many',
  description: 'Mailbox defines labels/folders'
});

globalOntologyRegistry.registerLinkType({
  name: 'Message-has-Label',
  sourceType: 'Message',
  targetType: 'Label',
  cardinality: 'many-to-many',
  description: 'Label applied to a Message (same mailbox only)'
});
