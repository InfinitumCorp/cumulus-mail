import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/search` — the IMAP bridge's `UID SEARCH` (docs/imap-bridge.md S5). Body:
 * `{ folder, criteria }`, criteria keys `text`, `subject`, `from`, `to`, `body` (whole words), `seen`,
 * `flagged` (booleans), `since`, `before` (`YYYY-MM-DD`). Answers the matching UIDs ascending. Read scope;
 * 404 while the bridge is off. Unknown keys are refused (400) rather than ignored.
 */
export const Route = createFileRoute("/api/bridge/search")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { bridgeEnabled } = await import("@/lib/mail/bridge/config");
        if (!bridgeEnabled()) return new Response("Not found", { status: 404 });
        const { authorize, bridgeDb, json, FOLDER_NAME } = await import("@/lib/mail/bridge/http");
        const db = await bridgeDb();
        const who = await authorize(db, request, "read");
        if (who instanceof Response) return who;
        const body = (await request.json().catch(() => ({}))) as { folder?: unknown; criteria?: unknown };
        const folder = typeof body.folder === "string" ? body.folder : "";
        if (!FOLDER_NAME.test(folder)) return json({ error: "bad_folder" }, 400);
        const { parseCriteria, searchByUid } = await import("@/lib/mail/bridge/search");
        const criteria = parseCriteria(body.criteria ?? {});
        if ("error" in criteria) return json(criteria, 400);
        const report = await searchByUid(db, who.tenantId, folder, criteria);
        return json(report, 200, { "x-ratelimit-remaining": String(who.remaining) });
      },
    },
  },
});
