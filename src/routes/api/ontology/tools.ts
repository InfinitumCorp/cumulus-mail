import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET /api/ontology/tools` — MCP-style tool descriptors for AI agents (docs/ONTOLOGY.md):
 * the ontology query tools and one tool per registered Action Type. Needs a signed-in session.
 */
export const Route = createFileRoute("/api/ontology/tools")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleOntologyRoute } = await import("@/lib/ontology/runtime.server");
        return handleOntologyRoute(request);
      },
    },
  },
});
