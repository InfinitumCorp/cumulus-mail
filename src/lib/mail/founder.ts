import { TenantAccessError } from "../storage/adapter.ts";
import { mailDomain, mailboxAddress } from "./domain.ts";
import { findOwnerOfAddress, publishAddress, addressBlind } from "./directory.ts";
import { sealText } from "./field-crypto.ts";
import type { MailQuery } from "./query.ts";
import { readProfile } from "./records.ts";
import type { MailProfile } from "./snapshot.ts";

/**
 * William Aaron Turner's Cumulus://ID. This is the forever admin identity for
 * Infinitum products. The value is the public account id from Cumulus://ID
 * (`cid.accounts.cid`), not a secret.
 *
 * His username on that identity is `williamaaronturner`, so Cumulus://ID issues
 * `williamaaronturner@cumuluscloud.app`. The mailbox people use is
 * `william@cumuluscloud.app`. `Willaim@cumulusmail.app` was a typo: the local
 * part is `william`, and `cumulusmail.app` is not a registered domain.
 */
export const FOUNDER_CID = "cid_2ac15695-fc4b-4c78-8edf-f9ca6267783a";
export const FOUNDER_NAME = "William Aaron Turner";
/** Typed address on a domain that is not registered. Stored as an alias only. */
export const FOUNDER_UNREGISTERED_ALIAS = "william@cumulusmail.app";

export function isFounderTenant(tenantId: string): boolean {
  return tenantId === FOUNDER_CID;
}

/** Primary address on the live mail domain (`MAIL_DOMAIN`, default cumuluscloud.app). */
export function founderAddress(): string {
  return mailboxAddress("william");
}

/**
 * The address Cumulus://ID already issued from the username. Mail to it belongs
 * to the same mailbox, so a login does not open a second, empty one.
 */
export function founderIssuedAddress(): string {
  return mailboxAddress("williamaaronturner");
}

export function founderAliases(): string[] {
  return [founderIssuedAddress(), FOUNDER_UNREGISTERED_ALIAS];
}

export function isFounderAddress(email: string): boolean {
  const value = email.trim().toLowerCase();
  return value === founderAddress() || founderAliases().includes(value);
}

/** Profile used for the admin mailbox. Address and name do not follow the token's username. */
export function founderProfile(base?: MailProfile): MailProfile {
  return {
    name: FOUNDER_NAME,
    email: founderAddress(),
    cid: `cid:${FOUNDER_CID}`,
    plan: base?.plan ?? "Plus",
    quotaGb: base?.quotaGb ?? 15,
    limits: base?.limits,
  };
}

/**
 * Another mailbox may not take the admin addresses. The primary address is
 * claimed by provision; the aliases are claimed by `ensureFounderMailbox`.
 */
export function assertFounderAddressAvailable(tenantId: string, email: string): void {
  if (isFounderAddress(email) && !isFounderTenant(tenantId)) {
    throw new TenantAccessError("That address belongs to another mailbox");
  }
}

/**
 * Create the admin mailbox if it is missing, and keep its address and aliases
 * in place. Safe to run on every inbound message and every cron tick: a second
 * call does not reset mail, settings, or a display name the owner has chosen.
 * Does not require a Cumulus://ID login.
 */
export async function ensureFounderMailbox(db: MailQuery): Promise<void> {
  const { provisionMailbox } = await import("./seed.ts");
  const profile = founderProfile();
  await provisionMailbox(db, FOUNDER_CID, profile);

  const stored = await readProfile(db, FOUNDER_CID);
  if (!stored) return;
  const name = stored.name === "williamaaronturner" || stored.name === "william" || stored.name === FOUNDER_CID
    ? FOUNDER_NAME
    : stored.name || FOUNDER_NAME;
  if (stored.email !== profile.email || stored.name !== name || stored.cid !== profile.cid) {
    await db.query(
      `update cumulus_mail.mailboxes
          set address = $2, address_bidx = $3, display_name = $4, cid = $5
        where tenant_id = $1`,
      [
        FOUNDER_CID,
        sealText(FOUNDER_CID, profile.email),
        addressBlind(FOUNDER_CID, profile.email),
        sealText(FOUNDER_CID, name),
        profile.cid,
      ],
    );
    await publishAddress(db, FOUNDER_CID, profile.email);
  }

  for (const alias of founderAliases()) {
    if (alias === profile.email) continue;
    const owner = await findOwnerOfAddress(db, alias);
    if (owner && owner !== FOUNDER_CID) continue;
    await db.query(
      `insert into cumulus_mail.aliases (tenant_id, address, address_bidx) values ($1, $2, $3)
       on conflict (tenant_id, address_bidx) do nothing`,
      [FOUNDER_CID, sealText(FOUNDER_CID, alias), addressBlind(FOUNDER_CID, alias)],
    );
    await publishAddress(db, FOUNDER_CID, alias);
  }
}
