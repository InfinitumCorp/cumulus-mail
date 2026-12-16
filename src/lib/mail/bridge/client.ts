/**
 * The local bridge's side of the two read routes (docs/imap-bridge.md): it keeps a cache of each folder from
 * `POST /api/bridge/sync` and `POST /api/bridge/messages`, and answers IMAP lines from it.
 *
 * Runs on the user's computer under plain Node (type stripping), so: relative imports only, and nothing from
 * the server side of the app. It calls no write route.
 */
import { folderUpdates, imapStep, mailboxArgument, parseImap, type BridgeFolder, type BridgeMail, type ImapSession } from "./imap-core.ts";

export const DEFAULT_SERVER = "https://mail.cumuluscloud.app";

/** IMAP mailbox name to the app's folder id. Quarantine is left out: held mail stays in the web app. */
export const BRIDGE_MAILBOXES: ReadonlyArray<readonly [imap: string, folder: string]> = [
  ["INBOX", "inbox"],
  ["Sent", "sent"],
  ["Drafts", "drafts"],
  ["Archive", "archive"],
  ["Trash", "trash"],
];

/** UIDs per message read: the server's `MAX_READ_UIDS`. */
export const READ_BATCH = 50;
const REQUEST_TIMEOUT_MS = 30_000;
const RATE_RETRIES = 5;

/**
 * The server the token is sent to. HTTPS only, so the token never crosses a network in clear; plain HTTP is
 * accepted for a loopback development server. Only the origin is used.
 */
export function bridgeServer(value: string | undefined): string {
  const url = new URL(value?.trim() || DEFAULT_SERVER);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("MAIL_BRIDGE_URL must be an https:// address");
  }
  if (url.username || url.password) throw new Error("MAIL_BRIDGE_URL must not contain a user name or password");
  return url.origin;
}

/** A failed call to the server. `status` is 0 when there was no usable answer. Never carries the token. */
export class BridgeApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Cached = { uidvalidity: number; uidnext: number; modseq: number; messages: Map<number, BridgeMail> };

type ApiOptions = {
  server: string;
  token: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
};

const isUid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** A message as the IMAP core can render it, or null: a bad answer must not throw inside a connection. */
function bridgeMail(value: unknown): BridgeMail | null {
  const mail = value as Partial<BridgeMail> | null;
  if (!mail || !isUid(mail.uid)) return null;
  const { uid, subject, from, to, cc, body, at } = mail;
  if (typeof subject !== "string" || typeof from !== "string" || typeof to !== "string" || typeof body !== "string") return null;
  return { uid, subject, from, to, cc: typeof cc === "string" ? cc : undefined, body, seen: mail.seen === true, bytes: Number(mail.bytes) || 0, at: typeof at === "string" ? at : undefined };
}

/** The mailbox as the server has it, cached per folder and brought up to date on request. */
export function createBridgeMailbox(options: ApiOptions) {
  const send = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const cache = new Map<string, Cached>();
  const running = new Map<string, Promise<unknown>>();

  async function call(path: string, body: unknown): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await send(`${options.server}${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          // A redirect could point anywhere; the token goes to the configured server only.
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw new BridgeApiError(0, "the server could not be reached");
      }
      if (response.status === 429 && attempt < RATE_RETRIES) {
        const seconds = Number(response.headers.get("retry-after")) || 5;
        await sleep(Math.min(Math.max(1, seconds), 60) * 1000);
        continue;
      }
      if (!response.ok) throw new BridgeApiError(response.status, `the server answered ${response.status}`);
      const parsed: unknown = await response.json().catch(() => null);
      if (!parsed || typeof parsed !== "object") throw new BridgeApiError(0, "the server sent an unreadable answer");
      return parsed as Record<string, unknown>;
    }
  }

  /** Read these UIDs into the cache. One that is gone by now is dropped. */
  async function readMessages(folder: string, state: Cached, uids: number[]): Promise<void> {
    let wanted = uids;
    while (wanted.length > 0) {
      const batch = wanted.slice(0, READ_BATCH);
      const answer = await call("/api/bridge/messages", { folder, uids: batch });
      if (answer.uidvalidity !== state.uidvalidity) {
        cache.delete(folder);
        throw new BridgeApiError(0, "the folder was renumbered while it was being read");
      }
      const deferred = (Array.isArray(answer.deferred) ? answer.deferred : []).filter(isUid);
      if (deferred.length >= batch.length) throw new BridgeApiError(0, "the server returned no messages");
      for (const uid of batch) if (!deferred.includes(uid)) state.messages.delete(uid);
      for (const item of Array.isArray(answer.messages) ? answer.messages : []) {
        const mail = bridgeMail(item);
        if (mail && batch.includes(mail.uid)) state.messages.set(mail.uid, mail);
      }
      wanted = [...deferred, ...wanted.slice(batch.length)];
    }
  }

  async function update(folder: string): Promise<void> {
    for (;;) {
      let state = cache.get(folder);
      const since = state?.modseq ?? 0;
      const answer = await call("/api/bridge/sync", { folder, sinceModseq: since });
      const { uidvalidity, uidNext, modseq, changes } = answer;
      if (!Number.isSafeInteger(uidvalidity) || !Number.isSafeInteger(modseq) || !Array.isArray(changes)) {
        throw new BridgeApiError(0, "the server sent an unreadable answer");
      }
      if (state && state.uidvalidity !== uidvalidity) {
        // New numbering: every cached UID is meaningless. Start again from nothing.
        cache.delete(folder);
        continue;
      }
      state ??= { uidvalidity: uidvalidity as number, uidnext: 1, modseq: 0, messages: new Map() };
      cache.set(folder, state);
      if (isUid(uidNext)) state.uidnext = uidNext;
      const changed: number[] = [];
      for (const row of changes as Array<{ uid?: unknown; expunged?: unknown } | null>) {
        if (!row || !isUid(row.uid)) continue;
        if (row.expunged === true) state.messages.delete(row.uid);
        else changed.push(row.uid);
      }
      await readMessages(folder, state, changed);
      // Only now: had a read failed, the next refresh must ask for these changes again.
      state.modseq = modseq as number;
      if (answer.more !== true || state.modseq <= since) return;
    }
  }

  /** What is cached for a folder, in UID order, or null when it has never been read. A copy. */
  function snapshot(folder: string): { uidvalidity: number; uidnext: number; messages: BridgeMail[] } | null {
    const state = cache.get(folder);
    if (!state) return null;
    return { uidvalidity: state.uidvalidity, uidnext: state.uidnext, messages: [...state.messages.values()].sort((a, b) => a.uid - b.uid) };
  }

  /** Bring a folder up to date. One refresh of a folder runs at a time. */
  function refresh(folder: string): Promise<void> {
    const next = (running.get(folder) ?? Promise.resolve()).catch(() => undefined).then(() => update(folder));
    running.set(folder, next);
    return next;
  }

  return { refresh, snapshot };
}

export type BridgeMailbox = ReturnType<typeof createBridgeMailbox>;

/**
 * One IMAP connection: a line in, server lines out. SELECT, EXAMINE and STATUS refresh the folder first, as do NOOP
 * and CHECK for the selected one. Each
 * connection holds its own copy of what it selected, so neither a refresh made for another client nor its own
 * STATUS can shift the sequence numbers it is using. Feed lines one at a time, awaiting each. While the client
 * idles, `poll()` brings its copy up to date and returns what to tell it.
 */
export function bridgeConnection(mailbox: BridgeMailbox, password: string, report: (message: string) => void = () => {}) {
  const session: ImapSession = { authed: false, folder: null };
  const folders: BridgeFolder[] = BRIDGE_MAILBOXES.map(([name]) => ({ name, messages: [] }));

  async function step(line: string): Promise<string[]> {
    const parsed = parseImap(line);
    // NOOP and CHECK are how a client that does not idle asks for news (RFC 3501 §6.1.2).
    if (session.authed && !session.closed && !session.idle && parsed && ["NOOP", "CHECK"].includes(parsed.command)) {
      const updates = await catchUp();
      // After a BYE there is nothing more to answer.
      if (session.closed) return updates;
      return [...updates, ...imapStep(session, line, password, folders)];
    }
    // Nothing is asked of the server for a client that has not logged in.
    if (session.authed && !session.closed && !session.idle && parsed && ["SELECT", "EXAMINE", "STATUS"].includes(parsed.command)) {
      const status = parsed.command === "STATUS";
      const wanted = mailboxArgument(parsed.rest)?.name.toLowerCase();
      const index = BRIDGE_MAILBOXES.findIndex(([name]) => name.toLowerCase() === wanted);
      if (index >= 0) {
        const [name, id] = BRIDGE_MAILBOXES[index]!;
        let failure: BridgeApiError | null = null;
        try {
          await mailbox.refresh(id);
        } catch (error) {
          failure = error instanceof BridgeApiError ? error : new BridgeApiError(0, "the folder could not be read");
          report(`${name}: ${failure.message}`);
        }
        const copy = mailbox.snapshot(id);
        // Offline or busy: the last copy is still useful. A refused token (revoked, expired) shows nothing.
        if (!copy || failure?.status === 401 || failure?.status === 403) {
          if (!status) session.folder = null;
          return [`${parsed.tag} NO ${failure?.message ?? "the folder could not be read"}`];
        }
        const fresh = { name, ...copy };
        // STATUS answers from the new copy without replacing the one this connection may have selected.
        if (status) return imapStep(session, line, password, folders.map((folder, i) => (i === index ? fresh : folder)));
        folders[index] = fresh;
      }
    }
    return imapStep(session, line, password, folders);
  }

  /**
   * Bring the copy of the selected mailbox up to date and return the untagged responses that say what changed.
   * `unwanted` is asked once the server has answered: if so, the copy and the client are left as they were.
   */
  async function catchUp(unwanted: () => boolean = () => false): Promise<string[]> {
    const index = BRIDGE_MAILBOXES.findIndex(([name]) => name === session.folder);
    if (index < 0) return [];
    const [name, id] = BRIDGE_MAILBOXES[index]!;
    let failure: BridgeApiError | null = null;
    try {
      await mailbox.refresh(id);
    } catch (error) {
      failure = error instanceof BridgeApiError ? error : new BridgeApiError(0, "the folder could not be read");
      report(`${name}: ${failure.message}`);
    }
    if (unwanted()) return [];
    if (failure?.status === 401 || failure?.status === 403) {
      session.closed = true;
      return [`* BYE ${failure.message}`];
    }
    // After a failed read the cache may hold only part of the changes: wait for a complete one.
    const copy = failure ? null : mailbox.snapshot(id);
    if (!copy) return [];
    const fresh = { name, ...copy };
    const updates = folderUpdates(folders[index]!, fresh);
    if (!updates) {
      session.closed = true;
      return ["* BYE the folder changed too much, connect again"];
    }
    folders[index] = fresh;
    return updates;
  }

  async function poll(): Promise<string[]> {
    const idle = session.idle;
    if (!idle || session.closed) return [];
    // DONE came while the server was being asked: nothing may follow the tagged answer unasked.
    return catchUp(() => session.idle !== idle);
  }

  /** `session` is for the socket owner: whether the client has logged in or idles, and whether to hang up. */
  /** Before the greeting: refuse LOGIN until STARTTLS. */
  function requireTls(): void {
    session.starttls = "required";
  }
  /** The socket is now read through TLS. */
  function tlsStarted(): void {
    session.starttls = undefined;
  }

  return Object.assign(step, { poll, requireTls, tlsStarted, session: session as Readonly<ImapSession> });
}
