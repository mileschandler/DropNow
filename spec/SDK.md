# DropNow SDK specification

This is the behavior every DropNow SDK must have, in any language. The TypeScript
package in `src/` is the reference implementation. When this document and the code
disagree, that is a bug: fix one of them, update the vectors, and say which in the change.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

Contents: [Principles](#1-principles) · [Data types](#2-data-types) ·
[Creating an instance](#3-creating-an-instance) · [Interfaces you implement](#4-interfaces-the-caller-implements) ·
[Operations](#5-operations) · [Standardization and hashing](#6-standardization-and-hashing) ·
[Matching and decisions](#7-matching-and-decisions) · [DROP API client](#8-drop-api-client) ·
[File formats](#9-file-formats) · [Deadlines](#10-deadlines) · [Audit log](#11-audit-log) ·
[State keys](#12-state-keys) · [Conformance](#13-conformance) ·
[Porting to another language](#14-porting-to-another-language)

## 1. Principles

1. **Everything is passed in.** An SDK MUST NOT read environment variables, config files
   or any other ambient setting. The API key, connection strings and options are
   arguments. Only a command-line tool built on the SDK may read the environment.
2. **The caller decides where state lives.** An SDK MUST NOT write files, temporary
   files or anything else on its own. It keeps state only through the `StateStorage`
   it is given (section 4.2): a database table, a key-value store, object storage, or a
   folder if the caller wants one.
3. **Nothing leaves the caller's environment except to DROP.** The only network calls an
   SDK makes are to the DROP API (section 8). Consumer records, hashes and the API key
   MUST NOT be sent anywhere else, and an SDK MUST NOT include telemetry.
4. **The audit log never holds identifiers.** Only work item ids, consumer keys, counts
   and file names.
5. **One set of rules.** Standardization, hashing, status decisions, file names and
   deadlines MUST produce exactly the outputs in `spec/vectors/`. One different character
   in a hash means a missed deletion.
6. **Safe to repeat.** Every operation can be run again after a crash or failure and
   ends in the same place (section 5).

## 2. Data types

Field names are given in camelCase; use the target language's convention (section 14).

| Type | Fields |
|---|---|
| `ListType` | One of `NDZ`, `Email`, `Phone`, `MAID`, `NameVIN`, `CTVID`. This order is the canonical list order. |
| `WorkItem` | `id`: 12 ASCII letters or digits. `hash`: Base64 SHA-256, 44 characters ending in `=`. `list`: `ListType`. |
| `Batch` | `batchId` (section 12), `downloadedAt` (ISO 8601 UTC), `items: WorkItem[]`, `removed: WorkItem[]` (DROP's removed identifiers; stored, not acted on). |
| `RawIdentifiers` | Optional, nullable: `firstName`, `lastName`, `dob`, `zip`, `email`, `phone`, `maid`, `vin`, `ctvid`. All strings; `dob` MAY also be a native date. |
| `ConsumerRecord` | `key`: the broker's stable consumer key, a string. `identifiers: RawIdentifiers`. |
| `Status` | `2` Exempted, `3` Deleted, `4` Opted out, `5` Not found. |
| `Outcome` | `id`, `list`, `status`, `consumerKeys: string[]` (the keys that matched). |
| `Action` | `action`: `delete` or `opt_out`, `consumerKey`, `workItemId` (the first item that caused it). |
| `ApplyMarker` | `startedAt`, optional `finishedAt` (ISO 8601 UTC). |

## 3. Creating an instance

`createDropNow(options)` returns an object with the operations in section 5.

| Option | Required | Meaning |
|---|---|---|
| `apiKey` | for `pull` and `upload` | The DROP API key, as a string, or a function returning one. A function MUST be called only when an operation first needs DROP, and never for `match`, `apply`, `status` or `verifyAudit`. Missing when needed: error "apiKey is required…". |
| `dataBrokerId` | yes | Exactly 4 digits, as a string. Otherwise error at creation. |
| `environment` | yes | `sandbox` or `production`. Otherwise error at creation. |
| `apiBaseUrl` | no | Send DROP requests here instead of the official address. For testing against a mock only. |
| `storage` | yes | A `StateStorage` (section 4.2): where the SDK keeps what it must remember between runs. |
| `store` | for `match` and `apply` | A `Store` (section 4.1), or a function that creates one. Missing when needed: error "store is required…". |
| `fetch` / HTTP client | no | Replaces the HTTP client, for proxies and tests. |
| `now` | no | A clock, for tests. Default: the system clock. |

**Store ownership.** If `store` is an instance, the SDK MUST NOT close it: the caller
owns it. If it is a function, the SDK calls it at the start of `match` and of `apply`
(executing), and MUST close the store it created when that operation ends, also on error.

## 4. Interfaces the caller implements

### 4.1 Store

Where consumer records come from and how to act on them.

| Member | Contract |
|---|---|
| `name` | Short label, recorded in the audit log. |
| `records()` | Stream every consumer record that carries DROP identifiers. MAY yield the same key more than once (one row per email, for example). SHOULD stream rather than load everything. |
| `deleteConsumer(key)` | Delete all non-exempt personal information for that consumer. MUST be idempotent: `apply` re-runs every action after a failure. |
| `optOutConsumer(key)` | Opt the consumer out of sale and sharing. MUST be idempotent. |
| `isExempt(key)` | Optional. True if the consumer's information is exempt from deletion. Absent means never exempt. |
| `close()` | Release connections. |

### 4.2 StateStorage

Where the SDK keeps what it must remember between runs. Three methods on string keys
and UTF-8 string values; section 12 lists every key and what it holds.

| Member | Contract |
|---|---|
| `get(key)` | The value stored under `key`, or null if there is none. |
| `set(key, value)` | Replace the value. MUST be durable when it returns, and atomic: a reader sees the old value or the new one, never part of either. |
| `append(key, text)` | Add `text` to the end of the value, creating it if missing. MUST be durable when it returns. Used only for the audit log and the suppression list, which only grow. |

An SDK SHOULD ship an in-memory `memoryStorage()` for tests and dry runs, and MUST NOT
ship one that writes files. Durable storage is the caller's choice and the caller's code.

Built on this, the SDK keeps the cycle state with these rules:

- `latestBatch`: the batch under `batches/<latest>/batch`, or null.
- `saveDownload(batchId, bytes)`: `set` the download (Base64), **then** `set` `latest`.
- `unparsedDownload`: if `latest` has a download but no batch, return it; else null.
- `appendSuppression(items, at)`: one `append` of `{"list","hash","at"}` lines. An
  empty list is a no-op. Duplicates are allowed.
- `markApplyStarted(batchId, at)`: if a marker exists, MUST leave it unchanged.
- `markApplyFinished(batchId, at)`: keep the existing `startedAt` (or `at` if none).
- `loadUploaded` returns `[]` when there is no value.
- A missing value reads as "none"; a value that does not parse is an error, never "none".
- `latest` that is not a valid `batchId` is an error.

## 5. Operations

Every operation is asynchronous. Errors are the target language's normal exceptions;
the conditions and the substance of each message MUST match.

### 5.1 `pull()` → `PullResult`

1. If `state.unparsedDownload()` returns a download, use it and set `recovered = true`.
   Do not call DROP.
2. Otherwise:
   1. If there is a latest batch and any of its items are not in `loadUploaded`, error:
      "Batch `<id>` still has `<n>` unreported work items. DROP will not issue a new batch
      until they are reported."
   2. Call DROP download (section 8). Audit `download` with `{environment, result}`.
   3. If the result is not a ZIP, return `{kind: "no-data"}` or
      `{kind: "preparing", retryAfterSeconds?}`.
   4. `batchId = newBatchId(now)`. `state.saveDownload(batchId, bytes)`.
3. Parse the ZIP (section 9.1). `downloadedAt` is the time encoded in the `batchId`.
4. `state.appendSuppression(items, downloadedAt)` **before** `state.saveBatch(batch)`. A
   crash between them re-runs step 3 and appends duplicates, which is harmless; the other
   order could lose suppression entries.
5. Audit `batch.saved` with `{batchId, items, removed, warnings, recovered}` (counts for
   items and removed).
6. Return `{kind: "batch", batchId, items, removed, warnings, recovered}` (counts).

### 5.2 `match()` → `MatchSummary`

1. Latest batch, or error "No batch downloaded yet. Run `dropnow pull`."
2. If an apply marker exists for it, error: "Changes for batch `<id>` have already been
   applied, so it cannot be re-matched." Re-matching would report deleted consumers as
   Not found.
3. Open the store. Match (section 7.1), decide (section 7.2), `saveOutcomes`.
4. Audit `match` with `{store, batchId, recordsScanned, unmappedNameRecords, counts}`.
5. Close the store if the SDK opened it. Return
   `{batchId, recordsScanned, unmappedNameRecords, counts: {exempted, deleted, optedOut, notFound}}`.

### 5.3 `apply({execute = false})` → `ApplySummary`

1. Latest batch and its outcomes, or error "No match results yet. Run `dropnow match`."
2. Plan actions (section 7.3). `deletes` and `optOuts` are the action counts.
3. Not executing: return `{batchId, deletes, optOuts, executed: false}`. Nothing changes.
4. If the marker has `finishedAt`, error: "Batch `<id>` has already been applied."
5. `markApplyStarted(now)` **before** the first change. From here the saved outcomes are
   the record of what to report.
6. Open the store. For each action in plan order: call `deleteConsumer` or
   `optOutConsumer`, then audit `action.delete` / `action.opt_out` with
   `{batchId, workItemId, consumerKey}`. On failure, stop; a later `apply` repeats every
   action.
7. Close the store if the SDK opened it. `markApplyFinished(now)`. Audit `apply.done`
   with `{batchId, deletes, optOuts}`. Return with `executed: true`.

### 5.4 `upload()` → `UploadSummary`

1. Latest batch and its outcomes (errors as in 5.3).
2. If apply has not finished and the plan has any action, error: "Run
   `dropnow apply --execute` first, so nothing is reported as deleted before it is."
3. `pending` = outcomes whose id is not in `loadUploaded`. If none, return
   `{batchId, reported, total, rejected: []}` without calling DROP.
4. `suffix` = base-36 of `now` in Unix milliseconds, last 10 characters. DROP rejects
   duplicate file names, so each run gets its own.
5. One file per list present in `pending`, in canonical list order: name per section 9.2,
   content per section 9.3. Upload all files in one request (section 8).
6. Add the ids of every accepted file to the uploaded set; `saveUploaded`. Audit `upload`
   with `{batchId, accepted: [file names], rejected}`.
7. Return `{batchId, reported: uploaded count, total: outcome count, rejected: [{fileName, message}]}`.
   Rejected files stay pending, so `upload` can be repeated.

### 5.5 `status()` → `StatusSummary`

No batch: `{batch: null, deadline: deadlineStatus(null, false, now)}`. Otherwise
`reported` = items whose id is in `loadUploaded`, and
`{batch: {batchId, items, reported}, deadline: deadlineStatus(downloadedAt, reported == items, now)}`
(section 10).

### 5.6 `verifyAudit()` → `{ok, entries, badLine?}`

Reads the `audit` key (section 11).

### 5.7 `runCycle({execute = false})` → `CycleResult`

One call a scheduler can make every time. It resumes where the last run stopped.

1. If there is a latest batch whose uploaded count is less than its item count, continue
   with it and set `pull = null`. Otherwise call `pull()`; if it did not return a batch,
   return `{pull}`.
2. If the batch has no apply marker, call `match()`.
3. Call `apply({execute: false})` and keep the result as `apply`.
4. Not executing: return now.
5. If apply has not finished and the plan has actions, call `apply({execute: true})`.
6. Call `upload()`. Return `{pull, match?, apply, upload}`.

## 6. Standardization and hashing

Source: CalPrivacy DROP technical documentation, version 1.3.0. Each rule returns the
standardized string, or null when there is no usable value. Vectors:
`spec/vectors/normalize.json`.

| Field | Rule |
|---|---|
| name | Unicode NFKC; remove control and format characters (Cc, Cf); lowercase; apply DROP's character mapping for Greek, Cyrillic and special Latin letters (the table in `src/normalize/transliteration.ts`, copied exactly); fold remaining accented Latin letters to ASCII (NFD, drop combining marks; other scripts untouched); keep only letters and decimal digits (`\p{L}`, `\p{Nd}`). Empty → null. Compound names are joined: `Juan Pablo` → `juanpablo`. |
| dob | `YYYYMMDD`. Accept `YYYY-MM-DD`, `YYYY/MM/DD`, `YYYY.MM.DD`, `YYYYMMDD`, each with an optional time part after `T` or a space; and US `M/D/YYYY` (also with `-` or `.`). A native date is read by its UTC calendar parts. Year 1000–9999 and a real calendar date, else null. |
| zip | Trim. If it is 5 digits, a hyphen or plus (including Unicode dash and plus variants) and 4 digits, keep the 5. Keep letters and digits, lowercase. Empty → null. Strip leading zeros (all zeros → `0`). First 5 characters. |
| email | Remove all whitespace, lowercase. Dots and plus signs are kept. Empty → null. |
| phone | Remove a trailing extension (`x`, `ext`, `ext.`, `extension` or `#`, then digits). Keep digits. Last 10. Empty → null. |
| vin | Trim. Only letters, digits, spaces and hyphens allowed, else null. Remove spaces and hyphens, lowercase. Length 5–17, else null. |
| maid | Keep hex digits, lowercase. Exactly 32, else null. |
| ctvid | Keep letters and digits, lowercase. Length 8–32, else null. |

**Hashing.** `sha256b64(s)` = SHA-256 over the UTF-8 bytes of `s`, standard Base64 with
padding (44 characters).

| List | Hash |
|---|---|
| Email, Phone, MAID, CTVID | `sha256b64(standardized value)` |
| NDZ | `sha256b64(sha256b64(first) + sha256b64(last) + sha256b64(dob) + sha256b64(zip))` |
| NameVIN | `sha256b64(sha256b64(first) + sha256b64(last) + sha256b64(vin))` |

If any part is null, the hash is null and the record is not matched on that list.
Vectors: `spec/vectors/hashing.json`.

**Unmapped characters.** `hasUnmappedChars(name)` is true if, after NFKC and lowercasing,
the name has a Greek or Cyrillic letter that is not in the character mapping. It only
feeds the `unmappedNameRecords` warning; matching is unchanged.

## 7. Matching and decisions

### 7.1 Matching

1. Index the batch by `(list, hash)` → work item ids. One identifier can arrive under
   several ids.
2. Only the lists present in the batch are hashed.
3. For every record from the store: count it in `recordsScanned`; if the batch has NDZ or
   NameVIN and the first or last name has unmapped characters, count it in
   `unmappedNameRecords`; for each list, hash the record and add its key to every matching
   work item's set of consumer keys.

Memory MUST be proportional to the batch, not to the number of records.

### 7.2 Status decisions

For each work item, in batch order:

| Distinct consumer keys matched | Status |
|---|---|
| 0 | 5 Not found |
| more than 1 | 4 Opted out (an identifier shared by several people cannot be attributed to one) |
| exactly 1, and `isExempt(key)` is true | 2 Exempted |
| exactly 1 | 3 Deleted |

### 7.3 Planning actions

One action per consumer. Deleted outcomes produce `delete`; Opted out outcomes produce
`opt_out`; a consumer with a delete never also gets an opt-out. `workItemId` is the first
work item, in outcome order, that caused the action. Order: all deletes in first-seen
order, then all opt-outs in first-seen order. Vectors: `spec/vectors/decisions.json`.

## 8. DROP API client

Follows the official OpenAPI file (DROP Data Broker API 1.3.0).

- **Base URLs:** production `https://api.drop.privacy.ca.gov`, sandbox
  `https://api.drop.privacy.ca.gov/sandbox`. `apiBaseUrl` overrides; trailing slashes removed.
- **Auth:** header `X-API-KEY: <apiKey>` on every request.
- **Timeout:** 5 minutes per request (downloads can be large).
- **Rate limits:** on HTTP 429, wait `Retry-After` seconds (a positive integer; otherwise
  30), capped at 300, and retry, up to 5 retries. Then return the 429 as an error.
- **Download:** `GET /data/download` with `Accept: application/zip, application/json`.
  - 202 → preparing, with `retryAfterSeconds` from `Retry-After` if valid.
  - 200 → if the body starts with the bytes `PK`, a ZIP; otherwise "no new data". Decide
    by the bytes, not the content type.
  - Anything else → error with the status and the body's `message` (or the first 300
    characters of the body). This includes 409, previous batch not reported.
- **Upload:** `POST /data/upload` (and `/data/amend` for corrections), multipart form,
  one part named `files` per file, content type `text/csv`. At most 10 files and 100 MB
  per request. 202 (some accepted) and 400 (none accepted) both return
  `{accepted: [{fileName}], rejected: [{fileName, message}]}`; treat both as results.
  Anything else is an error.

## 9. File formats

Vectors: `spec/vectors/files.json`.

### 9.1 Download ZIP

- Ignore directory entries. A non-CSV file is skipped with a warning.
- CSV with a header row; UTF-8 BOM allowed; values trimmed; blank lines skipped.
- Deletion lists are named `<YYYYMMDD>_<brokerId>_<List>.csv` and have columns
  `Id,Hash`; the list type comes from the name. An unknown list type: warning, file skipped.
- The removed-identifiers file (`…_Removed.csv`, or any file with a `List` column) has
  `Id,Hash,List`; rows go to `removed`.
- A row with an invalid id, hash or list is skipped and counted:
  "`<file>`: `<n>` malformed rows skipped". Warnings matter: skipped items still block the
  next batch.

### 9.2 Upload file names

`<YYYYMMDD>_<DataBrokerId>_<List>[_<suffix>].csv`, date in UTC, broker id 4 digits,
suffix 1–10 letters or digits.

### 9.3 Response CSV

Header exactly `Id,Status`, then one `id,status` row per outcome, LF line endings, a
final newline.

## 10. Deadlines

- `cycleDays(t)` = 30 if `t` ≥ `2027-01-01T00:00:00-08:00` (AB 883), else 45.
- `deadlineStatus(lastDownloadAt, fullyReported, now)`:
  - No download yet: `{nextDownloadDue: now, responsesDue: null, daysLeft: 0, level: overdue}`.
  - Otherwise window = `min(cycleDays(lastDownloadAt), cycleDays(now))` days;
    `due = lastDownloadAt + window`; `daysLeft = floor((due − now) / 24h)`;
    `responsesDue` = `due` unless fully reported, then null.
  - `level`: below 0 `overdue`, up to 3 `urgent`, up to 10 `warn`, else `ok`.

Vectors: `spec/vectors/deadlines.json`.

## 11. Audit log

Append-only JSON Lines under the `audit` key, written with `append`. Each line is one JSON object:
`{"at": <ISO 8601 UTC>, "event": <name>, ...data, "prev": <hex SHA-256 of the previous line's exact text, or "" for the first>}`.
Keys in that order, no whitespace (compact JSON).

Events: `download`, `batch.saved`, `match`, `action.delete`, `action.opt_out`,
`apply.done`, `upload`, with the data listed in section 5.

`verifyAudit` reads every line in order. A line that is not JSON, or whose `prev` is not
the hash of the line before, makes the log broken at that 1-based line. A missing log is
intact with 0 entries. Dropping lines from the end is not detectable from the log alone.

## 12. State keys

Every SDK MUST use these keys and value formats, so that tools in different languages can
share one storage.

| Key | Value |
|---|---|
| `latest` | The newest `batchId`. |
| `batches/<batchId>/download` | The raw ZIP as DROP returned it, Base64 (standard alphabet, padded). |
| `batches/<batchId>/batch` | The Batch (section 2), JSON. |
| `batches/<batchId>/outcomes` | `Outcome[]`, JSON. |
| `batches/<batchId>/apply` | `ApplyMarker`, JSON. |
| `batches/<batchId>/uploaded` | Accepted work item ids, JSON array. |
| `suppression` | JSON Lines, `{"list","hash","at"}` per line. |
| `audit` | JSON Lines, section 11. |

- `batchId` = the download time as ISO 8601 UTC with `:` and `.` replaced by `-`, for
  example `2026-12-03T17-00-00-000Z`. It sorts by time and is safe in keys, paths and
  folder names.
- Keys contain only letters, digits, `-` and `/`, so they map directly onto table rows,
  object storage paths or file paths.

*Non-normative:* the `dropnow` command stores these in a `.dropnow` folder:
`batches/<batchId>/download.zip` (raw bytes), `batches/<batchId>/<name>.json`,
`suppression.jsonl` and `audit.jsonl`, with `latest` read as the newest batch folder.
That mapping is the command's, not the SDK's.

## 13. Conformance

An SDK conforms when it:

1. Passes every case in `spec/vectors/` (`hashing.json`, `normalize.json`,
   `decisions.json`, `deadlines.json`, `files.json`). The TypeScript runner is
   `test/conformance.test.ts`; other languages need an equivalent runner.
2. Passes the cycle scenarios in `test/workflow.test.ts` and `test/sdk.test.ts`, ported:
   ordering rules, rejected uploads retried, recovery of an unparsed download, `runCycle`
   resuming, store ownership, lazy API key.
3. Passes all checks of the end-to-end sandbox run (a real Postgres and a mock DROP
   server), driven through that language's tool.
4. Reads no environment variables and writes no files.

Cases marked `"source": "official"` come from CalPrivacy's documentation. Cases marked
`"reference"` record the reference implementation's behavior.

## 14. Porting to another language

- **Use the vectors first.** Write the vector runner before anything else; it pins the
  hashing rules, the part most likely to differ.
- **Watch these differences between languages:** Unicode normalization tables, what
  lowercasing does to non-ASCII letters, regex classes such as `\p{L}`, Base64 padding,
  date parsing that applies the local time zone, and integer division for `daysLeft`.
- **Naming:** follow the language (`run_cycle`, `deleteConsumer` → `delete_consumer` in
  Python). Behavior, state keys, JSON field names in state and audit values, and file formats MUST stay
  as specified.
- **Async and streaming:** use the language's normal async model. `records()` SHOULD be a
  stream (async iterator, generator, channel).
- **Changing behavior:** update this document, the vectors and the TypeScript reference in
  the same change, then every other SDK.
