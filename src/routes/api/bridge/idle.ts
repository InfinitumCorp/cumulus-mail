import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/idle` — IMAP IDLE as a long poll (docs/imap-bridge.md, phase 2). Body:
 * `{ folder, sinceModseq }`. Answers as soon as the folder changes, or after MAIL_BRIDGE_IDLE_SECONDS
 * with `changed: false`. Read scope. 404 unless MAIL_BRIDGE=on. 429 while the token already holds
 * MAX_IDLE_PER_TOKEN open calls.
 */
export const Route = createFileRoute("/api/bridge/idle")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { authorize, bridgeDb, json, readJsonObject, FOLDER_NAME } = await import("@/lib/mail/bridge/http");
        const { bridgeEnabled } = await import("@/lib/mail/bridge/config");
        if (!bridgeEnabled()) return new Response("Not found", { status: 404 });
        const db = await bridgeDb();
        const who = await authorize(db, request, "read");
        if (who instanceof Response) return who;
        const read = await readJsonObject(request);
        if (read === null) return json({ error: "too_large" }, 413);
        const body = read as { folder?: unknown; sinceModseq?: unknown };
        const folder = typeof body.folder === "string" ? body.folder : "";
        if (!FOLDER_NAME.test(folder)) return json({ error: "bad_folder" }, 400);
        const { holdIdleSlot, waitForChange } = await import("@/lib/mail/bridge/idle");
        const release = holdIdleSlot(who.tokenId);
        if (!release) return json({ error: "too_many_idle" }, 429, { "retry-after": "5" });
        try {
          const since = Number(body.sinceModseq);
          return json(await waitForChange(db, who.tenantId, folder, Number.isSafeInteger(since) && since > 0 ? since : 0, { signal: request.signal }));
        } finally {
          release();
        }
      },
    },
  },
});
