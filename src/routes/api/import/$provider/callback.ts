import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET /api/import/<provider>/callback` — where Google or Microsoft send the person back after they
 * allowed Easy Switch to read their mail (src/lib/mail/easy-switch.ts). Needs the same signed-in
 * mailbox the import was started from (the state is bound to it), reads the newest messages once into
 * the inbox and sends the person back to the app. The provider's token is never stored.
 *
 * Every outcome is a redirect to the app, so the code in this URL is not left on screen; the answer
 * carries no-store and no-referrer so the code is not cached or passed on either.
 */
const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export const Route = createFileRoute("/api/import/$provider/callback")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const back = (outcome: string) =>
          new Response(null, { status: 303, headers: { ...headers, location: `/?import=${outcome}` } });
        const url = new URL(request.url);
        // The person said no at the provider, or the provider failed: nothing to read.
        if (url.searchParams.get("error")) return back("cancelled");
        const { requireUserId } = await import("@/lib/auth/verify.server");
        let userId: string;
        try {
          userId = await requireUserId();
        } catch {
          return back("signin");
        }
        const { easySwitchCallbackForSession } = await import("@/lib/mail/mailbox.server");
        try {
          await easySwitchCallbackForSession(userId, {
            provider: params.provider,
            code: url.searchParams.get("code"),
            state: url.searchParams.get("state"),
          });
          return back("done");
        } catch (error) {
          const { ImportRefusedError } = await import("@/lib/mail/easy-switch");
          if (error instanceof ImportRefusedError) return back("refused");
          if (error instanceof Error && error.name === "RateLimitedError") return back("later");
          const { FACTOR_REQUIRED } = await import("@/lib/auth/factor-gate");
          if (error instanceof Error && error.message === FACTOR_REQUIRED) return back("signin");
          const { metric } = await import("@/lib/observability/metrics");
          metric("mail.import.failed", { provider: params.provider === "microsoft" ? "microsoft" : "google" });
          return back("failed");
        }
      },
    },
  },
});
