import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET /api/social-providers` → `{ providers: ["google", "apple"] }`: what Cumulus ID's own sign-in page
 * offers, read server-side from `<issuer>/api/auth/providers` (no CORS, region mirror respected).
 * Unreachable or unreadable means an empty list. Cached for five minutes.
 */
export const Route = createFileRoute("/api/social-providers")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { regionFor } = await import("@/lib/region");
        const { cidConfigForRegion } = await import("@/lib/auth/cumulus-id");
        const { parseSocialProviders } = await import("@/lib/auth/social-providers");
        let providers: string[] = [];
        try {
          const { issuer } = cidConfigForRegion(regionFor(request.headers.get("host")));
          const res = await fetch(`${issuer}/api/auth/providers`, { signal: AbortSignal.timeout(4000), headers: { accept: "application/json" } });
          if (res.ok) providers = parseSocialProviders(await res.json());
        } catch {
          providers = [];
        }
        return Response.json({ providers }, { headers: { "cache-control": "public, max-age=300" } });
      },
    },
  },
});
