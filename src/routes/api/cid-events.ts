import { createFileRoute } from "@tanstack/react-router";

// Cumulus://ID account events (mailbox provisioning, security notices). Server-to-server: no CORS.
export const Route = createFileRoute("/api/cid-events")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { readCidEventBody } = await import("@/lib/mail/cid-events");
        // Capped read: the endpoint is public, so the body is not buffered whole before the signature check.
        const body = await readCidEventBody(request);
        if (body === null) return new Response(null, { status: 413, headers: { "cache-control": "no-store" } });
        const { receiveCidEvent } = await import("@/lib/mail/mailbox.server");
        const out = await receiveCidEvent(body, request.headers.get("x-cid-signature"));
        return new Response(out.result ? JSON.stringify({ result: out.result }) : null, {
          status: out.status,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      },
    },
  },
});
