# Databricks-style Ontology for Cumulus Mail

This ontology provides a governed semantic layer for the Cumulus Mail platform, aligning with Databricks Unity Ontology principles to ensure consistent data interpretation, metric calculation, and agent actions.

## Core Concepts

### 1. Object Types
Governed entities with a primary key, typed properties, and semantic versioning.
*   **Mailbox**: The primary user unit.
*   **Message**: Individual communication unit.
*   **Thread**: Group of related messages.
*   **Attachment**: Files associated with messages.
*   **Label**: Folders or tags for organization.
*   **Contact**: People or entities.
*   **Domain**: Email provider domains.

### 2. Link Types
Relationships between objects with defined cardinality (e.g., `Message-in-Thread`).

### 3. Metric Definitions
Governed KPIs computed consistently across the platform (e.g., `unread_count`, `response_time`).

### 4. Lineage and Provenance
[PENDING IMPLEMENTATION] Graph-based tracking of data flow.

### 5. Governed Actions
[PENDING IMPLEMENTATION] Declarative actions bound to object types for AI agent interaction, including RBAC/ABAC and audit logging.

## Extensions
To add a new object, link, or metric, register it with the `globalOntologyRegistry` in `src/lib/ontology/registry.ts`.
