import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/fetch` — the IMAP bridge's message read (docs/imap-bridge.md S4). Body:
 * `{ folder, uids }` (at most 50). Answers each message's flags, INTERNALDATE and RFC 822 bytes (base64),
 * plus the UIDs left for another call when the byte budget ran out. Read scope; 404 while the bridge is
 * off. Nothing here writes mail.
 */
export const Route = createFileRoute("/api/bridge/fetch")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { bridgeEnabled } = await import("@/lib/mail/bridge/config");
        if (!bridgeEnabled()) return new Response("Not found", { status: 404 });
        const { authorize, bridgeDb, json, FOLDER_NAME } = await import("@/lib/mail/bridge/http");
        const db = await bridgeDb();
        const who = await authorize(db, request, "read");
        if (who instanceof Response) return who;
        const body = (await request.json().catch(() => ({}))) as { folder?: unknown; uids?: unknown };
        const folder = typeof body.folder === "string" ? body.folder : "";
        if (!FOLDER_NAME.test(folder)) return json({ error: "bad_folder" }, 400);
        const { FETCH_MAX_UIDS, fetchByUid } = await import("@/lib/mail/bridge/fetch");
        if (!Array.isArray(body.uids) || body.uids.length > FETCH_MAX_UIDS) return json({ error: "bad_uids" }, 400);
        const { openTenantStorage } = await import("@/lib/storage");
        const report = await fetchByUid(db, openTenantStorage(who.tenantId), who.tenantId, folder, body.uids.map(Number));
        return json(report, 200, { "x-ratelimit-remaining": String(who.remaining) });
      },
    },
  },
});
