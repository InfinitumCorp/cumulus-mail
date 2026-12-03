/**
 * Which social sign-ins Cumulus ID itself offers. Google and Apple live inside Cumulus ID (this app has no
 * Google or Apple SDK login), so the sign-in screen only *names* them, and only when
 * `GET <issuer>/api/auth/providers` lists them. Never assumed: an unreachable or unreadable answer names none.
 */
export type SocialProvider = "google" | "apple";

/** Accepts `["google"]`, `[{ id: "google" }]`, `{ providers: [...] }`; anything else yields none. */
export function parseSocialProviders(body: unknown): SocialProvider[] {
  const list = Array.isArray(body) ? body : Array.isArray((body as { providers?: unknown })?.providers) ? (body as { providers: unknown[] }).providers : [];
  const found = new Set<SocialProvider>();
  for (const item of list) {
    const raw = typeof item === "string" ? item : (item as { id?: unknown; provider?: unknown; name?: unknown } | null)?.id ?? (item as { provider?: unknown } | null)?.provider ?? (item as { name?: unknown } | null)?.name;
    const id = typeof raw === "string" ? raw.toLowerCase() : "";
    if (id === "google" || id === "apple") found.add(id);
  }
  return ["google", "apple"].filter((p): p is SocialProvider => found.has(p as SocialProvider));
}

/** "Use your Cumulus ID, Google or Apple account", or null when Cumulus ID lists neither. */
export function socialSignInHint(providers: readonly SocialProvider[]): string | null {
  if (providers.length === 0) return null;
  const names = providers.map((p) => (p === "google" ? "Google" : "Apple"));
  return `Use your Cumulus ID, ${names.join(" or ")} account`;
}
