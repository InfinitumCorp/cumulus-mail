import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/sync` — the IMAP bridge's incremental read (docs/imap-bridge.md).
 *
 * 404 unless `MAIL_BRIDGE=on`, so the endpoint does not exist on a normal deployment. With it on, the
 * caller sends `Authorization: Bearer <app password>` and a folder; the answer carries UIDVALIDITY,
 * the changed UIDs and the next modseq. Nothing here writes mail.
 */
export const Route = createFileRoute("/api/bridge/sync")({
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
        const body = read as { folder?: unknown; sinceModseq?: unknown; limit?: unknown };
        const folder = typeof body.folder === "string" ? body.folder : "";
        if (!FOLDER_NAME.test(folder)) return json({ error: "bad_folder" }, 400);
        // Only whole numbers a bigint column can compare: 1e999 or 2^63 made the query fail with a 500.
        const whole = (value: unknown) => {
          const number = Number(value);
          return Number.isSafeInteger(number) && number > 0 ? number : undefined;
        };
        const { syncFolder } = await import("@/lib/mail/bridge/sync");
        const report = await syncFolder(db, who.tenantId, {
          folder,
          sinceModseq: whole(body.sinceModseq) ?? 0,
          limit: whole(body.limit),
        });
        return json(report, 200, { "x-ratelimit-remaining": String(who.remaining) });
      },
    },
  },
});
