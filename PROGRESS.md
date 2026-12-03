# Cumulus://Suite — progress

Branch `feat/suite-12h`. Newest first. Times Europe/Moscow.

## 3 December 2026, end-to-end mail core (Claude Code)

- `src/lib/mail/e2e/seal.ts` (`cumulus-e2e-v1`): per-message 512-bit key, sealed with the cumulus-enc-v2 cascade; wrapped per device with hybrid X448 + ML-KEM-1024 (@noble/post-quantum), combined by HKDF-SHA-512; envelope signed with Ed448; safety number = SHA-512 fingerprint.
- Tests (9, `seal.test.ts`): round trip, tampering fails, wrong sender fails the signature, unlisted recipient and impostor fail, envelope holds no plaintext or private keys, fresh nonces, key rotation, safety number.
- Not done yet: wiring into compose/send/receive, key directory publication through Cumulus ID, multi-device sync, the compose lock indicator, and the non-Cumulus fallback UI.
- Checks: `tsc --noEmit` clean, ESLint clean on the new files.

## 3 December 2026, 512-bit at-rest sealing wired in (Claude Code)

- `src/lib/storage/at-rest.ts` seals stored blobs with the `cumulus-enc-v2` cascade (AES-256-GCM then ChaCha20-Poly1305, HKDF-SHA-512 sub-keys) when `MAIL_ENC_KEY_512` (64 bytes, hex or base64) is set. Without it the sealed driver keeps writing v1, so this changes nothing until the key is configured. Reads accept both formats; a v2 value without the key is refused.
- `upgradeAtRest` re-seals a v1 value to v2 (the migration path). Documented in the README as "512-bit key material (AES-256-GCM + ChaCha20-Poly1305 cascade, HKDF-SHA-512)". There is no AES-512 claim anywhere.
- Tests: 20 pass in `at-rest.test.ts` and `cascade.test.ts` (round trip, bit flips fail, wrong key, tenant or purpose fails, nonce uniqueness, migration, key length).
- Not done yet: no migration command runs over existing stored data; the encrypted-mail (end-to-end) layer and HRVST/AdMob work are separate items.
- Checks: `tsc --noEmit` clean, ESLint clean on `src/lib/storage`.
- Cognito: no sign-in or token path offers it (commit 314dc9f). Remaining mentions are "not offered" statements and tests that pin that.

## 3 December 2026, AdMob ad privacy hook (Claude Code)

- Native AdMob shell (`CumulusAds`, Android and iOS) uses Google TEST ids by default, marked TEST in `apps/capacitor/android/app/build.gradle`. Production ids come only from Gradle properties / env and are not in git.
- Web: `AdPrivacyOptions` in Account > Privacy shows "Ad privacy choices" only when UMP says privacy options are required (native shell only). No other UI change.
- Android gate on this PC: `cap sync android` OK; `gradlew assembleDebug testDebugUnitTest lint` BUILD SUCCESSFUL. Phone `14840705AJ005129` still has v4 signed with a different key, so the debug install is refused (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`); uninstalling would wipe its data, so it was not done.
- `src/lib/native-ads.test.ts` passes 2/2; ESLint and `tsc --noEmit` clean.

## 3 December 2026, Cognito removed (Claude Code)

Per `STORE-LAUNCH-RULES.md` section 0:

- Amazon Cognito is no longer offered anywhere in this repo. Removed the opt-in Cognito issuer override (`CUMULUS_COGNITO_USER_POOL_ID`, `CUMULUS_COGNITO_REGION`), the pool parser, the Cognito tenant fallback in token verification, and `LEGACY_COGNITO_ISSUER`. The issuer is Cumulus://ID (or `CUMULUS_OIDC_ISSUER` for any other OIDC issuer).
- Tokens from a Cognito issuer are refused by the issuer check. Existing user records are not touched.
- Tests: `src/lib/auth/cumulus-issuer.test.ts` pins that the Cognito settings are ignored and that the issuer module names no Cognito pool. `scripts/preflight.test.mjs` uses a neutral dead issuer.
- No Cognito or Amplify SDK was in `package.json`; S3 and SES usage is unrelated and unchanged.
- Checks on this worktree: issuer tests 8/8, preflight tests 13/13, `tsc --noEmit` clean, ESLint clean on the changed files, `vite build` succeeds.

## 3 December 2026, store launch rules (Claude Code)

Per `STORE-LAUNCH-RULES.md`:

- **Sign-in**: still Cumulus ID only. The sign-in screen names Google and Apple ("Use your Cumulus ID, Google or Apple account") only for providers that `<issuer>/api/auth/providers` lists, read server-side through `/api/social-providers` (empty list when the issuer is unreachable or the shape is unknown). No direct Google/Apple buttons: Cumulus ID has no `provider=` hint on authorize yet, and this app adds no Google or Apple SDK.
- **Account deletion**: in-app control already existed (Settings, Delete, 7-day grace). Added the public `/account/delete` page (en/ru) for Play's deletion-URL field.
- **Privacy**: `/legal/privacy` now exists on the US copy (`src/lib/legal/privacy-us.ts`, a visible noindex draft until `MAIL_LEGAL_US_REVIEWED=yes`; the owner must have it checked). Settings has a Privacy link. `docs/play-data-safety.md` matches the code.
- **iOS**: `PrivacyInfo.xcprivacy` (collected data, AdMob tracking domains, UserDefaults CA92.1, file timestamp C617.1, boot time 35F9.1), `NSUserTrackingUsageDescription`, ATT requested after UMP and before the first ad request (ads start either way; without permission they are non-personalized), `ITSAppUsesNonExemptEncryption=false`. Not built here (no Xcode on this PC); CI builds it on macOS.
- **Android**: `allowBackup=false`; targetSdk 36; permissions INTERNET only; UMP before ads (existing). Gate on DESKTOP-TUMOL3M: `cap sync android`, `assembleDebug`, `testDebugUnitTest`, `lint` all BUILD SUCCESSFUL. The phone (`14840705AJ005129`) appeared after the gate: install is refused with `INSTALL_FAILED_UPDATE_INCOMPATIBLE` (installed v4 is signed with a different key; uninstalling would wipe its data, so I left it).
- **Consent gate needed for store review**: HRVST (and Amplitude) are always on with no consent; Play and App Store review would need a gate on web, Android and iOS builds. Code unchanged, awaiting William's decision.
- Not done, needs William: production AdMob ids, Apple Sign in credentials (on the Cumulus ID server), a UMP "privacy options" re-entry point, reviewed privacy text.

## 3 December 2026, Android versionCode (Claude Code)

- **Android `versionCode` 5, `versionName` 1.0.5** (was 1 / 1.0). The test phone has `app.cumuluscloud.mail` at versionCode 4, so 1 was refused as a downgrade.
- Gate on DESKTOP-TUMOL3M: `cap sync android`, `assembleDebug`, `testDebugUnitTest` and `lint` all pass (BUILD SUCCESSFUL).
- Device install (`14840705AJ005129`): refused with `INSTALL_FAILED_UPDATE_INCOMPATIBLE` (signatures do not match). The installed v4 is signed with a different key than the debug keystore. Not a downgrade any more; it needs either the original signing key or an uninstall (which wipes the app's data), so I left the phone's app alone. The installed v4 is running, no `FATAL EXCEPTION` in logcat.

## 2 December 2026, ninth pass (Claude Code)

- **Verification pass, no product change needed.** The HRVST collector is still byte-identical to HRVST's
  `src/collector/hrvst-usage.js` (unchanged upstream since `d0bcc3d`; later HRVST commits touch other files).
  AdMob unchanged: Google's TEST ids only, marked TEST; no production ids exist in this repo.
- `npm run build` and `npm run bundle:check` pass. `npm run csp:check` needs Playwright's Chromium
  (`npx playwright install`), which is not installed on this machine; not a code failure.

Checks: typecheck clean, lint clean, `npm test` 0 failures (794 pass, 3 skipped).

## 2 December 2026, eighth pass (Claude Code)

- **HRVST collector re-synced** again, to HRVST `d0bcc3d` (byte-identical; SHA-256 pin updated). New upstream:
  the device queue of unsent events is bound to the signed-in person's Cumulus ID (`owner`), and sign-out or
  `clear()` empties it.
- `/api/hrvst/token` now also returns `owner` (the person's Cumulus ID from the linked account row). The usage
  client passes `owner` to `init`, drops the token and the on-device queue (`hrvst-usage:q:hrvst`) on sign-out
  and before a new sign-in, so nothing waiting goes out under the next person. No UI change.
- AdMob unchanged: Google's TEST ids only, marked TEST.

Checks: typecheck clean, lint clean on touched dirs, `npm test` 0 failures (308 script, 797 unit).

## 2 December 2026, seventh pass (Claude Code)

- **HRVST collector re-synced** with HRVST `src/collector/hrvst-usage.js` at `704df99` (it had moved on since
  `ee5b86d`). The copy is byte-identical again and the SHA-256 test pins the new version. New upstream:
  a random id on every event so HRVST stores a resent batch once, typed catalog helpers, automatic
  error and web-vitals capture (error text sent only as an 8-hex hash; no keystrokes, clipboard or form
  values), and `assign()` for experiments. Types in `hrvst-usage.d.ts` cover the new methods.
- **Cumulus events now use HRVST's event catalog**: section changes are `screen.view` with `route` `/mail`,
  `/drive`, … (were the free name `view`), and each signed-in page load sends `app.open` with `platform`
  only (`android`/`ios` inside the Capacitor shells, `web` otherwise; never a device or browser string).
  These now show up in HRVST's navigation, paths and overview reports. `mail.send` / `mail.schedule`
  unchanged. Still nothing from message content. No UI change.
- Removed the stale `apps/capacitor/capacitor.config.json` (appId `com.cumulus.mail`, `webDir ../web`, which
  does not exist). The CLI already used `capacitor.config.ts`; `npx cap config` confirms
  `app.cumuluscloud.mail` and `www`.
- AdMob unchanged: Google's TEST ids only, marked TEST; no production ids exist in this repo.

## 2 December 2026, sixth pass (Claude Code)

- **IMAP bridge SMTP submission**, behind switches: `MAIL_BRIDGE_SUBMIT=on` on the server and
  `MAIL_BRIDGE_SMTP=on` (with `MAIL_BRIDGE_WRITE=on`) on the bridge open SMTP on `127.0.0.1:1025`: STARTTLS
  first, then AUTH PLAIN or LOGIN with the bridge password (wrong passwords count in the shared LOGIN guard).
  `POST /api/bridge/submit` files the message in Sent and sends it the way the app does. From must be one of
  the mailbox's own addresses; Bcc, and an envelope that leaves out a Cc, are refused. A retry, or the
  client's APPENDed Sent copy, is the same message and is not sent twice. Size capped at MAIL SIZE and while
  reading DATA; a revoked app password ends the session. Authz sweep probes the new route (401).
  `docs/imap-bridge.md` updated. Production use waits on the outbound path (#40).
- **Large files no longer get a dead link.** A file over 25 MB used to become a
  `drive.cumuluscloud.app/s/…` link with nothing behind it, kept only in the sender's copy, so the file
  silently never went out. The composer now refuses it with a note (en and ru). A real Drive hand-off waits on
  Drive: its `POST /v1/shares` caps links at 900 seconds and files at 50 MB. Choice of files is
  `src/lib/mail/attach-plan.ts`, with tests.
- HRVST collector re-checked byte-identical to HRVST's `src/collector/hrvst-usage.js`; AdMob still TEST ids only.

Checks: typecheck clean, lint clean, `npm test` 0 failures (308 script tests, 789 unit tests).

## 2 December 2026, fifth pass (Claude Code)

- **HRVST usage collection** through the official collector, copied byte-for-byte from HRVST
  (`src/lib/hrvst/hrvst-usage.js`, SHA-256 checked by a test). On when `HRVST_USAGE_URL` is set
  (`HRVST_USAGE_URL_RU` for the Russia copy); off and invisible otherwise. `/api/hrvst/token` hands the tab
  the endpoint and the person's Cumulus ID token; the collector starts after load, when idle, in its own
  chunk. CSP `connect-src` gains only the HRVST origin, only while configured. Events: section views,
  `mail.send`, `mail.schedule`; nothing from message content. No UI change. Tests run the real collector
  against a recording fetch: record creation, Bearer token, `credentials: omit`, queued events, token
  refresh, and nothing at all when signed out or unconfigured.
- **IMAP bridge STORE**: with writes on, mail clients set read and starred (`\Seen`, `\Flagged`) through
  `POST /api/bridge/flags`; other flags stay refused.
- **AdMob** (previous pass, unchanged): Capacitor Android and iOS shells with Google's TEST ids only, marked
  TEST; production ids still to be supplied.

Checks: typecheck clean, lint clean, unit tests pass, `build:node` succeeds, client bundle guard clean.
`csp:check` could not run on DESKTOP-TUMOL3M (Playwright's headless Chromium is not installed there).

## 2 December 2026, fourth pass (Claude Code)

- **IMAP bridge program works.** `bridge/cumulus-bridge.mjs` (`npm run bridge`) was a stub that served an empty
  INBOX. It now serves the real mailbox read-only through the bridge API (`/api/bridge/folders`, `sync`, `fetch`,
  `search`, `idle`):
  - LOGIN (constant-time, locked after 5 failures), CAPABILITY, LIST/LSUB with SPECIAL-USE and modified UTF-7
    names, STATUS, SELECT/EXAMINE (always READ-ONLY), CLOSE/UNSELECT.
  - FETCH / UID FETCH: FLAGS, INTERNALDATE, RFC822.SIZE, ENVELOPE, BODY/BODYSTRUCTURE, BODY[...] sections and
    partials, sizes in octets. Flags come from the sync, so a flags-only FETCH downloads nothing.
  - SEARCH / UID SEARCH: text keys go to the encrypted word index, flags, dates, UID and sequence sets locally;
    AND/OR/NOT.
  - NOOP/CHECK report EXPUNGE, EXISTS and flag changes; IDLE long-polls the server until DONE.
  - STARTTLS is required before LOGIN. A self-signed P-256 certificate for localhost/127.0.0.1 is made on first
    start (no new dependency) and its fingerprint printed; plaintext a client sends after STARTTLS is dropped.
  - `--save-token` keeps the app password in the OS keychain (macOS Keychain, Windows DPAPI, Linux Secret
    Service), passed over stdin; later starts read it from there.
  - Every write answers `NO [CANNOT] read-only bridge`. Client setup is in `docs/imap-bridge.md`.
  - Hardening: failed LOGINs count across connections (10 a minute); at most 20 connections; one message cache
    for all connections, capped at 64 messages and 64 MB; a revoked app password (401/403) ends the session
    with BYE, also during IDLE, and a rate limit (429) asks the client to wait; a folder rebuilt on the server
    (new UIDVALIDITY) ends the session so the client resyncs; STATUS polls sync incrementally; ID and
    NAMESPACE answered for Apple Mail and Outlook; FETCH BINARY (not advertised) is refused.
  - `npm run build:bridge` bundles it into one 50 KB file (`dist/bridge/cumulus-bridge.mjs`, plus its SHA-256)
    that runs on plain Node 20+ with no checkout or install.
- **Sheets**: 31 more functions (`SIGN`, `TRUNC`, `CEILING`, `FLOOR`, `EXP`, `LN`, `LOG`, `LOG10`, `PI`, `LARGE`,
  `SMALL`, `STDEV`, `STDEVP`, `VAR`, `VARP`, `FIND`, `SEARCH`, `SUBSTITUTE`, `REPLACE`, `REPT`, `EXACT`,
  `PROPER`, `TEXTJOIN`, `ISBLANK`, `ISNUMBER`, `ISTEXT`, `ISLOGICAL`, `ISERROR`, `ISNA`, `CHOOSE`, `XOR`), and
  `IFS`, `SWITCH`, `IFNA` evaluated lazily like `IF`, and dates as day serials (`DATE`, `DATEVALUE`, `YEAR`,
  `MONTH`, `DAY`, `WEEKDAY`, `DAYS`, `EDATE`, `TODAY`).
- **CI e2e was red** on every run since before this pass: the Sheets 400-cell test pressed Escape on row 200 and
  only passed where the browser fires blur on a removed input, which then saved the edit Escape had cancelled.
  Escape now cancels reliably, and the test saves row 200 with Enter. CI green on all five jobs.
- **Lint**: 0 errors and 0 warnings (the security-key unlock moved out of the component file). CI actions are on
  v5 (Node 24).
- **i18n check**: the extractor reads every file as TSX, so a generic arrow (`async <T>(…) =>`) in a non-UI
  module looked like JSX text and failed the Russian-coverage test. The bridge client uses a function declaration.

Checks: typecheck clean, lint 0 errors, `npm test` passes (0 failures), `build:node` succeeds. The bridge was
also run end to end over real sockets with STARTTLS (TLS 1.3) against a local stand-in server, and with
Python's `imaplib` as the client: plaintext LOGIN refused, then STARTTLS, LIST (UTF-7 names), SELECT, STATUS,
FETCH of BODYSTRUCTURE, ENVELOPE, a whole message and a single MIME part (UTF-8 octets intact), SEARCH, and
STORE refused.

## 2 December 2026, third pass (Claude Code)

- **Meet**
  - A device that leaves takes its video tile with it; before, its frozen picture stayed until you left.
  - A name sent before the first media track is kept; the tile showed the raw device id before.
  - Mute and camera-off reset for the next meeting. A double click or a closed view no longer opens a second room
    or leaves the camera on.
  - A full meeting (8 devices), or a relay that refuses the device (signed out, not allowed), ends the join with a
    notice (en and ru) instead of polling forever. Closing a room twice sends one leave.
- **Sheets**
  - Enter moves down and Tab right (Shift goes back), Escape cancels. The grid grows past row 30, so every row
    up to 200 can be reached. An unchanged cell is not saved again.
  - `VLOOKUP`, `HLOOKUP`, `INDEX`, `MATCH`, `SUMIFS`, `COUNTIFS`, `AVERAGEIFS`, with `#N/A` and `#REF!`.
- **Drive**: restoring from the trash counts against the 500-file cap, as an upload does.
- **Tooling**
  - `npm run build:node` and `build:workers` work on Windows. `with-app-env` now takes leading `NAME=value` pairs,
    so the scripts no longer need a POSIX shell.
  - `with-app-env` finds `vite` when plain `node` starts it, as `scripts/e2e.mjs` does.

Checks: typecheck clean, lint 0 errors, unit tests pass, `npm run test:e2e` 71/71 in Chromium. `build:node`,
`build:workers` and `build:inbound` succeed on Windows.

## 2 December 2026, second pass (Claude Code)

- **CI was red on every push** since before this pass: `npm ci` on Node 22 / npm 10 refused the lock file
  (`lru-cache@11.5.4`, an optional peer of nitro's unstorage, missing). The lock now carries it; `npm ci` works
  under npm 10 and 11. CI also cancels a run superseded by a newer push. First green run: all five jobs.
- **Docs**: an edit typed in the 0.8 s before leaving the view was dropped; a title change while a body edit
  waited overwrote it. Both kept now (e2e test fails on the old code).
- **Docs and Sheets caps**: the server keeps the newest 25 documents and 10 sheets, so a 26th document silently
  deleted the oldest on save. "New document" / "New sheet" are disabled at the cap (hint in en and ru); a cell
  past 400 is refused instead of vanishing after a reload.
- **Drive server**: renaming, moving, trashing, restoring or deleting a folder row carries its contents; a folder
  cannot move into itself. (No view controls for folders yet — see Open.)
- **Downloads** (Drive, backup, keys, contacts) share `src/lib/save-file.ts`, which revokes the object URL after
  the save starts; Firefox and Safari could cancel the download before.
- **Sheets**: `^`, `%`, `$A$1` references, `ROUND` halves away from zero, case-insensitive text comparison,
  number < text < TRUE/FALSE ordering, cells typed TRUE/FALSE are booleans (skipped by SUM over a range).

Checks: typecheck clean, lint 0 errors, unit tests pass, Suite e2e 5/5 locally, `vite build` succeeds, CI green.

## 2 December 2026, 12-hour session (Claude Code)

State at start: `npm run typecheck` failed, the app could not boot, and on Windows `npm test` ran 0 tests
while reporting success. `npm run build` could not start vite on Windows.

Done:

- **Restored five files the hourly autopilot broke** (`aba031f`): `src/router.tsx` (no `getRouter`),
  `src/routes/__root.tsx`, `server/middleware/labyrinth.ts`, both Capacitor configs. Typecheck is clean again.
- **Drive**
  - Uploads respect the plan storage quota when `MAIL_ENFORCE_STORAGE` is on, like inbound mail and IMAP APPEND.
  - An upload pick sends what fits and names what it skipped: over 25 MB, past 10 files, or refused by the
    server. It no longer stops at the first failure.
  - **New folder** is stored as a folder row with no bytes, so an empty folder survives a reload.
- **Sheets**: 25 more functions (`PRODUCT`, `MEDIAN`, `COUNTA`, `COUNTBLANK`, `SUMIF`, `COUNTIF`,
  `AVERAGEIF`, `IFERROR`, `AND`, `OR`, `NOT`, `ROUNDUP`, `ROUNDDOWN`, `INT`, `MOD`, `POWER`, `SQRT`,
  `CONCAT`, `CONCATENATE`, `LEN`, `UPPER`, `LOWER`, `TRIM`, `LEFT`, `RIGHT`, `MID`).
- **Meet, security fix**: a device id now belongs to the mailbox that joined with it. Before, anyone in a room could:
  - poll as another device and receive its offers and answers;
  - send signals in another device's name;
  - make another device leave.
- **Outbound SMTP**: STARTTLS to a relay named by IP address threw before the certificate check, because Node
  refuses an IP as SNI. Fixed.
- **Tooling**
  - `npm test` globs work under cmd.exe.
  - `.gitattributes` makes LF the line ending everywhere.
  - `deploy-dry-run.mjs` and `csp-check.mjs` no longer run their CLI when imported.
  - `with-app-env` starts `vite` on Windows.
  - The symlink tests use junctions.
- **Dependencies**: `npm audit` is clean (minimatch 11.0.10, cross-spawn 7.1.2; both are lint tooling only).

Checks on DESKTOP-TUMOL3M: typecheck clean. Lint has 0 errors. `npm test` (991 tests) passes. `npm run build` succeeds. i18n is current.
`npm run test:e2e` passes 70 of 70 in Chromium, including the Drive, Docs, Sheets and Meet views. The Russian
dates e2e now pins its browser to UTC, as CI is, because the reader shows the viewer's own time zone after
hydration.

## Open

- Drive has no "move to folder" or "delete folder" control. The server already supports moves
  (`updateDriveFile` with `folder`). Adding the controls is a UI change, so it needs the owner's word.
- Paid plans: `docs/plans.md`.
- IMAP bridge: no signed packages yet (phase 4); no SMTP (sending stays in the web app).

## 2026-12-03 — 512-bit at-rest format (cumulus-enc-v2), first step

- Added `src/lib/storage/cascade.ts`: 64-byte master key, HKDF-SHA-512 sub-keys per context, AES-256-GCM then ChaCha20-Poly1305 cascade with independent random nonces, both tags verified on open, version header bound as AAD. There is no AES-512; the format never claims it.
- Tests in `src/lib/storage/cascade.test.ts` (10): round trip, bit flips fail, truncation and header damage refused, wrong master key fails, context swap fails, sub-key separation, input validation, nonce uniqueness, plaintext not visible in output.
- Build status: `tsc --noEmit` clean, eslint clean on the new files, storage test folder 32/32 passing.
- NOT YET WIRED: stored Mail, Drive and Exchange data still use the existing v1/v2 keyring layouts (`keyring.ts`). Migration to cumulus-enc-v2 (read old, re-encrypt on write or via a `keys:rekey`-style command) is the next step. It needs a rollback plan first: the existing design keeps older builds able to read stored values, so the new layout must not be written until that is decided.
- Also still open from the same brief: E2E Cumulus-to-Cumulus mail (hybrid X448 + ML-KEM-1024, Ed448 signatures, key directory), and the Mail/Drive/Exchange migration command.
