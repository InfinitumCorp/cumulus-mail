import { assertTenantId } from "../storage/adapter.ts";
import { blindIndex } from "./field-crypto.ts";
import { mailDomain } from "./domain.ts";
import type { MailQuery } from "./query.ts";
import { catchAllAddress, stripPlus } from "./routing.ts";

/**
 * Routing an address cannot start from a master-key index: the HMAC key is
 * the tenant key, and the tenant is the answer. Lookup is two steps.
 *
 * 1. `address_routes` is the per-domain routing table. The domain comes from
 *    the envelope (or the address being claimed). It is the partition, not a
 *    secret local-part. Each row stores only the tenant id and that tenant's
 *    HMAC of the full address.
 * 2. For each candidate tenant, recompute HMAC(tenant blind key, address) and
 *    keep the row whose stored HMAC matches. A different tenant's key does
 *    not match, so the local-part is not recoverable from the index.
 */
export function addressDomain(address: string): string {
  return address.trim().toLowerCase().split("@")[1] ?? "";
}

export function addressBlind(tenantId: string, address: string): string {
  return blindIndex(tenantId, "address", address.trim().toLowerCase());
}

export async function publishAddress(db: MailQuery, tenantId: string, address: string): Promise<void> {
  assertTenantId(tenantId);
  const email = address.trim().toLowerCase();
  const domain = addressDomain(email);
  if (!domain) return;
  await db.query(
    `insert into cumulus_mail.address_routes (domain, tenant_id, address_bidx)
     values ($1, $2, $3) on conflict do nothing`,
    [domain, tenantId, addressBlind(tenantId, email)],
  );
}

/** Whether a mailbox's own address outranks other mailboxes' routes for it: only on Mail's own domain. */
export function ownsAddressOutright(address: string, platform = mailDomain()): boolean {
  return addressDomain(address) === platform.toLowerCase();
}

/**
 * A mailbox's own address is its own: any other mailbox's route for it (an alias someone took before this person's
 * Cumulus://ID existed) is removed, and this mailbox's route published. Run when a mailbox is provisioned or opened.
 */
export async function claimOwnAddress(db: MailQuery, tenantId: string, address: string): Promise<void> {
  assertTenantId(tenantId);
  const email = address.trim().toLowerCase();
  const domain = addressDomain(email);
  if (!domain) return;
  if (!ownsAddressOutright(email)) {
    // An own address off Mail's domain (a linked address Cumulus://ID verified, say ceo@acme.example) is not Mail's
    // to hand out: it never takes another mailbox's alias or catch-all there (the mailbox that verified that domain
    // keeps it), and is routed here only while nobody else routes it.
    const holder = await findTenantByAddress(db, email);
    if (holder === null || holder === tenantId) await publishAddress(db, tenantId, email);
    return;
  }
  const rows = await db.query<{ tenant_id: string; address_bidx: string }>(
    `select tenant_id, address_bidx from cumulus_mail.address_routes where domain = $1 and tenant_id <> $2`,
    [domain, tenantId],
  );
  for (const row of rows) {
    try {
      assertTenantId(row.tenant_id);
    } catch {
      continue;
    }
    if (addressBlind(row.tenant_id, email) === row.address_bidx) {
      await db.query(`delete from cumulus_mail.address_routes where domain = $1 and tenant_id = $2 and address_bidx = $3`, [domain, row.tenant_id, row.address_bidx]);
      // And the alias itself, so a later save of that mailbox can't publish it again (say after this owner's
      // account is deleted and its own route cleared).
      await db.query(`delete from cumulus_mail.aliases where tenant_id = $1 and address_bidx = $2`, [row.tenant_id, row.address_bidx]);
    }
  }
  await publishAddress(db, tenantId, email);
}

/** How long a mailbox's own-address claim stands before an open checks the domain's routes again. */
export const OWN_ADDRESS_RECHECK_MS = 10 * 60_000;
const ownClaims = new Map<string, number>();

/**
 * claimOwnAddress, as every mailbox open runs it, without scanning the domain's routes on every request:
 * when this process claimed the address in the last OWN_ADDRESS_RECHECK_MS and the mailbox's own route is
 * still there (one primary-key lookup), nothing needs doing. Saves and alias checks never route a mailbox's
 * own address to anyone else, so the full check is a periodic repair, not a per-request need.
 */
export async function keepOwnAddress(db: MailQuery, tenantId: string, address: string, now = Date.now()): Promise<void> {
  assertTenantId(tenantId);
  const email = address.trim().toLowerCase();
  const key = `${tenantId}\0${email}`;
  const at = ownClaims.get(key);
  if (at !== undefined && now - at < OWN_ADDRESS_RECHECK_MS && (await hasOwnRoute(db, tenantId, email))) return;
  await claimOwnAddress(db, tenantId, email);
  if (ownClaims.size >= 10_000) ownClaims.clear();
  ownClaims.set(key, now);
}

/** Whether this mailbox's own route row for the address exists: one primary-key lookup, no domain scan. */
export async function hasOwnRoute(db: MailQuery, tenantId: string, address: string): Promise<boolean> {
  const email = address.trim().toLowerCase();
  const domain = addressDomain(email);
  if (!domain) return false;
  const own = await db.query<{ tenant_id: string }>(
    `select tenant_id from cumulus_mail.address_routes where domain = $1 and tenant_id = $2 and address_bidx = $3`,
    [domain, tenantId, addressBlind(tenantId, email)],
  );
  return own.length > 0;
}

/** Forget recent own-address claims (tests). */
export function resetOwnAddressClaims(): void {
  ownClaims.clear();
}

/** Replace every routed address for one tenant. The mailbox address is included. */
export async function replaceRoutedAddresses(db: MailQuery, tenantId: string, addresses: string[]): Promise<void> {
  assertTenantId(tenantId);
  await db.query(`delete from cumulus_mail.address_routes where tenant_id = $1`, [tenantId]);
  for (const address of addresses) await publishAddress(db, tenantId, address);
}

async function matchRoute(db: MailQuery, email: string): Promise<string | null> {
  const domain = addressDomain(email);
  if (!domain) return null;
  const rows = await db.query<{ tenant_id: string; address_bidx: string }>(
    `select tenant_id, address_bidx from cumulus_mail.address_routes where domain = $1`,
    [domain],
  );
  for (const row of rows) {
    try {
      assertTenantId(row.tenant_id);
    } catch {
      continue;
    }
    if (addressBlind(row.tenant_id, email) === row.address_bidx) return row.tenant_id;
  }
  return null;
}

export async function findTenantByAddress(db: MailQuery, address: string): Promise<string | null> {
  const email = address.trim().toLowerCase();
  if (!email) return null;
  const exact = await matchRoute(db, email);
  if (exact) return exact;
  const base = stripPlus(email);
  if (base !== email) {
    const plus = await matchRoute(db, base);
    if (plus) return plus;
  }
  const domain = addressDomain(email);
  if (!domain) return null;
  return matchRoute(db, catchAllAddress(domain));
}

/** The mailbox that owns this exact address (or its +tag base), never a domain's catch-all. */
export async function findOwnerOfAddress(db: MailQuery, address: string): Promise<string | null> {
  const email = address.trim().toLowerCase();
  if (!email) return null;
  return (await matchRoute(db, email)) ?? (stripPlus(email) !== email ? matchRoute(db, stripPlus(email)) : null);
}

export async function addressOwnedByOther(db: MailQuery, address: string, tenantId: string): Promise<boolean> {
  const owner = await findTenantByAddress(db, address);
  return owner !== null && owner !== tenantId;
}
