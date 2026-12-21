import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/ontology/actions` — run a governed Action Type (docs/ONTOLOGY.md). Body:
 * `{ action, objectId, dryRun?, params? }` or flat `{ action, objectId, dryRun?, ...params }`.
 * Same-site only, signed-in session; parameters, RBAC/ABAC rows and columns and preconditions
 * are checked, `dryRun: true` returns the plan without committing, and every attempt is written
 * to the hash-chained audit log. No action sends mail.
 */
export const Route = createFileRoute("/api/ontology/actions")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleOntologyRoute } = await import("@/lib/ontology/runtime.server");
        return handleOntologyRoute(request, { sameSite: true });
      },
    },
  },
});
