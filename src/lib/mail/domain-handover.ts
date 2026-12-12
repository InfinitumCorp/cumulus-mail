import type { DNSResolver } from "./authenticate.ts";
import { ownershipTxt } from "./domain-ownership.ts";
import type { MailQuery } from "./query.ts";
import { withTransaction } from "./query.ts";
import { lockMailbox, publishRoutes, readRouteState, readSettings, writeSettings } from "./records.ts";

/** At most this many other mailboxes are checked per handover (a domain is normally routed by one). */
const MAX_HOLDERS = 20;

/** The TXT strings at a name, or null when the lookup failed (a DNS failure is never read as "record gone"). */
export async function readTxt(resolver: DNSResolver, name: string): Promise<string[] | null> {
  try {
    const rows = await resolver(name, "TXT");
    return rows.map((parts) => (Array.isArray(parts) ? parts.join("") : String(parts)));
  } catch {
    return null;
  }
}

/**
 * A domain changed hands: `tenantId` just proved it with its own TXT record. Any other mailbox still routing
 * addresses on that domain is checked against the same TXT answer; one whose own record is no longer published
 * loses the domain (marked unverified, routes published again without it), so its aliases and catch-all stop
 * taking the new owner's mail. Without this the former owner kept the domain until it ran a check itself, and
 * the new owner's routes skipped every address the former owner still held. A holder whose record is still
 * there (both published) keeps what it has, as before. `txt` must be a successful lookup of the domain's
 * ownership name; returns the mailboxes released.
 */
export async function releaseStaleDomainHolders(db: MailQuery, tenantId: string, domain: string, txt: string[]): Promise<string[]> {
  const name = domain.trim().toLowerCase();
  const holders = await db.query<{ tenant_id: string }>(
    `select distinct tenant_id from cumulus_mail.address_routes where domain = $1 and tenant_id <> $2 order by tenant_id limit ${MAX_HOLDERS}`,
    [name, tenantId],
  );
  const released: string[] = [];
  for (const { tenant_id: holder } of holders) {
    const value = ownershipTxt(holder, name).value;
    if (txt.some((row) => row.includes(value))) continue;
    await withTransaction(db, async () => {
      await lockMailbox(db, holder);
      const settings = await readSettings(db, holder);
      if (settings.domains.some((item) => item.domain === name && item.verified)) {
        await writeSettings(db, holder, {
          ...settings,
          domains: settings.domains.map((item) => (item.domain === name ? { ...item, verified: false } : item)),
        });
      }
      const state = await readRouteState(db, holder);
      if (state) await publishRoutes(db, holder, state);
    });
    released.push(holder);
  }
  return released;
}
