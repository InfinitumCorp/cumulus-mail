# Cumulus://Suite — progress

Branch `feat/suite-12h`. Newest first. Times Europe/Moscow.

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
