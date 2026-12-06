# AGENTS.md

Guidance for AI coding agents (and people) working in this repository.

DropNow processes California DROP deletion lists inside a data broker's own environment.
This repository is the open-source SDK and the `dropnow` command built on it
(Apache-2.0, npm package `dropnow`).

## Read first

- **`spec/SDK.md`** is the behavior contract for every DropNow SDK, in any language.
  The TypeScript code here is the reference implementation of it.
- **`spec/vectors/*.json`** are the conformance vectors: hashing, standardization,
  status decisions, deadlines and file formats. They are the test cases every language
  must pass.

## Commands

Node.js 20 or newer.

```sh
npm install
npm test             # vitest, including test/conformance.test.ts (the vectors)
npm run typecheck    # src and tests
npm run build        # emits dist/ with type declarations
npx tsx src/cli.ts --help
```

Run `npm run typecheck` and `npm test` before calling any change done.

## How the code is layered

```
src/index.ts      SDK entry: createDropNow, runCycle, public types and exports
src/workflow.ts   pull -> match -> apply -> upload, over injected dependencies
src/match.ts, src/decide.ts   matching, status rules, planning actions
src/normalize/, src/hash.ts   DROP standardization and hashing
src/drop/         DROP API client and ZIP/CSV formats
src/storage.ts    StateStorage (get/set/append) and memoryStorage
src/state.ts      cycle state kept in a StateStorage (keys in spec section 12)
src/audit.ts      hash-chained audit log
src/stores/       Store interface, PostgresStore, CsvStore
src/cli.ts, src/config.ts, src/file-storage.ts
                  the CLI: config file + environment -> SDK options; .dropnow folder
```

The CLI is a thin layer over the SDK. New behavior goes into the SDK; the CLI only
parses arguments, reads configuration and prints.

## Rules

1. **The SDK never reads environment variables or config files.** Only `src/cli.ts` and
   `src/config.ts` may touch `process.env`; `test/sdk.test.ts` fails otherwise. New
   settings are options passed to `createDropNow` or to a store's constructor.
2. **The SDK never writes files.** State goes only through the caller's `StateStorage`.
   Only `src/file-storage.ts` (the CLI's folder) and `src/stores/csv.ts` (a CSV the
   caller names) may import `node:fs`; `test/sdk.test.ts` fails otherwise.
3. **The spec, the vectors and the code change together.** If you change behavior covered
   by `spec/SDK.md` (hashing, statuses, ordering rules, file formats, deadlines, audit or
   state formats), update the spec and the vectors in the same change. Never edit an
   `"official"` vector: those come from CalPrivacy's documentation.
4. **Nothing leaves the broker's environment except calls to DROP.** No telemetry, no
   other network calls, no logging of identifiers. The audit log holds only work item ids,
   consumer keys and counts.
5. **Keep the safety rules** in `spec/SDK.md` section 5: dry run by default, apply
   before upload, no re-match after apply has started, save the download before parsing,
   no new batch while the current one is unreported.
6. **Store actions must be idempotent.** A failed `apply` re-runs every action.
7. **Do not commit private notes.** `docs/DECISIONS.md`, `docs/SPEC.md` and `outreach/`
   are gitignored and stay local. Do not quote them in code, comments or docs.

## Adding a language

Follow `spec/SDK.md` section 14. In short:

1. Write a runner for `spec/vectors/` first and make it pass.
2. Implement the interfaces (`Store`, `StateStorage`) and operations in section 5,
   with the same names in the language's own style.
3. Port the cycle scenarios from `test/workflow.test.ts` and `test/sdk.test.ts`.
4. Run the end-to-end sandbox checks through the new SDK.
5. Use the same state keys (section 12), so tools in different languages can share one
   storage.

## Testing end to end

A separate, unpublished sandbox runs the CLI against a real Postgres full of fake
consumers and a mock DROP server, using the `apiBaseUrl` config field. Ask the
maintainer before relying on it.
