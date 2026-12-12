<p align="center">
  <img src=".github/assets/banner.png" alt="DropNow: California drawn in DROP hashes, beside a terminal running dropnow pull, match, apply, upload and status" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dropnow"><img src="https://img.shields.io/npm/v/dropnow?color=6ee86e&labelColor=0b120e" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-6ee86e?labelColor=0b120e" alt="Apache-2.0 license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A520-6ee86e?labelColor=0b120e" alt="Node 20 or newer">
</p>

<p align="center">
  <a href="https://dropnow.ai">Website</a> ·
  <a href="https://dropnow.ai/cli/install/">Docs</a> ·
  <a href="https://dropnow.ai/guides/hash-generator/">DROP hash generator</a> ·
  <a href="https://www.npmjs.com/package/dropnow">npm</a>
</p>

# DropNow

Process California DROP deletion lists inside your own systems. An open-source
command-line tool and SDK for registered data brokers.

```sh
npm install -g dropnow
```

California's Delete Act requires every registered data broker to pull CalPrivacy's
DROP (Delete Request and Opt-out Platform) deletion lists at least every 45 days
(30 days from January 1, 2027), match hashed identifiers against their records,
delete or suppress matches, and report a status per request.

DropNow runs a connector **inside the broker's own environment** (Postgres or CSV
today), so consumer data never leaves it. It automates
list pulls, matching, deletion and suppression, status upload, deadline alerts and an
audit log.

## Quick start

Requires Node 20 or newer.

```sh
npm install -g dropnow
dropnow init                      # writes dropnow.config.json; set dataBrokerId and store SQL
export DROPNOW_API_KEY=...        # from DROP portal > Consumer Deletion Lists > API Key
export DROPNOW_PG_URL=postgres://...

dropnow pull                      # download the next batch
dropnow match                     # read-only: hash your records, decide statuses
dropnow apply                     # dry run; add --execute to delete / opt out
dropnow upload                    # report Id,Status files to DROP
dropnow status                    # deadline check (exit 2 when urgent/overdue)
dropnow hash Email anna.smith@domain.com
```

Or run without installing: `npx dropnow <command>`. Full guide: [dropnow.ai/cli/install](https://dropnow.ai/cli/install/).

Local state (raw downloads, batches, suppression list, hash-chained audit log) lives in `.dropnow/`.

## Use it from code (SDK)

The CLI is built on an SDK you can call from your own Node.js jobs. You supply two
things: where consumer records come from, and how to delete and opt them out. DropNow
does the rest: DROP's standardization and hashing rules, matching, statuses, deadlines,
the audit log and reporting.

```sh
npm install dropnow
```

```ts
import { createDropNow, type StateStorage, type Store } from "dropnow";

const people: Store = {
  name: "my-app",
  async *records() {
    for await (const p of db.streamPeople()) {
      yield { key: p.id, identifiers: { email: p.email, phone: p.phone } };
    }
  },
  deleteConsumer: (key) => db.deletePerson(key),
  optOutConsumer: (key) => db.optOutPerson(key),
  close: async () => {},
};

// Where DropNow keeps what it must remember between runs: any key-value place you choose.
const storage: StateStorage = {
  get: (key) => db.getState(key),                 // string, or null if missing
  set: (key, value) => db.putState(key, value),   // replace, atomically
  append: (key, text) => db.appendState(key, text),
};

const dropnow = createDropNow({
  apiKey: secrets.dropApiKey,      // passed in: the SDK never reads environment variables
  dataBrokerId: "1234",
  environment: "sandbox",
  storage,                         // the SDK writes no files of its own
  store: people,
});

const result = await dropnow.runCycle({ execute: true });
```

`runCycle` resumes where the last run stopped, so it is safe to call from a scheduled job.
The individual steps are there too: `pull()`, `match()`, `apply({ execute })`, `upload()`,
`status()` and `verifyAudit()`. `PostgresStore` and `CsvStore` are the built-in stores.
`PostgresStore` uses `pg`, an optional dependency that npm installs by default and that is
loaded only when the store first queries; if you install with `--omit=optional`, the SDK and
`CsvStore` still work. `memoryStorage()` keeps state in memory, for tests and dry runs. The SDK never writes files;
the `dropnow` command is what keeps its state in `.dropnow/`.

The SDK's behavior is specified in [`spec/SDK.md`](spec/SDK.md), with shared test vectors in
[`spec/vectors/`](spec/vectors/), so SDKs in other languages behave exactly the same.

## Safety rules built in

- `apply` changes nothing without `--execute`.
- `upload` refuses to report Deleted / Opted out until `apply --execute` has finished.
- `match` refuses to re-run once changes have started, so a deleted consumer is never
  re-reported as Not found.
- `pull` saves the raw ZIP before parsing and resumes from it after a crash, and refuses
  to start a new batch while the current one has unreported work items.
- Your delete and opt-out SQL must be safe to run twice: a failed `apply` is re-run in full.

## Testing end to end

We test the CLI end to end against a real Postgres full of fake consumers and a mock
DROP server (the sandbox is not published yet). It uses the optional `apiBaseUrl` config
field, which sends DROP requests to a custom address;
leave that field out for real use.

## Development

```sh
npm install
npx tsx src/cli.ts --help   # run from source
npm test           # vitest
npm run typecheck  # src and tests
npm run build      # emits dist/
```

## Layout

| Path | What |
|---|---|
| `src/normalize/` | Identifier standardization per DROP technical docs v1.3.0 |
| `src/hash.ts` | SHA-256 → Base64, composite hashing for NDZ and NameVIN |
| `src/drop/` | API client (download / upload / amend) and ZIP/CSV file handling |
| `src/stores/` | Postgres and CSV connectors (`Store` interface) |
| `src/match.ts`, `src/decide.ts` | Matching, status rules (2/3/4/5), planning delete / opt-out actions |
| `src/workflow.ts` | The pull → match → apply → upload cycle and its ordering rules |
| `src/index.ts` | The SDK: `createDropNow`, `runCycle` and the public types |
| `src/storage.ts`, `src/state.ts` | `StateStorage` (get / set / append) and the cycle state kept in it (crash recovery) |
| `src/file-storage.ts` | The CLI's `.dropnow` folder |
| `src/cli.ts`, `src/config.ts` | The CLI: reads the config file and environment, calls the SDK |
| `src/deadlines.ts` | 45-day cycle, 30-day from 2027-01-01 (AB 883) |
| `src/audit.ts` | Append-only, hash-chained JSONL audit log |

## Security

The connector deletes rows in your database, so it is open source: read what it does
before you run it. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Copyright 2026 Miles Chandler.
