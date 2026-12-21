import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET /api/ontology/types` — the governed schema: Object Types (properties, metrics, version,
 * deprecation) and Link Types (source/target, cardinality). Needs a signed-in session.
 */
export const Route = createFileRoute("/api/ontology/types")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleOntologyRoute } = await import("@/lib/ontology/runtime.server");
        return handleOntologyRoute(request);
      },
    },
  },
});
