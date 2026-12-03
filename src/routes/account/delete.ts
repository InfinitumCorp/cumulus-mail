import { createFileRoute } from "@tanstack/react-router";

/** `/account/delete`: the public deletion-request page that Google Play's account-deletion policy asks for. */
export const Route = createFileRoute("/account/delete")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { regionFor } = await import("@/lib/region");
        const { cidConfigForRegion } = await import("@/lib/auth/cumulus-id");
        const { accountDeleteHtml } = await import("@/lib/legal/account-delete");
        const region = regionFor(request.headers.get("host"));
        return new Response(
          accountDeleteHtml({
            lang: region === "ru" ? "ru" : "en",
            appUrl: "/",
            idUrl: cidConfigForRegion(region).issuer,
          }),
          { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } },
        );
      },
    },
  },
});
