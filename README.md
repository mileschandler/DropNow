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
  <a href="https://www.npmjs.com/package/dropnow">npm</a>
</p>

# DropNow

DROP compliance for small data brokers.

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

## Status

MVP scaffold: a CLI that runs inside the broker's environment. Hashing is verified
against CalPrivacy's published test vectors. It has not yet been run against the DROP sandbox.

## Quick start

Requires Node 20 or newer.

```sh
npm install -g dropnow
cp "$(npm root -g)/dropnow/dropnow.config.example.json" dropnow.config.json   # set dataBrokerId and store SQL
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
| `src/state.ts` | Local state directory (atomic writes, crash recovery) |
| `src/cli.ts` | Thin command-line wrapper over `workflow.ts` |
| `src/deadlines.ts` | 45-day cycle, 30-day from 2027-01-01 (AB 883) |
| `src/audit.ts` | Append-only, hash-chained JSONL audit log |

## Known gaps

- Not yet run against the real DROP API. The client follows the official OpenAPI file
  (DROP Data Broker API 1.3.0), but only a mock server has exercised it.
- The Greek/Cyrillic/special-Latin character mapping was transcribed from the technical
  docs, which publish no test vectors for those scripts. Confirm a few names with the
  hashing tool in the DROP sandbox.
- DROP validates each record after accepting a file and reports problems by email and in
  the portal; there is no API for them, so check the portal after `upload`.
- No Snowflake/BigQuery connectors, webhooks, `amend` CLI flow or alert delivery yet.
- Service-provider / contractor notification is not automated.

## Security

The connector deletes rows in your database, so it is open source: read what it does
before you run it. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Copyright 2026 Miles Chandler.
