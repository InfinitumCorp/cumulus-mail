import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET /api/hrvst/token` — what the official HRVST collector needs in this tab: the HRVST usage endpoint
 * for this copy and the signed-in person's own Cumulus ID access token (HRVST checks it at Cumulus ID
 * and files the events under that person only; README "Usage collection"), plus that person's Cumulus ID
 * (`owner`), under which the collector keeps unsent events on the device. Same-origin only: no CORS
 * headers, so another site cannot read it. `204` when HRVST is not configured here or nobody is signed in.
 */
export const Route = createFileRoute("/api/hrvst/token")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const headers = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };
        const [{ hrvstUsageTarget, HRVST_APP_ID }, { regionFor }] = await Promise.all([
          import("@/lib/hrvst/config"),
          import("@/lib/region"),
        ]);
        const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "";
        const target = hrvstUsageTarget(regionFor(host));
        if (!target) return new Response(null, { status: 204, headers });
        const { storedCidToken } = await import("@/lib/auth/cid-account.server");
        const { accessToken, accessTokenExpiresAt, cid } = await storedCidToken();
        if (!accessToken) return new Response(null, { status: 204, headers });
        return new Response(
          JSON.stringify({
            app: HRVST_APP_ID,
            endpoint: target.endpoint,
            token: accessToken,
            expiresAt: accessTokenExpiresAt ? accessTokenExpiresAt.toISOString() : null,
            // The collector keeps unsent events on the device only under this Cumulus ID (README "Usage").
            owner: cid ?? null,
          }),
          { status: 200, headers },
        );
      },
    },
  },
});
