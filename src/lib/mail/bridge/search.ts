/**
 * The bridge's search (docs/imap-bridge.md S5): IMAP `UID SEARCH` over one folder, answered from the
 * encrypted word index (search.ts) and the message flags. The database still never sees a plaintext word:
 * each criterion's words are blinded with the tenant key and matched against that field's HMACs.
 *
 * Documented limit: IMAP SEARCH is a substring match, this is a whole-word match. `SUBJECT invo` finds
 * nothing; `SUBJECT invoice` finds "Your invoice". Every word of a criterion must be present (AND), and
 * every criterion must hold (AND), as in IMAP. Mail sealed end-to-end (zero-access, PGP) has no body words.
 *
 * Read-only: nothing here writes mail.
 */
import { assertTenantId } from "../../storage/adapter.ts";
import type { MailQuery } from "../query.ts";
import { tokenize, wordBlind } from "../search.ts";

/** IMAP SEARCH keys the bridge maps. Text keys take words; the rest are flags and dates. */
export type BridgeSearchCriteria = {
  /** IMAP TEXT: anywhere in the message (subject, sender, recipients, body). */
  text?: string;
  subject?: string;
  from?: string;
  /** IMAP TO and CC both land here: the index keeps recipients as one field. */
  to?: string;
  body?: string;
  seen?: boolean;
  flagged?: boolean;
  /** IMAP SINCE / BEFORE: `YYYY-MM-DD`, on the message's date (UTC). SINCE is inclusive, BEFORE is not. */
  since?: string;
  before?: string;
};

/** At most this many words per criterion and this many UIDs in an answer (newest kept). */
export const SEARCH_MAX_TERMS = 8;
export const SEARCH_MAX_RESULTS = 10_000;

const TEXT_KEYS = { text: "all_words", subject: "subject", from: "sender", to: "recipients", body: "body" } as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export type SearchCriteriaError = { error: string };

/** Checks a request body's criteria. Unknown keys are refused, so a client never thinks a key was applied. */
export function parseCriteria(input: unknown): BridgeSearchCriteria | SearchCriteriaError {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "bad_criteria" };
  const out: BridgeSearchCriteria = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (key in TEXT_KEYS) {
      if (typeof value !== "string" || value.length > 1000) return { error: `bad_${key}` };
      out[key as keyof typeof TEXT_KEYS] = value;
    } else if (key === "seen" || key === "flagged") {
      if (typeof value !== "boolean") return { error: `bad_${key}` };
      out[key] = value;
    } else if (key === "since" || key === "before") {
      if (typeof value !== "string" || !DAY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) return { error: `bad_${key}` };
      out[key] = value;
    } else {
      return { error: "unsupported_key" };
    }
  }
  return out;
}

export type BridgeSearchResult = {
  folder: string;
  /** Matching UIDs, ascending, as IMAP `* SEARCH` lists them. */
  uids: number[];
  /** True when more than SEARCH_MAX_RESULTS matched and only the newest were kept. */
  truncated: boolean;
};

export async function searchByUid(
  db: MailQuery,
  tenantId: string,
  folder: string,
  criteria: BridgeSearchCriteria,
): Promise<BridgeSearchResult> {
  assertTenantId(tenantId);
  const params: unknown[] = [tenantId, folder];
  const where: string[] = [];
  for (const [key, column] of Object.entries(TEXT_KEYS) as Array<[keyof typeof TEXT_KEYS, string]>) {
    const value = criteria[key];
    if (value === undefined) continue;
    const terms = tokenize(value, SEARCH_MAX_TERMS);
    // A criterion with no searchable word (only punctuation, one letter) matches nothing, as a substring
    // search for it could not be answered honestly from a word index.
    if (!terms.length) return { folder, uids: [], truncated: false };
    params.push(terms.map((term) => wordBlind(tenantId, term)));
    where.push(`w.${column} @> $${params.length}::text[]`);
  }
  if (criteria.seen !== undefined) {
    params.push(!criteria.seen);
    where.push(`m.unread = $${params.length}`);
  }
  if (criteria.flagged !== undefined) {
    params.push(criteria.flagged);
    where.push(`m.starred = $${params.length}`);
  }
  // sent_at is an ISO string, so day bounds compare as text.
  if (criteria.since) {
    params.push(`${criteria.since}T00:00:00.000Z`);
    where.push(`m.sent_at >= $${params.length}`);
  }
  if (criteria.before) {
    params.push(`${criteria.before}T00:00:00.000Z`);
    where.push(`m.sent_at < $${params.length}`);
  }
  const needsWords = where.some((clause) => clause.startsWith("w."));
  params.push(SEARCH_MAX_RESULTS + 1);
  const rows = await db.query<{ uid: number | string }>(
    `select u.uid from cumulus_mail.message_uids u
       join cumulus_mail.messages m on m.tenant_id = u.tenant_id and m.id = u.message_id and m.folder = u.folder
       ${needsWords ? "join cumulus_mail.message_words w on w.tenant_id = u.tenant_id and w.message_id = u.message_id" : ""}
      where u.tenant_id = $1 and u.folder = $2 and u.expunged = false
        ${where.map((clause) => `and ${clause}`).join(" ")}
      order by u.uid desc
      limit $${params.length}`,
    params,
  );
  const truncated = rows.length > SEARCH_MAX_RESULTS;
  const uids = rows.slice(0, SEARCH_MAX_RESULTS).map((row) => Number(row.uid)).sort((a, b) => a - b);
  return { folder, uids, truncated };
}
