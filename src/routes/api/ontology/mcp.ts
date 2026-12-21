import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/ontology/mcp` — MCP JSON-RPC 2.0 endpoint (initialize, tools/list, tools/call)
 * over the same governed query and Action Type surface as the REST routes (docs/ONTOLOGY.md).
 * Same-site only, signed-in session; every tool call passes the same policy and audit log.
 */
export const Route = createFileRoute("/api/ontology/mcp")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleOntologyMcpRoute } = await import("@/lib/ontology/runtime.server");
        return handleOntologyMcpRoute(request, { sameSite: true });
      },
    },
  },
});
