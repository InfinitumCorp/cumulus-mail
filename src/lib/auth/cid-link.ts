import { CUMULUS_ID_PROVIDER_ID } from "./cumulus-id.ts";

type LinkedAccount = { providerId: string; accountId: string };

const isCumulusId = (providerId: string) => providerId === CUMULUS_ID_PROVIDER_ID || providerId.startsWith(`${CUMULUS_ID_PROVIDER_ID}-`);

/**
 * Whether linking `incoming` would attach a second Cumulus ID to a user that already has one. Sign-in links by the
 * verified email (accountLinking trusts Cumulus ID), so an address the issuer gave out again after the first account
 * was deleted would otherwise reach the earlier person's stored mail. The "sign in" and "create" providers are one
 * Cumulus ID (same accountId) and link freely; other providers are not judged here.
 */
export function linksAnotherCumulusId(existing: readonly LinkedAccount[], incoming: LinkedAccount): boolean {
  if (!isCumulusId(incoming.providerId)) return false;
  return existing.some((account) => isCumulusId(account.providerId) && account.accountId !== incoming.accountId);
}
