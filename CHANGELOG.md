# Changelog

All notable changes to DropNow. The format follows [Keep a Changelog](https://keepachangelog.com/),
and versions follow [Semantic Versioning](https://semver.org/).

## 0.2.0 - 2026-12-06

### Added

- **SDK.** `npm install dropnow` now gives you a library as well as the command:
  `createDropNow({ apiKey, dataBrokerId, environment, storage, store })` with `pull`,
  `match`, `apply`, `upload`, `status`, `verifyAudit` and `runCycle`. TypeScript types
  are included. See [Use DropNow from code](https://dropnow.ai/sdk/).
- `runCycle({ execute })` runs a whole cycle and picks up where the last run stopped,
  for scheduled jobs.
- `StateStorage` interface (`get`, `set`, `append` on string keys): you decide where
  state is kept, such as a database table or object storage. The SDK writes no files of
  its own; `memoryStorage()` is included for tests and dry runs. The command still keeps
  its state in `.dropnow`, in the same layout.
- `spec/SDK.md` and `spec/vectors/`: the behavior contract and shared test cases for
  DropNow SDKs in any language.

### Changed

- The `dropnow` command is now built on the SDK. Commands, flags, config fields and the
  `.dropnow` folder are unchanged.
- The SDK never reads environment variables. Only the command reads `DROPNOW_API_KEY`
  and `DROPNOW_PG_URL`. `PostgresStore` now requires `connectionString`.

### Fixed

- The Postgres store no longer changes how the `pg` library parses dates for the whole
  process; it applies only to DropNow's own connection.

## 0.1.1 - 2026-12-05

### Added

- `dropnow init` creates a starter config.
- Clearer errors for a missing config file, invalid JSON and a missing API key.

## 0.1.0 - 2026-12-05

First public release: `pull`, `match`, `apply`, `upload`, `status`, `hash` and
`verify-audit`, with Postgres and CSV stores.
