# Cumulus://Mail

Private email for every [Cumulus://ID](https://infinitum-corporation.vercel.app/products/cumulus-exchange). One address like `alex@cumuluscloud.app`, shared storage with Cumulus Drive, encrypted at rest. Mail between Cumulus accounts is marked end-to-end. Nothing in the mailbox is scanned for ads.

This client is the web app: inbox, compose, drafts, calendar, contacts, Architect tasks, and the Cumulus://Suite views — Drive, Docs, Sheets, and Meet. SCALVS briefs and drafts run on open-weight models through OmniRoute (`OMNIROUTE_API_KEY`, `OMNIROUTE_URL` default `http://localhost:20128/v1`), switching automatically to Cloudflare Workers AI (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_AI_TOKEN`) or Groq (`GROQ_API_KEY`) when one fails or stalls. The mailbox is stored on the server. Metadata is in the `cumulus_mail` Postgres schema, and attachment bytes go through the storage adapter (`MAIL_STORAGE=local` by default, under `MAIL_BLOB_DIR` or `.data/mail-blobs`). The S3 driver uses AWS SDK v3 with the same `put` / `get` / `delete` / `probe` shape as the Drive driver. Subjects, addresses, snippets, headers, display names, signatures, and authentication results are encrypted in Postgres. An address is found by its domain, then by an HMAC under that tenant's key. Mail between local Cumulus addresses is delivered inside the app. This preview does not send to external addresses.

## Suite views

The sidebar carries the whole Cumulus://Suite next to Mail, in the same house style:

- **Drive** — files this mailbox stores in the same sealed blob storage as attachments, counted in the same quota. Folders, starring, trash, and delete-for-good live in `cumulus_mail.drive_files` (migration `0026_suite.sql`); names and folders are sealed per tenant like subjects. Core in `src/lib/suite/drive.ts` / `drive-store.ts`, panel in `src/components/mail/suite-panels.tsx`.
- **Docs** — plain-text documents sealed inside the mailbox settings row, like the calendar (`src/lib/suite/docs.ts`). 25 documents of 20,000 characters; edits save through the normal mailbox save with a pause in typing.
- **Sheets** — small spreadsheets in the same sealed settings row (`src/lib/suite/sheets.ts`). Cells hold text or formulas: `SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`, `COUNTA`, `COUNTBLANK`, `PRODUCT`, `MEDIAN`, `SUMIF`, `COUNTIF`, `AVERAGEIF`, `SUMIFS`, `COUNTIFS`, `AVERAGEIFS`, `VLOOKUP`, `HLOOKUP`, `INDEX`, `MATCH`, `IF`, `IFERROR`, `AND`, `OR`, `NOT`, `ABS`, `ROUND`, `ROUNDUP`, `ROUNDDOWN`, `INT`, `MOD`, `POWER`, `SQRT`, `CONCAT`, `LEN`, `UPPER`, `LOWER`, `TRIM`, `LEFT`, `RIGHT`, `MID`, ranges, `$A$1` references, arithmetic with `^` and `%`, comparisons (case-insensitive for text), and `&`. The evaluator is pure, runs on the device, and reports `#DIV/0!`, `#VALUE!`, `#NAME?`, and `#CYCLE!`, `#N/A` and `#REF!` like the big spreadsheets.
- **Meet** — small video meetings as a full-mesh WebRTC room over the signalling relay at `/api/rtc` (`src/lib/meet/`, tables in migration `0026_suite.sql`). The server matches devices and forwards offers, answers, and ICE candidates without reading them; media flows browser-to-browser and never touches it. Roster rows expire after 30 seconds, signals after 5 minutes; a room holds up to 8 devices.

Calendar and Contacts were already part of the mailbox. All four views load on first use, so the mail chunk stays as it was.

Addresses default to `@cumuluscloud.app`. The app host defaults to `mail.cumuluscloud.app`. Override either with `MAIL_DOMAIN` and `MAIL_APP_HOST` (or `VITE_MAIL_DOMAIN` and `VITE_MAIL_APP_HOST` in the browser). Blob encryption uses `MAIL_BLOB_KEY` (32 bytes, hex or base64). At rest, the new `cumulus-enc-v2` format (src/lib/storage/cascade.ts) uses 512-bit key material: AES-256-GCM + ChaCha20-Poly1305 cascade, HKDF-SHA-512 key derivation (there is no AES-512). Stored blobs are sealed with it when `MAIL_ENC_KEY_512` (64 bytes, hex or base64) is set; without that key the v1 AES-256-GCM layout is still written. Both formats open; `upgradeAtRest` (src/lib/storage/at-rest.ts) re-seals a v1 value to v2. Documented as "512-bit key material (AES-256-GCM + ChaCha20-Poly1305 cascade, HKDF-SHA-512)". Cumulus://ID is the realm `https://id.cumuluscloud.app/realms/cumulus`, so the OIDC issuer defaults to it (the same issuer sign-in uses). Any other OIDC issuer can be named with `CUMULUS_OIDC_ISSUER`. Amazon Cognito is not offered: no sign-in path uses it and no setting names a Cognito pool. The signing keys come from that issuer's discovery document, with `CUMULUS_OIDC_JWKS_URL` as an override. No client secret is needed: Mail verifies tokens, it never exchanges a code. `npm run build:inbound` writes `dist/inbound/index.js` and `dist/inbound/metadata.json` for a Cloudflare Workers script upload. DNS templates for that Cloudflare zone live in `docs/dns/`. The inbound worker config lives in `workers/email/wrangler.jsonc` (worker name `cumulus-mail-inbound`) and is not deployed by this repository. `npm run build` stays on the Vercel preset. `npm run build:node` builds a plain Node server (Nitro `node-server`) for the Russia copy on Yandex Cloud, packaged by the `Dockerfile`; see `docs/deploy/yandex-ru.md`. `npm run build:workers` builds the API for Cloudflare with Nitro preset `cloudflare-module` as worker `cumulus-mail-api` on workers.dev, with no route on `mail.cumuluscloud.app`. Inbound SPF, DKIM, and DMARC use a fixture resolver unless `MAIL_AUTH_DNS=live`. Deploy steps are in `docs/deploy/cloudflare-handoff.md`.

## Sign in

People sign in with Cumulus ID only: "Sign in with Cumulus ID", or "Create a Cumulus ID" for people without one, both on the same screen. Each runs OAuth 2.0 authorization code + PKCE against `https://id.cumuluscloud.app` (`/api/id/authorize`, `/api/id/token`) as the public client `cumulus-mail`, and the person comes back signed in. There is no local password, passcode or PIN. Set `CID_ISSUER` to a mirror (for example one that loads in Russia without a VPN) and `CID_CLIENT_ID` to override the client. Cumulus ID returns codes only to origins registered for the client in nexus (`mail.cumuluscloud.app`, `ru.mail.cumuluscloud.app`).

## Run

```sh
npm install
npm run dev
```

Open the printed local address. The dev server listens on port 8080.

### Without Cumulus ID (local only)

To try the app on your machine without signing in, turn sign-in off and give it a throwaway encryption key:

```sh
export MAIL_BLOB_KEY=$(openssl rand -hex 32)   # 32 random bytes; a new one each time is fine
VITE_AUTH_ENABLED=false npm run dev
```

With sign-in off and no `DATABASE_URL`, every visitor is the same dev user and the mailbox lives in an
in-process PGLite database (sample mail included). The server refuses this mode when `DATABASE_URL` is
set, so it can never share one user across a real database. Without `MAIL_BLOB_KEY` the page shows
"MAIL_BLOB_KEY is not set" and nothing is saved. Never reuse a local key in production.

### Browser tests

`npm run test:e2e` starts the dev server in that local mode on a free port, runs the Playwright smoke tests in
`e2e/` (inbox, saving, keyboard shortcuts, folders, phone layout) in Chromium, and stops the server. Set
`E2E_CHROMIUM_PATH` to use a specific Chromium; `npx playwright install chromium` installs Playwright's own.

## Stack

TanStack Start, React 19, Tailwind 4. `npm run build` produces the Vercel output.

## HRVST usage

Usage goes to the signed-in person's Infinitum user file at HRVST, through the official collector
(`src/lib/hrvst/hrvst-usage.js`, an unmodified copy of HRVST's `src/collector/hrvst-usage.js`; a test checks
its SHA-256). Built in, no switch, no UI. Set `HRVST_USAGE_URL` (for example `https://<hrvst host>/v1/usage`;
`HRVST_USAGE_URL_RU` for the Russia copy) to turn it on; unset, nothing is sent and the CSP is unchanged.
HRVST must list this copy's origin in its `HRVST_USAGE_ORIGINS`.

- `/api/hrvst/token` gives the tab the endpoint and the person's own Cumulus ID token (same origin only,
  `no-store`); HRVST checks the token at Cumulus ID. The CSP's `connect-src` gains the HRVST origin only.
- Events: HRVST catalog `screen.view` with `route` (`/mail`, `/calendar`, `/contacts`, `/tasks`, `/drive`,
  `/docs`, `/sheets`, `/meet`), `app.open` with `platform` (`web`, `android`, `ios`), `mail.send` and
  `mail.schedule`. The collector also reports errors (message as an 8-hex hash only) and web vitals. No content, subjects, addresses, file names or search text. Export and erase are HRVST's
  (`GET /v1/me/export`, `POST /v1/me/erase`). The privacy notice must say this collection exists.

## Labyrinth

An explicit artifact SDK and same-origin relay require real Cumulus ID credentials,
not this app's preview/Better Auth identity. See [integration contract and inherited review blockers](LABYRINTH.md).
