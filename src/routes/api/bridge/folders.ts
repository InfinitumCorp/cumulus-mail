import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/folders` — the mailboxes a bridge lists (IMAP LIST): the system folders with their
 * special-use attributes, then the mailbox's own folders by name. Each carries the folder id the other
 * bridge calls take. Read scope; 404 while the bridge is off.
 */
export const Route = createFileRoute("/api/bridge/folders")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { bridgeEnabled } = await import("@/lib/mail/bridge/config");
        if (!bridgeEnabled()) return new Response("Not found", { status: 404 });
        const { authorize, bridgeDb, json } = await import("@/lib/mail/bridge/http");
        const db = await bridgeDb();
        const who = await authorize(db, request, "read");
        if (who instanceof Response) return who;
        const { listBridgeFolders } = await import("@/lib/mail/bridge/folders");
        return json({ folders: await listBridgeFolders(db, who.tenantId) }, 200, { "x-ratelimit-remaining": String(who.remaining) });
      },
    },
  },
});
