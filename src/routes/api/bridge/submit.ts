import { createFileRoute } from "@tanstack/react-router";

/**
 * `POST /api/bridge/submit?rcpt=a@x&rcpt=b@y` — SMTP submission from the local bridge. The body is the raw
 * RFC 822 message (`message/rfc822`); each `rcpt` is an SMTP envelope recipient. Files the message in Sent
 * and sends it the way the app does. Write scope, and only while MAIL_BRIDGE_WRITE=on and
 * MAIL_BRIDGE_SUBMIT=on; From must be one of the mailbox's own addresses; no Bcc. See bridge/submit.ts.
 */
export const Route = createFileRoute("/api/bridge/submit")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { authorize, bridgeDb, json } = await import("@/lib/mail/bridge/http");
        const { appendMaxBytes, bridgeEnabled } = await import("@/lib/mail/bridge/config");
        const { bridgeSubmitEnabled, MAX_SUBMIT_RECIPIENTS, submitMessage } = await import("@/lib/mail/bridge/submit");
        if (!bridgeEnabled()) return new Response("Not found", { status: 404 });
        const db = await bridgeDb();
        const who = await authorize(db, request, "write");
        if (who instanceof Response) return who;
        if (!bridgeSubmitEnabled()) return json({ error: "submit_off" }, 403);
        const declared = Number(request.headers.get("content-length") ?? "0");
        if (declared > appendMaxBytes()) return json({ error: "too_large" }, 413);
        const recipients = new URL(request.url).searchParams.getAll("rcpt");
        if (recipients.length === 0 || recipients.length > MAX_SUBMIT_RECIPIENTS) return json({ error: "bad_recipients" }, 400);
        const raw = new Uint8Array(await request.arrayBuffer());
        const { BridgeWriteError } = await import("@/lib/mail/bridge/write");
        const { openTenantStorage } = await import("@/lib/storage");
        const { storageEnforced } = await import("@/lib/mail/inbound");
        try {
          const result = await submitMessage(db, (tenantId) => openTenantStorage(tenantId), who.tenantId, { raw, recipients }, {
            enforceStorage: storageEnforced(process.env.MAIL_ENFORCE_STORAGE),
          });
          return json(result, result.duplicate ? 200 : 201);
        } catch (error) {
          if (error instanceof BridgeWriteError) {
            const status =
              error.code === "too_large" ? 413 : error.code === "mailbox_full" ? 507 : error.code === "bad_message" || error.code === "bad_recipients" || error.code === "bcc_unsupported" ? 400 : 403;
            return json({ error: error.code }, status);
          }
          throw error;
        }
      },
    },
  },
});
