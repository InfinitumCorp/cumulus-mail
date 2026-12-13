import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/messages` — the IMAP bridge's message read (docs/imap-bridge.md S4). Body:
 * `{ folder, uids }`, at most 50 UIDs. 404 unless `MAIL_BRIDGE=on`; needs `Authorization: Bearer <app
 * password>` (read scope is enough). Nothing here writes mail.
 */
export const Route = createFileRoute("/api/bridge/messages")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { bridgeEnabled } = await import("@/lib/mail/bridge/config");
        if (!bridgeEnabled()) return new Response("Not found", { status: 404 });
        const { authorize, bridgeDb, json, readJsonObject, FOLDER_NAME } = await import("@/lib/mail/bridge/http");
        const db = await bridgeDb();
        const who = await authorize(db, request, "read");
        if (who instanceof Response) return who;
        const read = await readJsonObject(request);
        if (read === null) return json({ error: "too_large" }, 413);
        const body = read as { folder?: unknown; uids?: unknown };
        const folder = typeof body.folder === "string" ? body.folder : "";
        if (!FOLDER_NAME.test(folder)) return json({ error: "bad_folder" }, 400);
        const { MAX_READ_UIDS, readFolderMessages } = await import("@/lib/mail/bridge/read");
        if (!Array.isArray(body.uids) || body.uids.length > MAX_READ_UIDS) return json({ error: "bad_uids" }, 400);
        const report = await readFolderMessages(db, who.tenantId, { folder, uids: body.uids.map(Number) });
        return json(report, 200, { "x-ratelimit-remaining": String(who.remaining) });
      },
    },
  },
});
