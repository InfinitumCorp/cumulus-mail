/**
 * Integration tests that re-apply migrations and write mailboxes must never reach a database people use.
 * Which Supabase project is which has been written two ways (docs/deploy/supabase.md calls
 * `percackrrhhreusasspr` the test project; the launch pages and Hyperdrive use it as US production), so a
 * test refuses any Supabase project unless the run names it: CUMULUS_INTEGRATION_SUPABASE_REF=<ref>.
 * The shared project is refused even when named. Local endpoints (MinIO, SeaweedFS, a local Postgres) pass.
 */
const SHARED_PRODUCTION = "ivqiskeziohbbtkcvlun";

/** Supabase project refs (20 lower-case letters) in a connection string or endpoint on a Supabase host. */
export function supabaseRefs(value: string | undefined): string[] {
  if (!value || !/supabase\.(co|com|in)\b/i.test(value)) return [];
  return [...new Set(value.toLowerCase().match(/(?<![a-z0-9])[a-z]{20}(?![a-z0-9])/g) ?? [])];
}

export function assertIntegrationTarget(label: string, values: Array<string | undefined>, env: Record<string, string | undefined> = process.env): void {
  const named = env.CUMULUS_INTEGRATION_SUPABASE_REF?.trim().toLowerCase();
  for (const value of values) {
    if (value?.toLowerCase().includes(SHARED_PRODUCTION)) {
      throw new Error(`Refusing to run the ${label} against the shared production Supabase project`);
    }
    const refs = supabaseRefs(value);
    if (refs.length && (!named || refs.some((ref) => ref !== named))) {
      throw new Error(
        `Refusing to run the ${label} against Supabase project ${refs.join(", ")}: it re-applies migrations and writes test data. ` +
          "If this is a test project, set CUMULUS_INTEGRATION_SUPABASE_REF to its ref (docs/deploy/supabase.md).",
      );
    }
  }
}
