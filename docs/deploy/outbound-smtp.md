# Outbound SMTP

Cumulus Mail can hand mail for outside addresses to an SMTP relay. **It is off by default.** With no
`MAIL_SMTP_HOST` set, mail to outside addresses is held in the Outbox exactly as before, and nothing is
written to the outbound queue.

Nothing in this repository deploys this or holds credentials. Set the variables below on the host that
runs the app (and, for retries, on the worker that runs the scheduled job).

## Settings

| Variable | Required | Meaning |
| --- | --- | --- |
| `MAIL_SMTP_HOST` | yes | Relay host. Unset means outbound is off. |
| `MAIL_SMTP_PORT` | no | Default `587`. `465` implies implicit TLS. |
| `MAIL_SMTP_SECURITY` | no | `starttls` (default) or `tls`. Plain-text SMTP is not offered. A server that does not advertise STARTTLS is refused. |
| `MAIL_SMTP_USER` | no | Turns on `AUTH PLAIN`. |
| `MAIL_SMTP_PASSWORD` | with user | **Secret.** Set it with the platform's secret store (`wrangler secret put`, Vercel encrypted env). Never commit it. |
| `MAIL_SMTP_HELO` | no | Name sent in `EHLO`. Defaults to `MAIL_DOMAIN`. |
| `MAIL_DKIM_SELECTOR` | no | Turns on DKIM signing. |
| `MAIL_DKIM_DOMAIN` | no | The domain the key is published for (`d=`), default `MAIL_DOMAIN`. Mail from that domain or its subdomains is signed. Mail from other domains (customers' custom domains) is sent **unsigned**, because a signature with no matching DNS key fails, and receivers treat that worse than none. |
| `MAIL_DKIM_KEY_PATH` | with selector (Node) | Path to the PEM private key. |
| `MAIL_DKIM_PRIVATE_KEY` | with selector (Workers) | **Secret.** PEM text, for hosts without a file system. `\n` escapes are accepted. |
| `MAIL_OUTBOUND_HOURLY_LIMIT` | no | Outside recipients per mailbox per hour, default 100. Over it, mail is still queued but goes out when the hour frees up. |
| `MAIL_OUTBOUND_DAILY_LIMIT` | no | Outside recipients per mailbox per 24 hours, default 500. Over it, mail is held (not queued) and its delivery line says so. |
| `MAIL_OUTBOUND_NEW_ACCOUNTS_HOURLY` | no | Outside recipients per hour for all mailboxes under a week old together. **Off unless set:** in launch week every mailbox is under a week old, so a fixed number would hold everyone's mail. Turn it on (for example 300) once most mailboxes are older and migration `0023` (an index it needs) is applied, to bound a wave of scripted sign-ups; each new mailbox is also on its own warm-up caps. |
| `MAIL_OUTBOUND_MAX_RECIPIENTS` | no | Distinct addresses outside Cumulus one message may go to (To + Cc), default 50; people inside Cumulus do not count. More is held with the reason, before anything is queued. |
| `MAIL_OUTBOUND_DEV` | no | `memory`: accept every message in memory and never send. For local development only. |

## DKIM

Signatures are `a=rsa-sha256; c=relaxed/relaxed` (RFC 6376) over From, To, Cc, Subject, Date,
Message-ID, the MIME headers, and the reply headers when present. To set it up:

1. Generate a key: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out dkim.pem`
2. Publish the public key at `<selector>._domainkey.<domain>`:
   `v=DKIM1; k=rsa; p=<base64 of: openssl rsa -in dkim.pem -pubout -outform DER>`
3. Set `MAIL_DKIM_SELECTOR` and the key variable on the host.

Publishing the DNS record is a manual step. This repository does not change DNS.

## Queue, retries and bounces

- When a sent message has outside recipients and outbound is on, one row per recipient goes into
  `cumulus_mail.outbound_queue` (migration `0008`). The recipient, envelope sender and raw message are
  sealed with the tenant key. The Sent copy's delivery line reads "Queued for delivery by SMTP."
- Due rows for the sender are tried at the end of the save that queued them. The rest, including
  retries, are sent every minute by the inbound worker's scheduled job (`handleScheduled` in
  `workers/email/src/index.ts`), after it releases scheduled drafts. The worker reads the
  `MAIL_SMTP_*` / `MAIL_DKIM_*` settings from its own bindings: set the plain ones as `vars`, and
  `MAIL_SMTP_PASSWORD` / `MAIL_DKIM_PRIVATE_KEY` with `wrangler secret put`. With none set, the job
  skips the queue.
- **2xx** marks the row sent. **5xx** records a bounce through the same code that stores incoming DSNs
  (`recordBounce` in `src/lib/mail/dsn.ts`). The address goes on the suppression list only when the
  failure is about the address (`suppressesAddress`: 5.0.x, 5.1.0–5.1.6, 5.2.1, 5.4.x); a relay refusing
  our sender or IP (5.7.x, a blocklist), the size or content (5.3.4, 5.6.x) or a full mailbox (5.2.2)
  bounces the message without suppressing the address. **4xx** and
  connection errors retry with exponential backoff (1 min, doubling, capped at 6 h) up to 8 attempts.
  After that the row bounces with its 4.x.x status, and the address is *not* suppressed.
- The Sent copy's delivery line shows "Sent by SMTP", "Retrying after …" or "Bounced (…)".

## Not yet covered

- **Over 24 MB.** A message larger than 24 MB once encoded (most providers cap at 25 MB) stays held, and its delivery line says so. So does one whose attachment bytes cannot be read.
- **Password-protected mail** keeps the link-only path. It is not sent by SMTP.
- **No HTML part.** Messages are sent as UTF-8 `text/plain` with a base64 body. Attachments go as `multipart/mixed`, each base64 with an RFC 2231 file name.
- **One recipient per SMTP transaction.** This keeps per-recipient retry state simple.
- **Sockets.** On Node the SMTP client uses `node:net` / `node:tls`. On Workers, both the inbound worker
  and the API worker (`CUMULUS_RUNTIME=cloudflare`, `defaultDial` in `src/lib/mail/outbound/config.ts`)
  use Cloudflare's `cloudflare:sockets` `connect()` (STARTTLS via `socket.startTls()`, implicit TLS via
  `secureTransport: "on"`), in `src/lib/mail/outbound/cf-socket.ts`. workerd's `node:tls` cannot upgrade a
  `node:net` socket, so STARTTLS over `node:net` fails there. Note that Workers block outbound
  port 25; use a relay on 587 or 465.
