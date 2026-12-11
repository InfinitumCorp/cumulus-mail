# Cumulus://Mail

Private email for every [Cumulus://ID](https://infinitum-corporation.vercel.app/products/cumulus-exchange). One address like `alex@cumuluscloud.app`, shared storage with Cumulus Drive, encrypted at rest. Mail between Cumulus accounts is marked end-to-end. Nothing in the mailbox is scanned for ads.

This client is the web app: inbox, compose, drafts, calendar, contacts, Architect tasks, and the Cumulus://Suite views — Drive, Docs, Sheets, and Meet. SCALVS briefs and drafts run on open-weight models through OmniRoute (`OMNIROUTE_API_KEY`, `OMNIROUTE_URL` default `http://localhost:20128/v1`), switching automatically to Cloudflare Workers AI (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_AI_TOKEN`) or Groq (`GROQ_API_KEY`) when one fails or stalls. The mailbox is stored on the server. Metadata is in the `cumulus_mail` Postgres schema, and attachment bytes go through the storage adapter (`MAIL_STORAGE=local` by default, under `MAIL_BLOB_DIR` or `.data/mail-blobs`). The S3 driver uses AWS SDK v3 with the same `put` / `get` / `delete` / `probe` shape as the Drive driver. Subjects, addresses, snippets, headers, display names, signatures, and authentication results are encrypted in Postgres. An address is found by its domain, then by an HMAC under that tenant's key. Mail between local Cumulus addresses is delivered inside the app. This preview does not send to external addresses.

## Suite views

The sidebar carries the whole Cumulus://Suite next to Mail, in the same house style:

- **Drive** — files this mailbox stores in the same sealed blob storage as attachments, counted in the same quota. Folders, starring, trash, and delete-for-good live in `cumulus_mail.drive_files` (migration `0026_suite.sql`); names and folders are sealed per tenant like subjects. Core in `src/lib/suite/drive.ts` / `drive-store.ts`, panel in `src/components/mail/suite-panels.tsx`.
- **Docs** — plain-text documents sealed inside the mailbox settings row, like the calendar (`src/lib/suite/docs.ts`). 25 documents of 20,000 characters; edits save through the normal mailbox save with a pause in typing.
- **Sheets** — small spreadsheets in the same sealed settings row (`src/lib/suite/sheets.ts`). Cells hold text or formulas: `SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`, `IF`, `ABS`, `ROUND`, ranges, arithmetic, comparisons, and `&`. The evaluator is pure, runs on the device, and reports `#DIV/0!`, `#VALUE!`, `#NAME?`, and `#CYCLE!` like the big spreadsheets.
- **Meet** — small video meetings as a full-mesh WebRTC room over the signalling relay at `/api/rtc` (`src/lib/meet/`, tables in migration `0026_suite.sql`). The server matches devices and forwards offers, answers, and ICE candidates without reading them; media flows browser-to-browser and never touches it. Roster rows expire after 30 seconds, signals after 5 minutes; a room holds up to 8 devices. A device id belongs to the mailbox that first polled with it: only that mailbox can poll, signal or leave as it (another gets 403).

Calendar and Contacts were already part of the mailbox. All four views load on first use, so the mail chunk stays as it was.

Addresses default to `@cumuluscloud.app`. The app host defaults to `mail.cumuluscloud.app`. Override either with `MAIL_DOMAIN` and `MAIL_APP_HOST` (or `VITE_MAIL_DOMAIN` and `VITE_MAIL_APP_HOST` in the browser). Blob encryption uses `MAIL_BLOB_KEY` (32 bytes, hex or base64). Cumulus://ID is the realm `https://id.cumuluscloud.app/realms/cumulus`, so the OIDC issuer defaults to it (the same issuer sign-in uses). Name another pool with `CUMULUS_COGNITO_USER_POOL_ID` (and `CUMULUS_COGNITO_REGION` when it is not the prefix of the pool id), or any other OIDC issuer with `CUMULUS_OIDC_ISSUER`. The signing keys come from that issuer's discovery document, with `CUMULUS_OIDC_JWKS_URL` as an override. The Cognito pool `https://cognito-idp.us-east-1.amazonaws.com/us-east-1_fRlMO7dna` once planned for it answers 404 for discovery and is no longer the default. No client secret is needed: Mail verifies tokens, it never exchanges a code. `npm run build:inbound` writes `dist/inbound/index.js` and `dist/inbound/metadata.json` for a Cloudflare Workers script upload. DNS templates for that Cloudflare zone live in `docs/dns/`. The inbound worker config lives in `workers/email/wrangler.jsonc` (worker name `cumulus-mail-inbound`) and is not deployed by this repository. `npm run build` stays on the Vercel preset. `npm run build:node` builds a plain Node server (Nitro `node-server`) for the Russia copy on Yandex Cloud, packaged by the `Dockerfile`; see `docs/deploy/yandex-ru.md`. `npm run build:workers` builds the API for Cloudflare with Nitro preset `cloudflare-module` as worker `cumulus-mail-api` on workers.dev, with no route on `mail.cumuluscloud.app`. Inbound SPF, DKIM, and DMARC use a fixture resolver unless `MAIL_AUTH_DNS=live`. Deploy steps are in `docs/deploy/cloudflare-handoff.md`.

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

## Labyrinth

An explicit artifact SDK and same-origin relay require real Cumulus ID credentials,
not this app's preview/Better Auth identity. See [integration contract and inherited review blockers](LABYRINTH.md).

## Google free AI (Gemini API free tier)

When `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) is set, the server's AI paths (SCALVS thread brief, search answers) try
Google first and keep OmniRoute / `AI_BASE_URL` as the fallback chain. The key is a Google AI Studio key from a
project on theinfinitumcorp@gmail.com; it lives only on the server and never reaches a client.

- **auto/best**: the model list is fetched at first use (cached ~6h); TTS, image, audio, live, embedding and other
  non-chat models are never chosen. "Best" ranks gemini-4-*, newest Flash, newest Pro, gemma-4-31b-it, newest Flash-Lite,
  gemma-4-26b-a4b-it. "Auto" ranks Flash-Lite, gemma-4-26b-a4b-it, gemma-4-31b-it, then Flash. Stable beats preview.
  `GEMINI_SMART_MODEL` / `GEMINI_FAST_MODEL` pin a model; `GEMINI_MODELS_JSON` is the fallback list if the list call fails.
- **Gemma**: a leading `<thought>` block is stripped from replies.
- **Failover**: 429, 403, 404, 5xx or a timeout cools that model down and tries the next, then the existing providers.
  A 503 cools it ~60 s; a zero-quota 429 (no free Pro quota) cools it 24 h.
- **Russia**: the Gemini API does not serve Russia. A "User location is not supported" reply cools Google for an hour and
  the other providers answer. Nothing here proxies around the block.
- **Privacy**: end-to-end-encrypted mail is never sent to a model. The Gemini free tier lets Google use prompts to
  improve its products, so only send what you are happy for Google to see.

## Add any LLM by configuration

Any model host can be added with no code change. Set `AI_PROVIDERS_JSON` (or `AI_PROVIDERS_FILE`, a path to a JSON
file) to an array of entries. The key is never in the JSON: `apiKeyEnv` names the env var that holds it, and entries
that embed a literal key (or an `Authorization`-style header, or credentials in the URL) are skipped with a warning.

| field | meaning |
|---|---|
| `name` | unique label (shows in logs) |
| `kind` | `openai` (any OpenAI-compatible server), `anthropic` (Messages API), `gemini` (Google, same client as above) |
| `baseUrl` | API root, e.g. `https://api.mistral.ai/v1` |
| `apiKeyEnv` | name of the env var with the key (optional for local servers) |
| `smart` / `fast` | list of model ids tried in order, or `"auto"` (default) to discover them from `GET /models` |
| `priority` | lower goes first. Google is 10; OmniRoute / Workers AI / Groq are 30-32; the default is 50 |
| `headers`, `enabled` | extra non-secret headers; `false` turns the entry off |

Failover is the same as for Google: a failing model is cooled (429 by `Retry-After`, 404 10 min, otherwise ~1 min),
the next model and then the next provider answer. A bad entry is skipped with one warning, never a crash.
Text chat only for now; the registry feeds the SCALVS thread brief and search answers.

```bash
# 1. An OpenAI-compatible host (Mistral; the same shape fits OpenRouter, Groq, Together, DeepSeek, xAI, vLLM)
AI_PROVIDERS_JSON='[{"name":"mistral","kind":"openai","baseUrl":"https://api.mistral.ai/v1","apiKeyEnv":"MISTRAL_API_KEY","smart":["mistral-large-latest"],"fast":["mistral-small-latest"],"priority":20}]'

# 2. Anthropic (x-api-key + anthropic-version are added for you)
AI_PROVIDERS_JSON='[{"name":"claude","kind":"anthropic","baseUrl":"https://api.anthropic.com","apiKeyEnv":"ANTHROPIC_API_KEY","smart":["claude-sonnet-5-5"],"fast":["claude-haiku-5-5"],"priority":25}]'

# 3. A local Ollama (no key; models discovered from /models)
AI_PROVIDERS_JSON='[{"name":"ollama","kind":"openai","baseUrl":"http://localhost:11434/v1","smart":"auto","fast":"auto","priority":60}]'
```
