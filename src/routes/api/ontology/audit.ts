import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET /api/ontology/audit` — the append-only, hash-chained ontology audit log
 * (docs/ONTOLOGY.md). Admin role only; optional `objectType`, `objectId`, `actor` and `limit`
 * query parameters. Also reports whether the chain still verifies.
 */
export const Route = createFileRoute("/api/ontology/audit")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleOntologyRoute } = await import("@/lib/ontology/runtime.server");
        return handleOntologyRoute(request);
      },
    },
  },
});
