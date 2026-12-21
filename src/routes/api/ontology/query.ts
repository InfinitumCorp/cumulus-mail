import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/ontology/query` — the ontology read/query surface for people and AI agents
 * (docs/ONTOLOGY.md). Body: `{ op: "search" | "get" | "neighbours" | "traverse" | "paths" |
 * "aggregate" | "impact", ... }`. Same-site only, signed-in session (cookie or preview bearer);
 * every result is policy-redacted for that principal.
 */
export const Route = createFileRoute("/api/ontology/query")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleOntologyRoute } = await import("@/lib/ontology/runtime.server");
        return handleOntologyRoute(request, { sameSite: true });
      },
    },
  },
});
