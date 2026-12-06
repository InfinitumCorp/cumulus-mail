-- inf512-v1 field sealing (src/lib/mail/field-crypto.ts, src/lib/crypto/inf512.ts).
--
-- `sealed(value)` is true when the text carries a recognized sealed-field prefix:
--   cm2. — inf512-v1: "INF5" AES-256-GCM envelopes under a 64-byte master key (written now);
--   cm1. — the earlier AES-256-GCM layout (still read everywhere; rows keep working).
-- The save path in records.ts keeps an untouched row only when every stored text field is
-- sealed under either prefix; this function is that check, so the next prefix change is a
-- migration body edit instead of a query rewrite.
create or replace function cumulus_mail.sealed(value text)
returns boolean
language sql
immutable
as $$
  select value like 'cm2.%' or value like 'cm1.%'
$$;
