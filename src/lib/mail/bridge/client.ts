/**
 * The local bridge's client for the server's bridge API (`/api/bridge/*`). The token is an app password
 * (`cmb_…`) with `imap:read` scope. `move`, `flags` and `append` need `imap:write` as well, and the server answers
 * them only while MAIL_BRIDGE_WRITE=on; the bridge calls them only when it was started with writes on.
 */
import type { BridgeFolderInfo } from "./folders.ts";
import type { BridgeSearchCriteria } from "./search.ts";

export type SyncPage = {
  folder: string;
  uidvalidity: number;
  uidNext: number;
  modseq: number;
  more: boolean;
  changes: Array<{ uid: number; messageId: string; modseq: number; expunged: boolean; flags?: string[]; internalDate?: string }>;
};

export type FetchedMail = { uid: number; flags: string[]; internalDate: string; rfc822Base64: string };

export type MoveAnswer = { uidvalidity: number; moved: Array<[number, number]> };
export type AppendAnswer = { uidvalidity: number; uid: number };
export type FlagsAnswer = { messages: Array<{ uid: number; flags: string[] }> };
export type SubmitAnswer = { messageId: string; duplicate: boolean; uidvalidity: number; uid: number };

export interface BridgeApi {
  folders(): Promise<BridgeFolderInfo[]>;
  sync(folder: string, sinceModseq: number): Promise<SyncPage>;
  fetch(folder: string, uids: number[]): Promise<{ messages: FetchedMail[]; more: number[] }>;
  search(folder: string, criteria: BridgeSearchCriteria): Promise<{ uids: number[] }>;
  idle(folder: string, sinceModseq: number, signal?: AbortSignal): Promise<{ changed: boolean }>;
  /** UID MOVE: `[source UID, destination UID]` for each message moved. */
  move?(from: string, to: string, uids: number[]): Promise<MoveAnswer>;
  /** STORE of \Seen / \Flagged; a flag left undefined is not touched. Answers each UID's flags afterwards. */
  flags?(folder: string, uids: number[], change: { seen?: boolean; flagged?: boolean }): Promise<FlagsAnswer>;
  /** APPEND of a raw RFC 822 message (Sent only, on the server's side). */
  append?(folder: string, raw: Uint8Array, flags: { seen: boolean; flagged: boolean }): Promise<AppendAnswer>;
  /** SMTP submission: the raw message and its envelope recipients (needs MAIL_BRIDGE_SUBMIT=on on the server). */
  submit?(raw: Uint8Array, recipients: string[]): Promise<SubmitAnswer>;
}

export class BridgeApiError extends Error {
  readonly status: number;
  /** The server's error code (`not_allowed`, `too_large`, …), when it sent one. */
  readonly code: string;
  constructor(message: string, status: number, code = "") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Only https, or http to this computer (a local dev server). */
export function checkServerUrl(value: string): URL {
  const url = new URL(value);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("The bridge talks to the server over https only (http only to this computer).");
  }
  return url;
}

export function httpBridgeApi(server: string, token: string, fetcher: typeof fetch = fetch): BridgeApi {
  const base = checkServerUrl(server);
  // A function declaration, not a generic arrow: the i18n extractor reads every file as TSX.
  async function send(path: string, body: BodyInit, type: string, signal?: AbortSignal): Promise<unknown> {
    const response = await fetcher(new URL(path, base), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": type },
      body,
      signal,
    });
    if (!response.ok) {
      const answer = (await response.json().catch(() => null)) as { error?: unknown } | null;
      const code = typeof answer?.error === "string" ? answer.error : "";
      throw new BridgeApiError(`${path} answered ${response.status}${code ? ` (${code})` : ""}`, response.status, code);
    }
    return response.json();
  }
  async function call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return (await send(path, JSON.stringify(body), "application/json", signal)) as T;
  }
  return {
    folders: async () => (await call<{ folders: BridgeFolderInfo[] }>("/api/bridge/folders", {})).folders,
    sync: (folder, sinceModseq) => call<SyncPage>("/api/bridge/sync", { folder, sinceModseq }),
    fetch: (folder, uids) => call("/api/bridge/fetch", { folder, uids }),
    search: (folder, criteria) => call("/api/bridge/search", { folder, criteria }),
    idle: (folder, sinceModseq, signal) => call("/api/bridge/idle", { folder, sinceModseq }, signal),
    move: (from, to, uids) => call("/api/bridge/move", { from, to, uids }),
    flags: (folder, uids, change) => call("/api/bridge/flags", { folder, uids, ...change }),
    append: async (folder, raw, flags) => {
      const query = new URLSearchParams({ folder, seen: flags.seen ? "1" : "0", flagged: flags.flagged ? "1" : "0" });
      return (await send(`/api/bridge/append?${query}`, new Blob([raw as BlobPart]), "message/rfc822")) as AppendAnswer;
    },
    submit: async (raw, recipients) => {
      const query = new URLSearchParams(recipients.map((rcpt) => ["rcpt", rcpt]));
      return (await send(`/api/bridge/submit?${query}`, new Blob([raw as BlobPart]), "message/rfc822")) as SubmitAnswer;
    },
  };
}
