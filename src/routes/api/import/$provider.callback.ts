import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET /api/import/<google|microsoft>/callback` — where Google or Microsoft sends the browser back after
 * the person allowed Mail to read their mailbox (src/lib/mail/easy-switch.ts). Off unless
 * MAIL_PROVIDER_IMPORT=on with that provider's client. The signed state names the mailbox that started
 * the import, and the browser's own sign-in must be that mailbox. Always answers with a redirect into
 * the app, which says how many messages arrived.
 */
export const Route = createFileRoute("/api/import/$provider/callback")({
  server: {
    handlers: {
      GET: async ({ params, request }) => {
        const url = new URL(request.url);
        const { finishEasySwitch } = await import("@/lib/mail/mailbox.server");
        const location = await finishEasySwitch(params.provider, {
          code: url.searchParams.get("code"),
          state: url.searchParams.get("state"),
          error: url.searchParams.get("error"),
        });
        return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      },
    },
  },
});
