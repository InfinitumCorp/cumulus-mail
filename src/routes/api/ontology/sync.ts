import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/ontology/sync` — refresh the signed-in user's own mailbox into the ontology
 * (subjects, flags, addresses, attachment names only; never bodies). Same-site, signed-in.
 */
export const Route = createFileRoute("/api/ontology/sync")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleOntologySyncRoute } = await import("@/lib/ontology/runtime.server");
        return handleOntologySyncRoute(request, { sameSite: true });
      },
    },
  },
});
