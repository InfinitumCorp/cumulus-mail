# Read-only IMAP bridge: scope

Status: **the server API is off unless `MAIL_BRIDGE=on`** (`bridgeEnabled` in `src/lib/mail/bridge/config.ts`). Writes also need `MAIL_BRIDGE_WRITE=on`. The local program is `bridge/cumulus-bridge.mjs` (`npm run bridge`, 127.0.0.1 only, read-only IMAP with STARTTLS). `src/lib/mail/bridge.ts` holds the design
(IMAP on `127.0.0.1:1143`, STARTTLS) that the account dialog shows, and the parity table lists the bridge as
deferred. This page says what a first, **read-only** bridge would take, so it can be planned and estimated.

## Goal

Let a desktop mail client (Thunderbird, Apple Mail, Outlook) **read** a Cumulus://Mail mailbox over IMAP:
folders, messages, attachments, search. No sending (SMTP), no moving, deleting or flagging in the first
version. The client never gets the user's Cumulus ID password or the server's keys.

## Shape

A small program on the user's computer (the "bridge") signs in to Mail once with Cumulus ID, keeps a
device session, and serves IMAP **only on 127.0.0.1**. The desktop client talks IMAP to the bridge with a
bridge-generated password; the bridge talks HTTPS to Mail.

```
Desktop client --IMAP/STARTTLS, 127.0.0.1:1143--> bridge --HTTPS (device session)--> Mail API (us or ru)
```

Why local and not a hosted `imap.cumuluscloud.app`: a hosted IMAP endpoint needs a long-lived password
that unlocks the whole mailbox on the server, a new public port per region (and a Russian one off
Cloudflare), and abuse handling. Today the server already decrypts the mailbox (it holds `MAIL_BLOB_KEY`),
so local vs hosted is not a cryptography change, but local keeps credentials and the open port on the
user's machine. **Owner decision B1** below.

## What the server needs (none exists yet)

| # | Server piece | Why | Notes |
|---|---|---|---|
| S1 | **Device sign-in**: a Cumulus ID device/authorization-code flow that ends in a Mail session token for the bridge, listed under signed-in devices and revocable | The bridge must not see the Cumulus ID password | Better Auth bearer sessions already work (`bearer()` plugin); the signed-in devices list (#71) shows and revokes them |
| S2 | **Stable IMAP UIDs**: per mailbox and folder, `uidvalidity` + a monotonically increasing `uid` per message, and a `modseq` bumped on any change | IMAP clients cache by UID; the app's message ids are strings | New table `message_uids (tenant_id, folder, uid, message_id, modseq)`; assigned on write; `uidvalidity` changes only if a folder is rebuilt |
| S3 | **Incremental reads**: "messages in folder F with modseq > N", paged | The app's API returns the whole mailbox as one snapshot | Also what snapshot paging needs; reuse for both |
| S4 | **Raw message**: the stored RFC 822 bytes (`raw_key` blob) for `BODY[]`, or a rebuilt message for mail composed in the app | IMAP `FETCH BODY[]` | Read via the existing sealed blob store; size limit per message as today |
| S5 | **Search**: IMAP `SEARCH TEXT/SUBJECT/FROM` | Clients search on the server | The encrypted word index (#84) answers word searches; IMAP substring search becomes word search (documented limitation) |

## The bridge (IMAP4rev1 subset, read-only)

- `CAPABILITY`, `STARTTLS` (self-signed certificate generated per install, pinned in the client setup),
  `LOGIN` with the bridge password (random, shown once), `LOGOUT`, `NOOP`.
- `LIST` / `LSUB`: Inbox, Sent, Drafts, Archive, Spam, Trash, plus custom folders with their names.
- `SELECT` / `EXAMINE` (EXAMINE semantics either way), `STATUS`.
- `UID FETCH` of `FLAGS`, `ENVELOPE`, `BODYSTRUCTURE`, `BODY.PEEK[...]`, `RFC822.SIZE`, `INTERNALDATE`.
  `\Seen` is reported, not changed.
- `UID SEARCH` mapped to S5. `IDLE` by polling S3 every 60 s.
- Every write command (`STORE`, `COPY`, `MOVE`, `APPEND`, `EXPUNGE`, `CREATE`, `DELETE`, `RENAME`) answers
  `NO [CANNOT] read-only bridge`, except that a bridge started with `MAIL_BRIDGE_WRITE=on` passes `MOVE` /
  `UID MOVE` and `APPEND` (sent copies) to the server and advertises `MOVE UIDPLUS`.

Implementation choice: a minimal IMAP server in TypeScript/Node (the subset above is small), packaged as a
signed desktop app or CLI. Off-the-shelf IMAP servers (Dovecot, WildDuck) expect to own the mail store and
do not fit a remote, encrypted store.

## Security

- Listens on 127.0.0.1 only; refuses other interfaces. STARTTLS required before `LOGIN`.
- The bridge password unlocks only the local bridge; the device session it holds is revocable from the web
  (signed-in devices). Stored in the OS keychain, never in a file.
- Read-only unless the local bridge is started with `MAIL_BRIDGE_WRITE=on`; even then the server answers MOVE
  and APPEND only for a write-scoped token while its own `MAIL_BRIDGE_WRITE=on`.
- Talks only to the user's region (`mail.cumuluscloud.app` or `ru.mail.cumuluscloud.app`), chosen at sign-in.

## Phases and rough size

| Phase | Work | Size |
|---|---|---|
| 1 | ✅ **built** — app-password tokens (S1 variant), S2 UIDs/UIDVALIDITY/modseq, S3 incremental reads, rate limits | done |
| 2 | Bridge core: IMAP parser/serializer, LOGIN/LIST/SELECT/FETCH/UID, STARTTLS, keychain | ~2 weeks |
| 3 | ✅ server side built — S4 raw bodies (`/api/bridge/fetch`), S5 search (`/api/bridge/search`), IDLE (phase 2); BODYSTRUCTURE is the bridge's own parse | bridge side left |
| 4 | Packaging (macOS/Windows/Linux signing), setup guide, testing with Thunderbird, Apple Mail, Outlook | ~1–2 weeks |

## What phase 1 actually built

Server-side only, and **off unless `MAIL_BRIDGE=on`**: with the flag off the route answers 404, no token
can be made or used, and no bridge row is ever written.

| Piece | Where |
|---|---|
| Flag and limits (`MAIL_BRIDGE`, `MAIL_BRIDGE_MAX_TOKENS`, `MAIL_BRIDGE_RATE_PER_MINUTE`, `MAIL_BRIDGE_PAGE_SIZE`) | `src/lib/mail/bridge/config.ts` |
| App passwords: random `cmb_…`, shown once, stored only as a SHA-256 hash, fixed `imap:read` scope, revocable | `src/lib/mail/bridge/tokens.ts` |
| UIDVALIDITY / UID / modseq, never reusing a UID; a move is an expunge here and a new UID there | `src/lib/mail/bridge/uids.ts` |
| Incremental read and the per-token rate limit | `src/lib/mail/bridge/sync.ts` |
| `POST /api/bridge/sync` (404 while off, 401 without a token, 429 over the limit) | `src/routes/api/bridge/sync.ts` |
| Tables `bridge_tokens`, `message_uids`, `bridge_folders` | `migrations/0012_bridge.sql` |

Phase 1 took **app passwords instead of S1's device sign-in**. A device flow through Cumulus ID is the
better end state (it reuses the signed-in devices list), but it needs changes on the ID side; an app
password is revocable, read-only by scope, and enough for a local bridge to be built against. S1 stays
on the list for when the ID flow exists.

Not in phase 1: raw RFC 822 bodies (S4) and search (S5), which the bridge needs before it can serve
`FETCH BODY[]` or `SEARCH`.

## What phase 2 added (server side)

Still server-side only; the bridge program itself is not written. Everything stays **off by default**:
- IDLE needs `MAIL_BRIDGE=on`.
- MOVE, STORE and APPEND need **both** `MAIL_BRIDGE=on` and `MAIL_BRIDGE_WRITE=on`, **and** a token created with
  `write: true`.
- Turning `MAIL_BRIDGE_WRITE` off makes every write token read-only again at once, without revoking
  anything.

| Piece | What it does | Where |
|---|---|---|
| `imap:write` scope | Added to a token only on request, only while writes are on. Checked on every call. A read token on a write route gets **403**. | `bridge/config.ts`, `bridge/tokens.ts`, `bridge/http.ts` |
| **IDLE** — `POST /api/bridge/idle` `{folder, sinceModseq}` | Long poll. Answers as soon as the folder's modseq passes `sinceModseq`, or after `MAIL_BRIDGE_IDLE_SECONDS` (default 25, max 60) with `changed: false`. Stops when the client disconnects. Keeps no per-connection state on the server. | `bridge/idle.ts` |
| **MOVE** — `POST /api/bridge/move` `{from, to, uids}` | UID MOVE (RFC 6851). Returns the destination's UIDVALIDITY and `[old, new]` UID pairs for COPYUID. Each message moves by compare-and-swap on its folder, so a message the app moved in the meantime is skipped, not overwritten. Refuses Drafts or Quarantine as a target, refuses Quarantine as a source (release has its own checks), refuses unknown folders. | `bridge/write.ts` |
| **STORE** — `POST /api/bridge/flags` `{folder, uids, seen?, flagged?}` | `STORE` / `UID STORE` of `\Seen` and `\Flagged` (`+FLAGS`, `-FLAGS`, `FLAGS`, `.SILENT`). A flag left out is not touched. Only rows that change get a new `server_rev` and modseq; a message the app moved meanwhile is left alone. Other flags (`\Deleted`, `\Draft`, keywords) are refused: deleting is a MOVE to Trash. | `bridge/write.ts` |
| **APPEND** — `POST /api/bridge/append?folder=sent` (body: the raw RFC 822 message) | Files **sent copies only**. Rules below the table. Returns UIDVALIDITY and the new UID (APPENDUID), 201. | `bridge/write.ts` |
| Inbound mail gets its UID on arrival | Phase 1 only assigned UIDs on a snapshot write, so a bridge, and so an IDLE, missed new mail until the web app next saved. | `inbound.ts` → `noteNewMessage` |

APPEND rules:
- The folder must be Sent.
- `From` must be one of the mailbox's own addresses, so APPEND cannot plant "received" mail.
- Size up to `MAIL_BRIDGE_APPEND_BYTES` (default 25 MB).
- Storage quota is enforced when `MAIL_ENFORCE_STORAGE` is on.
- The message is stored sealed, raw bytes included.
- Flags: `\Seen` is set unless `?seen=0`; `?flagged=1` sets `\Flagged`.
- The same bytes twice give the same UID: 200, `duplicate: true`.

Still refused through the bridge: STORE of other flags, COPY, EXPUNGE, CREATE, DELETE and RENAME.

Known limit: the web app saves whole snapshots. A web client holding an older snapshot can therefore put a
bridge-moved message back on its next save. This already applies to every write outside the web client,
and needs per-message writes in the app to fix.

## What phase 3 added (server side)

Both read scope, both 404 while `MAIL_BRIDGE` is off, both listed in `scripts/authz-sweep.mjs`.

| Piece | What it does | Where |
|---|---|---|
| **FETCH** (S4) — `POST /api/bridge/fetch` `{folder, uids}` | Up to 50 UIDs and about 40 MB a call; the rest come back in `more`. Mail from outside is its stored original; mail written in the app is rebuilt with its attachments, as the data export does. Flags (`\Seen`, `\Flagged`, `\Draft`) and INTERNALDATE come with each. | `bridge/fetch.ts` |
| **UID SEARCH** (S5) — `POST /api/bridge/search` `{folder, criteria}` | Keys `text`, `subject`, `from`, `to` (TO and CC), `body`, `seen`, `flagged`, `since`, `before`; all must hold. Answers UIDs ascending, at most 10,000 (newest kept, `truncated: true`). Unknown keys are refused with 400, so a client never believes a key was applied. | `bridge/search.ts` |

Search limit, by design: IMAP SEARCH is a substring match; the encrypted word index only answers whole
words. `SUBJECT invo` finds nothing, `SUBJECT invoice` finds "Your invoice". A criterion with no searchable
word (punctuation, one letter) matches nothing. End-to-end sealed mail has no body words.

## The bridge program (phase 2 core, built)

`bridge/cumulus-bridge.mjs` (run with `node --experimental-strip-types`; env `MAIL_BRIDGE_PASSWORD`,
`MAIL_BRIDGE_TOKEN`, `MAIL_BRIDGE_SERVER`, `MAIL_BRIDGE_IMAP_PORT`, default 1143) serves the mailbox
read-only on 127.0.0.1:

| Piece | Where |
|---|---|
| Command framing, literals (`{n}` with continuation, `{n+}`), 1 MB command cap, IDLE/DONE, STARTTLS switch | `bridge/imap-connection.ts` |
| Session: LOGIN (constant-time, 5 failures lock the connection), CAPABILITY, LIST/LSUB with SPECIAL-USE, STATUS, SELECT/EXAMINE (READ-ONLY unless writes are on and SELECT was used), CLOSE/UNSELECT, FETCH / UID FETCH, SEARCH / UID SEARCH, NOOP/CHECK as untagged EXPUNGE/EXISTS/FLAGS updates; with writes on, MOVE / UID MOVE (COPYUID, EXPUNGE per moved message, batches of 500) and APPEND (APPENDUID; 26 MB command cap); server refusals map to NOPERM / TRYCREATE / TOOBIG / OVERQUOTA; every other write `NO [CANNOT]` | `bridge/imap-session.ts` |
| Parser, modified UTF-7 names, SEARCH tree, MIME/ENVELOPE/BODYSTRUCTURE, sections and partials | `imap-parse.ts`, `imap-util.ts`, `imap-mime.ts`, `imap-fetch.ts` |
| Folder view from `/sync`, message cache over `/fetch`, search over `/search` | `imap-folder.ts`, `imap-search-run.ts`, `client.ts` |

IDLE long-polls `/api/bridge/idle` and pushes EXPUNGE/EXISTS/FLAGS until DONE.

STARTTLS is required before LOGIN (`LOGINDISABLED`, `NO [PRIVACYREQUIRED]` in plaintext). The bridge makes an
ECDSA P-256 key and a self-signed certificate for localhost / 127.0.0.1 on first start
(`~/.cumulus-bridge/`, or `MAIL_BRIDGE_HOME`; key file mode 0600) and prints its SHA-256 fingerprint for the
client to pin (`bridge/selfsigned.ts`, no dependency). Commands a client sent in plaintext after STARTTLS
are dropped, not run.

### Setting up a mail client (Thunderbird, Apple Mail, Outlook)

1. In the web app, make an app password (account dialog, bridge). It starts with `cmb_` and is shown once.
2. Start the bridge on the same computer:
   `MAIL_BRIDGE_TOKEN=cmb_… MAIL_BRIDGE_PASSWORD=<a local password, 8+ characters> npm run bridge`
   (Russia: add `MAIL_BRIDGE_SERVER=https://ru.mail.cumuluscloud.app`). It prints the certificate fingerprint.
   To keep the app password in the system keychain instead (macOS Keychain, Windows DPAPI, Linux Secret
   Service), run once `MAIL_BRIDGE_TOKEN=cmb_… npm run bridge -- --save-token`; later starts need only
   `MAIL_BRIDGE_PASSWORD` (`bridge/keychain.ts`; the secret goes over stdin, never on a command line).
3. In the client add an IMAP account: server `127.0.0.1`, port `1143`, security **STARTTLS**, normal
   password, any user name, the local password from step 2. Accept the certificate whose SHA-256
   fingerprint matches the one printed.
4. Sending: off by default. With `MAIL_BRIDGE_WRITE=on` and `MAIL_BRIDGE_SMTP=on` on the bridge, and
   `MAIL_BRIDGE_SUBMIT=on` on the server, the bridge also serves SMTP submission on `127.0.0.1:1025`
   (`MAIL_BRIDGE_SMTP_PORT`): security **STARTTLS**, then AUTH PLAIN or LOGIN with the same local password.
   The message is filed in Sent and sent the way the app sends (`POST /api/bridge/submit`). From must be one
   of the mailbox's own addresses; Bcc is refused (send Bcc mail from the web app). A retry of the same
   message, or the client's APPENDed Sent copy, is recognised and not sent twice. Mail sent this way is
   plain mail; the web app can still seal mail.

`npm run build:bridge` writes `dist/bridge/cumulus-bridge.mjs`, one 50 KB file with no dependencies that runs on
plain Node 20+ (`node cumulus-bridge.mjs`), and its SHA-256. That is the file to hand out or wrap.

Not yet: signed packages (phase 4).

## Owner decisions

- **B1** Local bridge (recommended) or hosted IMAP per region.
- **B2** Packaging: desktop app (tray) or CLI first.
- **B3** Plan gating: which plans get the bridge (`docs/plans.md` has no bridge row yet).
- **B4** Russia: same bridge build pointed at `ru.mail.cumuluscloud.app`, distributed without blocked
  stores/CDNs.
- **B5** Built behind switches: flags (STORE `\Seen`, `\Flagged`), MOVE and APPEND (`MAIL_BRIDGE_WRITE`), and
  SMTP submission (`MAIL_BRIDGE_SUBMIT` on the server, `MAIL_BRIDGE_SMTP` on the bridge). Turning submission
  on in production needs the outbound path (#40) live first.
