# Vendored: inf512-v1 (InfinitumCorp/infinitum-crypto)

- Upstream repo: https://github.com/InfinitumCorp/infinitum-crypto
- Branch at time of vendoring: `feat/inf512-v1`
- Commit SHA: `6d7b7751354059ee594cf3635e9cdf07780da371`
- Copied unmodified (`src/`, `vectors/`, `README.md`, `SECURITY-ENCRYPTION.md`) into
  `third_party/inf512-v1/`. Envelope bytes are frozen; the vectors in `vectors/inf512-v1.json`
  are the contract. Do not edit files here — patch upstream and re-vendor.
- The reference library is used verbatim by `src/lib/crypto/inf512.ts` (Node path). Its tests
  live in `src/lib/crypto/inf512.test.ts` and consume the vendored vectors.
