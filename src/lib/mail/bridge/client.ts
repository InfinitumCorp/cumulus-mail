/**
 * The local bridge's client for the server's bridge API (`/api/bridge/*`). Read calls only: this client
 * has no method that writes mail. The token is an app password (`cmb_…`) with `imap:read` scope.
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

export interface BridgeApi {
  folders(): Promise<BridgeFolderInfo[]>;
  sync(folder: string, sinceModseq: number): Promise<SyncPage>;
  fetch(folder: string, uids: number[]): Promise<{ messages: FetchedMail[]; more: number[] }>;
  search(folder: string, criteria: BridgeSearchCriteria): Promise<{ uids: number[] }>;
  idle(folder: string, sinceModseq: number, signal?: AbortSignal): Promise<{ changed: boolean }>;
}

export class BridgeApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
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
  async function call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetcher(new URL(path, base), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw new BridgeApiError(`${path} answered ${response.status}`, response.status);
    return (await response.json()) as T;
  }
  return {
    folders: async () => (await call<{ folders: BridgeFolderInfo[] }>("/api/bridge/folders", {})).folders,
    sync: (folder, sinceModseq) => call<SyncPage>("/api/bridge/sync", { folder, sinceModseq }),
    fetch: (folder, uids) => call("/api/bridge/fetch", { folder, uids }),
    search: (folder, criteria) => call("/api/bridge/search", { folder, criteria }),
    idle: (folder, sinceModseq, signal) => call("/api/bridge/idle", { folder, sinceModseq }, signal),
  };
}
