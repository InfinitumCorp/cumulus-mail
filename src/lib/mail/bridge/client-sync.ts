/**
 * The local bridge's side of `POST /api/bridge/sync` (docs/imap-bridge.md S3): poll one folder, page by
 * page, and merge the changes into the in-memory folder the IMAP core serves.
 *
 * The sync answer carries UIDs and message ids only; raw bodies (S4) are not served yet, so a new message
 * appears with a placeholder subject and an empty body. What the client does get right already: the UID
 * list, expunges, UIDVALIDITY changes (full resync) and UIDNEXT.
 *
 * Pure apart from the injected `fetch`, so it is tested without a network or a server.
 */
import type { BridgeFolder, BridgeMail } from "./imap-core.ts";

export type SyncChange = { uid: number; messageId: string; modseq: number; expunged: boolean };
export type SyncPage = { folder: string; uidvalidity: number; uidNext: number; modseq: number; more: boolean; changes: SyncChange[] };

/** What the bridge remembers per folder between polls. */
export type FolderSync = { folder: BridgeFolder; remote: string; modseq: number };

/** A runaway server answering `more: true` forever must not keep the bridge in a loop. */
export const MAX_PAGES_PER_POLL = 50;
/** Largest sync answer the bridge reads (a page is a few hundred small rows). */
export const MAX_SYNC_BYTES = 4 * 1024 * 1024;

const TOKEN = /^cmb_[A-Za-z0-9_-]{16,200}$/;

/**
 * The Mail origin the bridge talks to: https only, except plain http to this computer (a dev server).
 * Anything else would send the app password in clear text or to a path the user did not choose.
 */
export function bridgeOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("MAIL_BRIDGE_ORIGIN must be a URL such as https://mail.cumuluscloud.app");
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("MAIL_BRIDGE_ORIGIN must use https (plain http only to this computer)");
  }
  if (url.username || url.password) throw new Error("MAIL_BRIDGE_ORIGIN must not carry credentials");
  return url.origin;
}

/** True for a token shaped like an app password, so a typo fails at start-up rather than as endless 401s. */
export function validBridgeToken(token: string): boolean {
  return TOKEN.test(token);
}

function placeholder(change: SyncChange): BridgeMail {
  const id = change.messageId.replace(/[^\x20-\x7e]/g, "").slice(0, 120);
  return { uid: change.uid, subject: `(message ${id})`, from: "", to: "", body: "", seen: false, bytes: 0 };
}

function isPage(value: unknown): value is SyncPage {
  if (!value || typeof value !== "object") return false;
  const page = value as Record<string, unknown>;
  const whole = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return (
    whole(page.uidvalidity) &&
    whole(page.uidNext) &&
    whole(page.modseq) &&
    typeof page.more === "boolean" &&
    Array.isArray(page.changes) &&
    page.changes.every((row) => {
      const r = row as Record<string, unknown>;
      return !!r && whole(r.uid) && (r.uid as number) > 0 && typeof r.messageId === "string" && whole(r.modseq) && typeof r.expunged === "boolean";
    })
  );
}

/**
 * Merge one page into the folder state. A new UIDVALIDITY drops every cached message (the client must
 * resync, RFC 3501 §2.3.1.1); an expunged row removes its UID; a live row adds it (or keeps the
 * existing entry, which may already hold a fetched body). Returns a new state; the input is not changed.
 */
export function applySyncPage(state: FolderSync, page: SyncPage): FolderSync {
  const reset = (state.folder.uidValidity ?? 0) !== page.uidvalidity;
  const byUid = new Map<number, BridgeMail>();
  if (!reset) for (const mail of state.folder.messages) byUid.set(mail.uid, mail);
  for (const change of page.changes) {
    if (change.expunged) byUid.delete(change.uid);
    else if (!byUid.has(change.uid)) byUid.set(change.uid, placeholder(change));
  }
  const messages = [...byUid.values()].sort((a, b) => a.uid - b.uid);
  return {
    remote: state.remote,
    modseq: page.modseq,
    folder: { name: state.folder.name, uidValidity: page.uidvalidity || undefined, messages },
  };
}

export type PollOptions = { origin: string; token: string; fetch?: typeof fetch; signal?: AbortSignal };

export type PollResult = { state: FolderSync; pages: number; error?: string; retryAfterSeconds?: number };

/**
 * Poll one folder until the server says there is no more, at most MAX_PAGES_PER_POLL pages. A UIDVALIDITY
 * change mid-poll restarts from modseq 0. On any error the state merged so far is kept and the error is
 * reported, so the next poll resumes from the last good modseq.
 */
export async function pollFolder(state: FolderSync, options: PollOptions): Promise<PollResult> {
  const doFetch = options.fetch ?? fetch;
  const url = `${bridgeOrigin(options.origin)}/api/bridge/sync`;
  let current = state;
  for (let pages = 0; pages < MAX_PAGES_PER_POLL; ) {
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
        body: JSON.stringify({ folder: current.remote, sinceModseq: current.modseq }),
        redirect: "error",
        signal: options.signal,
      });
    } catch (error) {
      return { state: current, pages, error: `network: ${(error as Error).message}` };
    }
    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after"));
      return { state: current, pages, error: "rate_limited", retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : 60 };
    }
    if (!response.ok) return { state: current, pages, error: `http ${response.status}` };
    if (Number(response.headers.get("content-length") ?? "0") > MAX_SYNC_BYTES) return { state: current, pages, error: "too_large" };
    const text = await response.text();
    if (text.length > MAX_SYNC_BYTES) return { state: current, pages, error: "too_large" };
    let page: unknown;
    try {
      page = JSON.parse(text);
    } catch {
      return { state: current, pages, error: "bad_json" };
    }
    if (!isPage(page)) return { state: current, pages, error: "bad_page" };
    pages += 1;
    const known = current.folder.uidValidity ?? 0;
    if (known !== 0 && page.uidvalidity !== known && current.modseq !== 0) {
      // The folder was renumbered: this page is relative to old numbering. Start over from scratch.
      current = { ...current, modseq: 0, folder: { name: current.folder.name, messages: [], uidValidity: page.uidvalidity } };
      continue;
    }
    // A server that answers `more` without moving modseq forward would loop: stop after this page.
    const stuck = page.modseq <= current.modseq && page.changes.length > 0 && current.modseq !== 0;
    current = applySyncPage(current, page);
    if (!page.more || stuck) return { state: current, pages };
  }
  return { state: current, pages: MAX_PAGES_PER_POLL, error: "too_many_pages" };
}

/**
 * The server's system folders (see SYSTEM_FOLDERS in sync.ts) and how the bridge names them for IMAP clients.
 * Quarantine is shown as Junk so mail clients put it where people expect spam.
 */
export const BRIDGE_SYSTEM_FOLDERS: ReadonlyArray<{ remote: string; name: string; specialUse?: string }> = [
  { remote: "inbox", name: "INBOX" },
  { remote: "sent", name: "Sent", specialUse: "\\Sent" },
  { remote: "drafts", name: "Drafts", specialUse: "\\Drafts" },
  { remote: "archive", name: "Archive", specialUse: "\\Archive" },
  { remote: "trash", name: "Trash", specialUse: "\\Trash" },
  { remote: "quarantine", name: "Junk", specialUse: "\\Junk" },
];

/** Empty sync state for every system folder, in BRIDGE_SYSTEM_FOLDERS order. */
export function initialFolderSyncs(): FolderSync[] {
  return BRIDGE_SYSTEM_FOLDERS.map(({ remote, name, specialUse }) => ({
    remote,
    modseq: 0,
    folder: specialUse ? { name, messages: [], specialUse } : { name, messages: [] },
  }));
}

export type PollAllResult = { states: FolderSync[]; errors: Array<{ remote: string; error: string }>; retryAfterSeconds?: number };

/**
 * Poll each folder in turn. A folder's error does not stop the others (its last good state is kept), except
 * a 429: the token is rate limited as a whole, so the remaining folders keep their state untouched and the
 * caller waits Retry-After before the next round. The folder's name and special-use survive every poll.
 */
export async function pollAllFolders(states: FolderSync[], options: PollOptions): Promise<PollAllResult> {
  const next = [...states];
  const errors: PollAllResult["errors"] = [];
  for (let i = 0; i < next.length; i += 1) {
    const before = next[i];
    const result = await pollFolder(before, options);
    const folder = before.folder.specialUse ? { ...result.state.folder, specialUse: before.folder.specialUse } : result.state.folder;
    next[i] = { ...result.state, folder };
    if (result.error) {
      errors.push({ remote: before.remote, error: result.error });
      if (result.retryAfterSeconds) return { states: next, errors, retryAfterSeconds: result.retryAfterSeconds };
    }
  }
  return { states: next, errors };
}
