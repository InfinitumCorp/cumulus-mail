import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/flags` — IMAP STORE of `\Seen` and `\Flagged`. Body: `{ folder, uids, seen?, flagged? }`;
 * a flag left out is not touched. Answers each UID still in the folder with its flags afterwards. Write scope,
 * and only while MAIL_BRIDGE_WRITE=on.
 */
export const Route = createFileRoute("/api/bridge/flags")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { authorize, bridgeDb, json, FOLDER_NAME } = await import("@/lib/mail/bridge/http");
        const { bridgeEnabled } = await import("@/lib/mail/bridge/config");
        if (!bridgeEnabled()) return new Response("Not found", { status: 404 });
        const db = await bridgeDb();
        const who = await authorize(db, request, "write");
        if (who instanceof Response) return who;
        const body = (await request.json().catch(() => ({}))) as { folder?: unknown; uids?: unknown; seen?: unknown; flagged?: unknown };
        const folder = typeof body.folder === "string" ? body.folder : "";
        if (!FOLDER_NAME.test(folder)) return json({ error: "bad_folder" }, 400);
        if (!Array.isArray(body.uids) || body.uids.length > 500) return json({ error: "bad_uids" }, 400);
        const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
        const change = { seen: flag(body.seen), flagged: flag(body.flagged) };
        if (change.seen === undefined && change.flagged === undefined) return json({ error: "no_change" }, 400);
        const { BridgeWriteError, setFlags } = await import("@/lib/mail/bridge/write");
        try {
          return json(await setFlags(db, who.tenantId, { folder, uids: body.uids.map(Number), change }));
        } catch (error) {
          if (error instanceof BridgeWriteError) return json({ error: error.code }, error.code === "bad_folder" ? 400 : 403);
          throw error;
        }
      },
    },
  },
});
