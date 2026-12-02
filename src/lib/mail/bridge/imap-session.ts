/**
 * One IMAP connection of the local bridge: an IMAP4rev1 subset over the server's bridge API. Takes complete
 * commands (literals inlined) and answers response lines. Read-only unless the bridge was started with
 * writes on; then MOVE / UID MOVE (RFC 6851), STORE of \Seen and \Flagged, and APPEND to Sent work, with
 * UIDPLUS response codes. Other flags are not kept; deleting is a MOVE to Trash (STORE \Deleted is refused).
 */
import { BridgeApiError, type BridgeApi } from "./client.ts";
import type { BridgeFolderInfo } from "./folders.ts";
import { needsBytes, parseFetchItems, renderFetch } from "./imap-fetch.ts";
import { loadFolder, MessageCache, refreshFolder, type FolderView } from "./imap-folder.ts";
import { ImapParseError, imapString, parseCommand, parseSequenceSet, utf8Of, type ImapToken } from "./imap-parse.ts";
import { runSearch } from "./imap-search-run.ts";
import { decodeMailboxName, encodeMailboxName, parseSearch } from "./imap-util.ts";

export const CAPABILITIES = "IMAP4rev1 LITERAL+ SPECIAL-USE UNSELECT IDLE ID NAMESPACE";
/** With writes on: the most an APPEND literal may carry (the server's default cap). */
export const WRITE_COMMAND_OCTETS = 26 * 1024 * 1024;
const WRITES = new Set(["STORE", "COPY", "MOVE", "APPEND", "EXPUNGE", "CREATE", "DELETE", "RENAME", "SUBSCRIBE", "UNSUBSCRIBE"]);

/** Constant-time comparison of the offered password, whatever its length. */
export function sameSecret(offered: string, expected: string): boolean {
  const a = Buffer.from(offered, "utf8");
  const b = Buffer.from(expected, "utf8");
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0 && b.length > 0;
}

/**
 * Failed LOGINs across every connection of one bridge: after `max` in a window, every LOGIN is refused
 * until the window ends, so reconnecting does not reset a password-guessing run.
 */
export class LoginGuard {
  private failures: number[] = [];
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max = 10, windowMs = 60_000) {
    this.max = max;
    this.windowMs = windowMs;
  }
  blocked(now = Date.now()): boolean {
    this.failures = this.failures.filter((at) => now - at < this.windowMs);
    return this.failures.length >= this.max;
  }
  failed(now = Date.now()): void {
    this.failures.push(now);
  }
}

export class ImapSession {
  authed = false;
  closed = false;
  private failures = 0;
  private folders: BridgeFolderInfo[] | null = null;
  private view: FolderView | null = null;
  /** Every folder this connection has looked at, kept current incrementally (STATUS polls stay cheap). */
  private readonly views = new Map<string, FolderView>();

  private readonly api: BridgeApi;
  private readonly password: string;
  private readonly cache: MessageCache;
  /** Whether this listener can run STARTTLS; when it can, LOGIN waits for it. */
  private readonly tlsAvailable: boolean;
  /** TLS is up on this connection. */
  secure = false;
  /** Set by STARTTLS: the connection must start TLS right after writing the OK. */
  wantsTls = false;

  private readonly guard: LoginGuard;
  /** MOVE and APPEND are passed to the server (which still checks the token's write scope). */
  private readonly writes: boolean;
  /** The selected mailbox was opened with EXAMINE (or writes are off). */
  private readOnly = true;

  constructor(
    api: BridgeApi,
    password: string,
    options: { tls?: boolean; cache?: MessageCache; guard?: LoginGuard; writes?: boolean } = {},
  ) {
    this.guard = options.guard ?? new LoginGuard();
    this.writes = (options.writes ?? false) && !!api.move && !!api.append && !!api.flags;
    this.api = api;
    this.password = password;
    this.cache = options.cache ?? new MessageCache();
    this.tlsAvailable = options.tls ?? false;
  }

  capabilities(): string {
    const base = this.writes ? `${CAPABILITIES} MOVE UIDPLUS` : CAPABILITIES;
    return this.tlsAvailable && !this.secure ? `${base} STARTTLS LOGINDISABLED` : base;
  }

  /** The largest command (with literals) a connection should accept. */
  get maxCommandOctets(): number {
    return this.writes ? WRITE_COMMAND_OCTETS : 1024 * 1024;
  }

  greeting(): string {
    return `* OK [CAPABILITY ${this.capabilities()}] Cumulus Mail bridge ready`;
  }

  /** One complete command in, response lines out (without CRLF). */
  async handle(line: string): Promise<string[]> {
    let tag = "*";
    try {
      const command = parseCommand(line);
      tag = command.tag;
      return await this.run(command.tag, command.command, command.args);
    } catch (error) {
      if (error instanceof ImapParseError) return [`${tag} BAD ${error.message}`];
      if (error instanceof BridgeApiError && (error.status === 401 || error.status === 403)) {
        // The app password was revoked or lost its scope: retrying cannot help, so end the session.
        this.closed = true;
        return ["* BYE the app password was refused by the server; make a new one in the web app", `${tag} NO [UNAVAILABLE] app password refused`];
      }
      if (error instanceof BridgeApiError && error.status === 429) return [`${tag} NO [UNAVAILABLE] busy, try again in a minute`];
      const message = error instanceof Error ? error.message : "error";
      return [`${tag} NO [UNAVAILABLE] ${message.replace(/[\r\n]/g, " ")}`];
    }
  }

  private async run(tag: string, command: string, args: ImapToken[]): Promise<string[]> {
    if (command === "CAPABILITY") return [`* CAPABILITY ${this.capabilities()}`, `${tag} OK CAPABILITY completed`];
    if (command === "STARTTLS") {
      if (!this.tlsAvailable || this.secure) return [`${tag} BAD STARTTLS not available`];
      this.wantsTls = true;
      return [`${tag} OK Begin TLS negotiation now`];
    }
    if (command === "NOOP" || command === "CHECK") return [...(await this.poll()), `${tag} OK ${command} completed`];
    if (command === "LOGOUT") {
      this.closed = true;
      return ["* BYE Cumulus Mail bridge logging out", `${tag} OK LOGOUT completed`];
    }
    if (command === "ID") return ['* ID ("name" "Cumulus Mail bridge")', `${tag} OK ID completed`];
    if (command === "LOGIN") return this.login(tag, args);
    if (command === "AUTHENTICATE") return [`${tag} NO [CANNOT] use LOGIN`];
    if (!this.authed) return [`${tag} NO [AUTHENTICATIONFAILED] login first`];
    if (this.writes && command === "APPEND") return this.append(tag, args);
    if (this.writes && command === "MOVE") return this.move(tag, args, false);
    if (this.writes && command === "STORE") return this.store(tag, args, false);
    if (WRITES.has(command)) return [`${tag} NO [CANNOT] read-only bridge`];
    if (command === "NAMESPACE") return ['* NAMESPACE (("" "/")) NIL NIL', `${tag} OK NAMESPACE completed`];
    if (command === "LIST" || command === "LSUB") return this.list(tag, command, args);
    if (command === "STATUS") return this.status(tag, args);
    if (command === "SELECT" || command === "EXAMINE") return this.select(tag, command, args);
    if (command === "CLOSE" || command === "UNSELECT") {
      if (!this.view) return [`${tag} BAD no mailbox selected`];
      this.view = null;
      return [`${tag} OK ${command} completed`];
    }
    if (command === "FETCH" || command === "SEARCH") return this.selected(tag, command, args, false);
    if (command === "UID") {
      const sub = typeof args[0] === "string" ? args[0].toUpperCase() : "";
      if (sub === "FETCH" || sub === "SEARCH") return this.selected(tag, sub, args.slice(1), true);
      if (this.writes && sub === "MOVE") return this.move(tag, args.slice(1), true);
      if (this.writes && sub === "STORE") return this.store(tag, args.slice(1), true);
      if (WRITES.has(sub) || sub === "EXPUNGE") return [`${tag} NO [CANNOT] read-only bridge`];
      return [`${tag} BAD unsupported UID command`];
    }
    return [`${tag} BAD unsupported command ${command}`];
  }

  private login(tag: string, args: ImapToken[]): string[] {
    if (this.authed) return [`${tag} BAD already logged in`];
    const pass = args[1];
    if (typeof args[0] !== "string" || typeof pass !== "string") throw new ImapParseError("LOGIN needs a user and a password");
    if (this.tlsAvailable && !this.secure) return [`${tag} NO [PRIVACYREQUIRED] run STARTTLS first`];
    if (this.guard.blocked()) return [`${tag} NO [UNAVAILABLE] too many failed logins, wait a minute`];
    if (this.failures >= 5 || !sameSecret(utf8Of(pass), this.password)) {
      this.failures += 1;
      this.guard.failed();
      return [`${tag} NO [AUTHENTICATIONFAILED] wrong bridge password`];
    }
    this.authed = true;
    return [`${tag} OK [CAPABILITY ${this.capabilities()}] LOGIN completed`];
  }

  private async folderList(): Promise<BridgeFolderInfo[]> {
    this.folders ??= await this.api.folders();
    return this.folders;
  }

  private async find(token: ImapToken | undefined): Promise<BridgeFolderInfo | null> {
    if (typeof token !== "string") throw new ImapParseError("missing mailbox");
    const name = decodeMailboxName(utf8Of(token));
    const folders = await this.folderList();
    if (name.toUpperCase() === "INBOX") return folders.find((f) => f.id === "inbox") ?? null;
    return folders.find((f) => f.name === name) ?? folders.find((f) => f.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  /** The folder's view, synced from where this connection last left it (or from scratch the first time). */
  private async current(folder: BridgeFolderInfo): Promise<FolderView> {
    const known = this.views.get(folder.id);
    if (known) {
      await refreshFolder(this.api, known);
      return known;
    }
    const view = await loadFolder(this.api, folder);
    this.views.set(folder.id, view);
    return view;
  }

  private async list(tag: string, command: string, args: ImapToken[]): Promise<string[]> {
    const reference = typeof args[0] === "string" ? utf8Of(args[0]) : "";
    const pattern = typeof args[1] === "string" ? decodeMailboxName(utf8Of(args[1])) : "";
    if (pattern === "") return [`* ${command} (\\Noselect) "/" ""`, `${tag} OK ${command} completed`];
    // A flat namespace: `*` and `%` match anything, other characters themselves (case-insensitive).
    const source = (reference + pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[*%]/g, ".*");
    const re = new RegExp(`^${source}$`, "i");
    this.folders = null; // a LIST is when a client expects new folders to show
    const lines = (await this.folderList())
      .filter((f) => re.test(f.name))
      .map((f) => `* ${command} (\\HasNoChildren${f.special ? ` ${f.special}` : ""}) "/" ${imapString(encodeMailboxName(f.name))}`);
    return [...lines, `${tag} OK ${command} completed`];
  }

  private async status(tag: string, args: ImapToken[]): Promise<string[]> {
    const folder = await this.find(args[0]);
    if (!folder) return [`${tag} NO [NONEXISTENT] no such mailbox`];
    const items = Array.isArray(args[1]) ? args[1] : [];
    // The selected folder answers as the client last saw it: refreshing it here would renumber messages
    // without the EXPUNGE responses that only NOOP, IDLE and the like may send.
    const view = this.view?.info.id === folder.id ? this.view : await this.current(folder);
    const values: Record<string, number> = {
      MESSAGES: view.uids.length,
      RECENT: 0,
      UIDNEXT: view.uidNext,
      UIDVALIDITY: view.uidvalidity,
      UNSEEN: view.uids.filter((uid) => !(view.flags.get(uid) ?? []).includes("\\Seen")).length,
    };
    const out: string[] = [];
    for (const item of items) {
      const key = typeof item === "string" ? item.toUpperCase() : "";
      if (!(key in values)) throw new ImapParseError(`unsupported status item ${key}`);
      out.push(`${key} ${values[key]}`);
    }
    return [`* STATUS ${imapString(encodeMailboxName(folder.name))} (${out.join(" ")})`, `${tag} OK STATUS completed`];
  }

  private async select(tag: string, command: string, args: ImapToken[]): Promise<string[]> {
    this.view = null;
    const folder = await this.find(args[0]);
    if (!folder) return [`${tag} NO [NONEXISTENT] no such mailbox`];
    const view = await this.current(folder);
    this.view = view;
    this.readOnly = !this.writes || command === "EXAMINE";
    const firstUnseen = view.uids.findIndex((uid) => !(view.flags.get(uid) ?? []).includes("\\Seen"));
    return [
      "* FLAGS (\\Seen \\Flagged \\Draft \\Answered \\Deleted)",
      "* OK [PERMANENTFLAGS ()] read-only",
      `* ${view.uids.length} EXISTS`,
      "* 0 RECENT",
      ...(firstUnseen >= 0 ? [`* OK [UNSEEN ${firstUnseen + 1}] first unseen`] : []),
      `* OK [UIDVALIDITY ${view.uidvalidity}] UIDs valid`,
      `* OK [UIDNEXT ${view.uidNext}] predicted next UID`,
      `${tag} OK [${this.readOnly ? "READ-ONLY" : "READ-WRITE"}] ${command} completed`,
    ];
  }

  /** Whether IDLE can start: logged in with a mailbox selected. */
  canIdle(): boolean {
    return this.authed && this.view !== null;
  }

  /** One IDLE round: wait on the server's long poll, then report what changed (maybe nothing). */
  async idleRound(signal?: AbortSignal): Promise<string[]> {
    const view = this.view;
    if (!view) return [];
    const answer = await this.api.idle(view.info.id, view.modseq, signal);
    return answer.changed ? this.poll() : [];
  }

  /** Untagged EXPUNGE / EXISTS / FETCH FLAGS for what changed on the server since the last look. */
  async poll(): Promise<string[]> {
    const view = this.view;
    if (!view) return [];
    const delta = await refreshFolder(this.api, view);
    if (delta.rebuilt) {
      // Every UID the client holds is void: end the session so it reconnects and resyncs (RFC 3501 §2.3.1.1).
      this.closed = true;
      return ["* BYE mailbox was rebuilt on the server; reconnect to resync"];
    }
    const out = delta.expunged.map((seq) => `* ${seq} EXPUNGE`);
    if (delta.exists || delta.expunged.length) out.push(`* ${view.uids.length} EXISTS`);
    for (const uid of delta.flagChanged) {
      const seq = view.uids.indexOf(uid) + 1;
      if (seq > 0) out.push(`* ${seq} FETCH (UID ${uid} FLAGS (${(view.flags.get(uid) ?? []).join(" ")}))`);
    }
    return out;
  }

  private async selected(tag: string, command: string, args: ImapToken[], byUid: boolean): Promise<string[]> {
    const view = this.view;
    if (!view) return [`${tag} BAD no mailbox selected`];
    const name = `${byUid ? "UID " : ""}${command}`;
    if (command === "SEARCH") {
      const node = parseSearch(args);
      const uids = await runSearch(this.api, view, node);
      const ids = byUid ? uids : uids.map((uid) => view.uids.indexOf(uid) + 1);
      return [`* SEARCH${ids.length ? ` ${ids.join(" ")}` : ""}`, `${tag} OK ${name} completed`];
    }
    if (typeof args[0] !== "string") throw new ImapParseError("missing sequence set");
    const items = parseFetchItems(args[1]);
    const maxUid = view.uids.at(-1) ?? 0;
    const inSet = parseSequenceSet(args[0], byUid ? maxUid : view.uids.length);
    const wanted = view.uids
      .map((uid, index) => ({ uid, seq: index + 1 }))
      .filter(({ uid, seq }) => inSet(byUid ? uid : seq));
    const out: string[] = [];
    for (let start = 0; start < wanted.length; start += 50) {
      const batch = wanted.slice(start, start + 50);
      const bytes = needsBytes(items) ? await this.cache.get(this.api, view, batch.map((w) => w.uid)) : null;
      for (const { uid, seq } of batch) {
        // A message the server no longer has is left out, as a vanished UID is in IMAP.
        if (bytes && !bytes.has(uid)) continue;
        const data = renderFetch(items, { uid, flags: view.flags.get(uid) ?? [], date: view.dates.get(uid), bytes: bytes?.get(uid) }, byUid);
        out.push(`* ${seq} FETCH ${data}`);
      }
    }
    return [...out, `${tag} OK ${name} completed`];
  }

  /** A write the server refused, as a tagged NO; null when the error should end the session instead. */
  private refused(tag: string, error: unknown): string[] | null {
    if (!(error instanceof BridgeApiError) || error.status === 401 || error.status === 429) return null;
    if (error.status === 404) return [`${tag} NO [CANNOT] writes are off on the server`];
    const why: Record<string, string> = {
      forbidden: "[NOPERM] this app password cannot write; make one with write access in the web app",
      not_allowed: "[CANNOT] not allowed through the bridge",
      bad_folder: "[TRYCREATE] no such mailbox",
      too_large: "[TOOBIG] message too large",
      mailbox_full: "[OVERQUOTA] the mailbox is full",
      not_own_address: "[CANNOT] the From address is not one of this mailbox's",
      bad_message: "[PARSE] the message could not be read",
    };
    if (error.status >= 500 && !why[error.code]) return null;
    return [`${tag} NO ${why[error.code] ?? `[CANNOT] refused (${error.status})`}`];
  }

  /** MOVE / UID MOVE: COPYUID, then an EXPUNGE for each message that left (RFC 6851, RFC 4315). */
  private async move(tag: string, args: ImapToken[], byUid: boolean): Promise<string[]> {
    const name = `${byUid ? "UID " : ""}MOVE`;
    const view = this.view;
    if (!view) return [`${tag} BAD no mailbox selected`];
    if (typeof args[0] !== "string") throw new ImapParseError("missing sequence set");
    const target = await this.find(args[1]);
    if (!target) return [`${tag} NO [TRYCREATE] no such mailbox`];
    if (this.readOnly) return [`${tag} NO [READ-ONLY] mailbox opened with EXAMINE`];
    const inSet = parseSequenceSet(args[0], byUid ? (view.uids.at(-1) ?? 0) : view.uids.length);
    const uids = view.uids.filter((uid, index) => inSet(byUid ? uid : index + 1));
    if (target.id === view.info.id || uids.length === 0) return [`${tag} OK ${name} completed`];
    const moved: Array<[number, number]> = [];
    let validity = 0;
    try {
      for (let start = 0; start < uids.length; start += 500) {
        const answer = await this.api.move!(view.info.id, target.id, uids.slice(start, start + 500));
        validity = answer.uidvalidity;
        moved.push(...answer.moved);
      }
    } catch (error) {
      // Messages moved by earlier batches stay moved; the next NOOP reports them as expunged.
      const no = this.refused(tag, error);
      if (no) return no;
      throw error;
    }
    const out: string[] = [];
    if (moved.length) out.push(`* OK [COPYUID ${validity} ${uidSet(moved.map((m) => m[0]))} ${uidSet(moved.map((m) => m[1]))}] moved`);
    // Highest sequence number first, so each EXPUNGE still names the message it meant.
    const gone = moved.map(([uid]) => view.uids.indexOf(uid)).filter((index) => index >= 0).sort((a, b) => b - a);
    for (const index of gone) {
      const uid = view.uids[index]!;
      out.push(`* ${index + 1} EXPUNGE`);
      view.uids.splice(index, 1);
      view.flags.delete(uid);
      view.dates.delete(uid);
    }
    return [...out, `${tag} OK ${name} completed`];
  }

  /**
   * STORE / UID STORE set (+|-)FLAGS[.SILENT] flags. The app keeps \Seen and \Flagged; other flags are
   * accepted and not kept (the FETCH answer shows what is). \Deleted is refused: clients delete by MOVE to
   * Trash, and EXPUNGE stays refused, so a \Deleted the server never applies would only mislead.
   */
  private async store(tag: string, args: ImapToken[], byUid: boolean): Promise<string[]> {
    const name = `${byUid ? "UID " : ""}STORE`;
    const view = this.view;
    if (!view) return [`${tag} BAD no mailbox selected`];
    const set = args[0];
    const item = typeof args[1] === "string" ? args[1].toUpperCase() : "";
    const match = /^([+-]?)FLAGS(\.SILENT)?$/.exec(item);
    if (typeof set !== "string" || !match) throw new ImapParseError("STORE needs a sequence set and FLAGS");
    if (this.readOnly) return [`${tag} NO [READ-ONLY] mailbox opened with EXAMINE`];
    const list = (Array.isArray(args[2]) ? args[2] : args.slice(2)).map((flag) => (typeof flag === "string" ? flag.toLowerCase() : ""));
    const mode = match[1] || "=";
    if (mode !== "-" && list.includes("\\deleted")) {
      return [`${tag} NO [CANNOT] delete by moving to Trash; \\Deleted is not kept`];
    }
    const seen = list.includes("\\seen");
    const flagged = list.includes("\\flagged");
    const change: { seen?: boolean; flagged?: boolean } =
      mode === "=" ? { seen, flagged }
      : mode === "+" ? { ...(seen ? { seen: true } : {}), ...(flagged ? { flagged: true } : {}) }
      : { ...(seen ? { seen: false } : {}), ...(flagged ? { flagged: false } : {}) };
    const inSet = parseSequenceSet(set, byUid ? (view.uids.at(-1) ?? 0) : view.uids.length);
    const uids = view.uids.filter((uid, index) => inSet(byUid ? uid : index + 1));
    const after = new Map<number, string[]>();
    if (uids.length && (change.seen !== undefined || change.flagged !== undefined)) {
      try {
        for (let start = 0; start < uids.length; start += 500) {
          const answer = await this.api.flags!(view.info.id, uids.slice(start, start + 500), change);
          for (const message of answer.messages) after.set(message.uid, message.flags);
        }
      } catch (error) {
        const no = this.refused(tag, error);
        if (no) return no;
        throw error;
      }
    }
    // Keep the view in step, so the next NOOP does not report the same change again.
    for (const [uid, flags] of after) view.flags.set(uid, flags);
    if (match[2]) return [`${tag} OK ${name} completed`];
    const out: string[] = [];
    view.uids.forEach((uid, index) => {
      if (!uids.includes(uid)) return;
      const flags = view.flags.get(uid) ?? [];
      out.push(`* ${index + 1} FETCH (${byUid ? `UID ${uid} ` : ""}FLAGS (${flags.join(" ")}))`);
    });
    return [...out, `${tag} OK ${name} completed`];
  }

  /** APPEND mailbox [(flags)] [date-time] literal. The server keeps only sent copies (Sent). */
  private async append(tag: string, args: ImapToken[]): Promise<string[]> {
    const message = args.at(-1);
    if (args.length < 2 || typeof message !== "string") throw new ImapParseError("APPEND needs a mailbox and a message");
    const folder = await this.find(args[0]);
    if (!folder) return [`${tag} NO [TRYCREATE] no such mailbox`];
    const flags = (Array.isArray(args[1]) ? args[1] : []).map((flag) => (typeof flag === "string" ? flag.toLowerCase() : ""));
    try {
      const answer = await this.api.append!(folder.id, Buffer.from(message, "latin1"), {
        seen: flags.includes("\\seen"),
        flagged: flags.includes("\\flagged"),
      });
      return [`${tag} OK [APPENDUID ${answer.uidvalidity} ${answer.uid}] APPEND completed`];
    } catch (error) {
      const no = this.refused(tag, error);
      if (no) return no;
      throw error;
    }
  }
}

/** UIDs as an IMAP set, runs folded into ranges, in the order given (COPYUID pairs them by position). */
export function uidSet(uids: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < uids.length; ) {
    let j = i;
    while (j + 1 < uids.length && uids[j + 1] === uids[j]! + 1) j += 1;
    parts.push(j > i ? `${uids[i]}:${uids[j]}` : `${uids[i]}`);
    i = j + 1;
  }
  return parts.join(",");
}
