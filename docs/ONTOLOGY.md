# Databricks-style Ontology

The Cumulus Mail ontology layer (Unity Catalog style) provides a semantic registry for our domain data, enabling consistent schema definitions, relationships, and metric computations for AI agents.

## Core Concepts

- **Object Types**: Business entities (Mailbox, Message, Thread, etc.).
- **Link Types**: Relationships between objects with defined cardinality.
- **Metric Definitions**: Governed KPI computations.
- **Registry**: Singleton engine (`src/lib/ontology/registry.ts`) for registration and validation.

## Domain Seed

- **Objects**: Mailbox, Message, Thread, Attachment, Label, Contact, Domain.
- **Links**: Message-in-Thread, Message-from-Contact, Message-has-Attachment, Mailbox-has-Label.
- **Metrics**: unread count, response time, delivery rate.

## Extension

To add a new object type, call `globalOntologyRegistry.registerObjectType(...)`. Validate incoming data via `globalOntologyRegistry.validateObject(...)`.
