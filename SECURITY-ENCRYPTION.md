# Security: inf512-v1 encryption in Cumulus Mail

**There is no "AES-512".** inf512-v1 means *512-bit key material*: a 64-byte master key,
AES-256-GCM envelopes in the frozen `INF5` layout, HKDF-SHA-512 subkeys, HMAC-SHA-512 and
SHA-512. The primitives are the vendored reference implementation in `third_party/inf512-v1/`
(upstream: `InfinitumCorp/infinitum-crypto`, commit in `third_party/UPSTREAM.md`) — this repo
does not re-implement any of them, and the envelope bytes are frozen by the shared vectors in
`third_party/inf512-v1/vectors/inf512-v1.json`.

## What is covered

| Data | Where | How |
|---|---|---|
| Message fields (subject, body, from/to/cc names+addresses, snippet, headers, auth results, delivery, geo, extras) | Postgres `cumulus_mail.messages`, sealed per field via `src/lib/mail/field-crypto.ts` | inf512 GCM (`cm2.` prefix), info = `inf512-v1\|cumulus-mail\|meta\|<tenantId>` |
| Mailbox settings, signature, display name, Docs and Sheets bodies, calendar, contacts, factors, suppressions, aliases, drive file names/folders | other text columns across `cumulus_mail` tables through the same `sealText`/`openText` path | same as above |
| Attachment and raw-mail bytes, Cumulus Drive files, share blobs | storage drivers under `src/lib/storage/` | AES-256-GCM under the tenant's blob key (pre-inf512 layout `cm1.`/keyring v2; reads support all layouts) |
| Equality lookups (address routing, aliases, suppression, search rows) | blind indexes, `blindIndex()` | HMAC-SHA-256 under a per-tenant stable key — deterministic by design so lookups work; not an encryption boundary |
| Inbound mail sealed on arrival for mailboxes with a public key | `src/lib/mail/zero-access.ts` + hybrid PQC (`pqc.ts`) | mailbox-key sealing, server holds nothing |

Envelopes carry no plaintext of the fields they cover: flipping one ciphertext byte fails
authentication, and a different tenant's key cannot open another tenant's field (tests:
`src/lib/crypto/inf512.test.ts`, `src/lib/mail/field-crypto-inf512.test.ts`).

## Master keys

- **Source**: `INF512_MASTER_KEY` (64 random bytes, hex or base64) when set; otherwise today's
  `MAIL_BLOB_KEYS` first entry / `MAIL_BLOB_KEY` (32 bytes) expanded to 64 bytes with HKDF-SHA-512
  under a fixed salt. The expansion is one-way and deterministic, so an existing deployment gets
  inf512 without new setup, and envelopes stay readable across restarts.
- Generate with `randomInf512Master()` (`src/lib/crypto/inf512.ts`). Never commit a key.
- Rotation stays what it was for blobs (`docs/design/blob-key-rotation.md`, `npm run keys:rekey`)
  and now covers `cm2.` field values too: rekey finds which ring entry opens each value, re-seals
  onto the current key, and skips values already current, so re-running is safe.
- Migration happens on read (every stored form — `cm2.`, `cm1.`, legacy plaintext — opens) and on
  write (`sealText` emits only `cm2.`). A save rewrites rows whose fields are not yet sealed.

## What is deliberately not covered

- **Transport**: TLS/OIDC and SMTP transport security are separate layers; at-rest encryption does
  not protect data in flight.
- **Searchable fields**: blind indexes and message-word rows are HMACs/deterministic forms that
  leak equality by design (they must, to route mail and search). Sizes and counts are visible.
- **Third-party internals**: OpenPGP armor produced by the `openpgp` library and whatever the AI
  providers do with prompts sent to them (see README's privacy notes) are outside this scheme.
- **Key availability**: losing every MAIL_BLOB_KEY(S) entry that opened a value loses that value;
  `keys:rekey` reports values it can no longer open instead of crashing.
- Not FIPS validated. The vendored XTS paths are unused here (browser/Worker environments get GCM
  only); Node runs the vendored node.ts code verbatim.
