# Admin mailbox: william@cumuluscloud.app

William Aaron Turner's Cumulus://ID is the forever admin identity for Infinitum products.

| | |
| --- | --- |
| Cumulus://ID | `cid_2ac15695-fc4b-4c78-8edf-f9ca6267783a` |
| Username on that identity | `williamaaronturner` |
| Address Cumulus://ID issues | `williamaaronturner@cumuluscloud.app` |
| Mailbox | `william@cumuluscloud.app` |
| Display name | William Aaron Turner |

`Willaim@cumulusmail.app` was a typo. The local part is `william`. `cumulusmail.app` is not registered, so it is stored only as an alias. Mail for it is accepted when a message actually reaches the inbound worker. Nothing here registers that domain or changes DNS.

The mailbox is created by `ensureFounderMailbox` (`src/lib/mail/founder.ts`). A Cumulus://ID login is not required. The inbound worker runs it before it accepts a message, and again on its scheduled tick. The API cron (`POST /api/cron/tick`) does the same. Opening or saving the mailbox keeps the address and both aliases. Another mailbox cannot take them. Account deletion refuses this tenant.

## What receives mail today

Email Routing on `cumuluscloud.app` is on. MX points at Cloudflare. The catch-all rule "All Cumulus addresses to the Cumulus://Mail Worker" sends every recipient to worker **`cumulus-mail`** (the live page), not `cumulus-mail-inbound`.

That page worker delivers with the post office in the `cumulus-mail` document (`public.nexus_docs` on the shared Infinitum database). It rejects a recipient that has no mailbox there: "No such Cumulus://Mail address, or the mailbox is full."

`cumulus-mail-inbound` (this repo) writes `cumulus_mail` on the dedicated Mail database (`percackrrhhreusasspr`). It does not see mail until the catch-all names that worker. This repository does not change the catch-all.

## After this pull request is merged

1. Deploy **`cumulus-mail-inbound`** from that commit (`workers/email`, `npx wrangler deploy`). Do not deploy over the worker name `cumulus-mail`. Do not put secrets in git. The existing secrets stay: `MAIL_BLOB_KEY`, `SUPABASE_S3_ACCESS_KEY_ID`, `SUPABASE_S3_SECRET_ACCESS_KEY`.
2. The worker cron (`* * * * *`) calls `ensureFounderMailbox` and inserts the mailbox under the Cumulus://ID above. No SQL with the blob key is required.
3. Confirm `cumulus_mail.mailboxes` has tenant `cid_2ac15695-fc4b-4c78-8edf-f9ca6267783a`. The address column is ciphertext. Routing is `cumulus_mail.address_routes` for `cumuluscloud.app` and, for the typo alias only, `cumulusmail.app`.
4. Mail to `william@cumuluscloud.app` still arrives at worker `cumulus-mail` until the catch-all is changed. The post office document `public.nexus_docs` id `cumulus-mail` on the shared Infinitum database was given this address on 2026-11-29 (document version 30153), bound to the Cumulus://ID above, with `williamaaronturner@cumuluscloud.app` as an alias. A worker isolate that loaded that document before the write can replace the whole document from memory the next time it saves. If the address disappears from the document, put the same mailbox back. Switching the catch-all to `cumulus-mail-inbound` is the cutover in `docs/deploy/cloudflare-handoff.md`. Do that only after the real-database inbound probe in that handoff passes. This file does not switch it.

## Outbound

Mail from this mailbox to another Cumulus address in the same database is delivered inside the app.

Mail to an address outside Cumulus stays queued until `MAIL_SMTP_HOST` is set on the worker that sends (see `docs/deploy/outbound-smtp.md`). This change does not set SMTP, a DKIM private key, or a `send_email` binding.

The zone already publishes SPF (`v=spf1 include:_spf.mx.cloudflare.net ~all`), Cloudflare Email Routing DKIM (`cf2024-1._domainkey`), and DMARC (`p=reject`). Those records authenticate mail Cloudflare Email Routing sends. They do not by themselves send mail from this app.
