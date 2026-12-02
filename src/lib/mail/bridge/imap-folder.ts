/**
 * One folder as the bridge holds it: UIDs in order (sequence number = index + 1), flags and dates, kept
 * current from the server's incremental sync, and a small cache of message bytes.
 */
import type { BridgeApi } from "./client.ts";
import type { BridgeFolderInfo } from "./folders.ts";

export type FolderView = {
  info: BridgeFolderInfo;
  uidvalidity: number;
  uidNext: number;
  modseq: number;
  uids: number[];
  flags: Map<number, string[]>;
  dates: Map<number, string>;
};

/** What changed on a refresh, as IMAP untagged responses need it. */
export type FolderDelta = { expunged: number[]; exists: boolean; flagChanged: number[]; rebuilt: boolean };

export async function loadFolder(api: BridgeApi, info: BridgeFolderInfo): Promise<FolderView> {
  const view: FolderView = { info, uidvalidity: 0, uidNext: 1, modseq: 0, uids: [], flags: new Map(), dates: new Map() };
  await refreshFolder(api, view);
  return view;
}

/**
 * Apply every change since the view's modseq. Returns sequence numbers to EXPUNGE (each relative to the
 * list as it stands after the ones before it, as IMAP sends them), whether EXISTS changed, and UIDs whose
 * flags changed. A new UIDVALIDITY rebuilds the view from nothing.
 */
export async function refreshFolder(api: BridgeApi, view: FolderView): Promise<FolderDelta> {
  const delta: FolderDelta = { expunged: [], exists: false, flagChanged: [], rebuilt: false };
  const before = view.uids.length;
  for (let guard = 0; guard < 10_000; guard += 1) {
    const page = await api.sync(view.info.id, view.modseq);
    if (view.uidvalidity && page.uidvalidity !== view.uidvalidity) {
      view.uids = [];
      view.flags.clear();
      view.dates.clear();
      view.modseq = 0;
      view.uidvalidity = page.uidvalidity;
      delta.exists = true;
      delta.rebuilt = true;
      continue;
    }
    view.uidvalidity = page.uidvalidity;
    view.uidNext = page.uidNext;
    const known = new Set(view.uids);
    for (const change of page.changes) {
      if (change.expunged) {
        if (!known.has(change.uid)) continue;
        const index = view.uids.indexOf(change.uid);
        delta.expunged.push(index + 1);
        view.uids.splice(index, 1);
        known.delete(change.uid);
        view.flags.delete(change.uid);
        view.dates.delete(change.uid);
        continue;
      }
      if (!known.has(change.uid)) {
        // UIDs only grow, but a page is ordered by modseq: keep the list sorted.
        const at = view.uids.findIndex((uid) => uid > change.uid);
        if (at < 0) view.uids.push(change.uid);
        else view.uids.splice(at, 0, change.uid);
        known.add(change.uid);
      } else if ((view.flags.get(change.uid) ?? []).join(" ") !== (change.flags ?? []).join(" ")) {
        delta.flagChanged.push(change.uid);
      }
      view.flags.set(change.uid, change.flags ?? []);
      if (change.internalDate) view.dates.set(change.uid, change.internalDate);
    }
    view.modseq = page.modseq;
    if (!page.more) break;
  }
  delta.exists = delta.exists || view.uids.length !== before - delta.expunged.length;
  return delta;
}

/** Messages by UID, a few dozen at a time; the bytes are a binary string (one character per octet). */
export class MessageCache {
  private entries = new Map<string, string>();
  private readonly limit: number;
  private readonly maxBytes: number;
  private bytes = 0;
  /** At most `limit` messages and `maxBytes` octets kept; the oldest go first. */
  constructor(limit = 64, maxBytes = 64 * 1024 * 1024) {
    this.limit = limit;
    this.maxBytes = maxBytes;
  }

  private remember(key: string, bytes: string): void {
    const old = this.entries.get(key);
    if (old !== undefined) {
      this.bytes -= old.length;
      this.entries.delete(key);
    }
    // A message bigger than the whole budget is served but not kept.
    if (bytes.length > this.maxBytes) return;
    this.entries.set(key, bytes);
    this.bytes += bytes.length;
    while (this.entries.size > this.limit || this.bytes > this.maxBytes) {
      const [oldest, value] = this.entries.entries().next().value!;
      this.entries.delete(oldest);
      this.bytes -= value.length;
    }
  }

  /** Octets held, for tests. */
  get size(): { messages: number; bytes: number } {
    return { messages: this.entries.size, bytes: this.bytes };
  }

  async get(api: BridgeApi, view: FolderView, uids: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    const key = (uid: number) => `${view.info.id}:${view.uidvalidity}:${uid}`;
    let missing: number[] = [];
    for (const uid of uids) {
      const hit = this.entries.get(key(uid));
      if (hit !== undefined) out.set(uid, hit);
      else missing.push(uid);
    }
    for (let guard = 0; missing.length && guard < 1000; guard += 1) {
      const batch = missing.slice(0, 50);
      const answer = await api.fetch(view.info.id, batch);
      for (const message of answer.messages) {
        const bytes = Buffer.from(message.rfc822Base64, "base64").toString("latin1");
        out.set(message.uid, bytes);
        this.remember(key(message.uid), bytes);
      }
      const retry = new Set(answer.more);
      // A UID the server did not answer and did not defer is gone: do not ask again.
      missing = [...batch.filter((uid) => retry.has(uid)), ...missing.slice(50)];
      if (!answer.messages.length && retry.size) break;
    }
    return out;
  }
}
