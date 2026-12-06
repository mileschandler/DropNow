/**
 * The processing cycle: pull -> match -> apply -> upload. Each step is a plain
 * function over injected dependencies, so the CLI stays thin and the whole
 * cycle can be tested without a network or a database.
 */
import type { AuditWriter } from "./audit.js";
import type { DropNowConfig } from "./config.js";
import { deadlineStatus, type DeadlineStatus } from "./deadlines.js";
import { decideOutcomes, planActions } from "./decide.js";
import type { DropClient, UploadFile } from "./drop/client.js";
import { parseDownloadZip, responseCsv, uploadFileName } from "./drop/files.js";
import { matchBatch } from "./match.js";
import { batchIdToDate, newBatchId, type StateStore } from "./state.js";
import type { Store } from "./stores/types.js";
import { LIST_TYPES, Status, type Batch, type Outcome } from "./types.js";

export interface Deps {
  cfg: Pick<DropNowConfig, "dataBrokerId" | "environment">;
  state: StateStore;
  audit: AuditWriter;
  /** Lazy, so steps that never call DROP do not need an API key. */
  client: () => DropClient;
  /** Lazy, so steps that never touch the store do not need a connection. */
  openStore: () => Store;
  now?: () => Date;
}

const now = (d: Deps): Date => d.now?.() ?? new Date();

async function requireBatch(state: StateStore): Promise<Batch> {
  const batch = await state.latestBatch();
  if (!batch) throw new Error("No batch downloaded yet. Run `dropnow pull`.");
  return batch;
}

async function requireOutcomes(state: StateStore, batchId: string): Promise<Outcome[]> {
  const outcomes = await state.loadOutcomes(batchId);
  if (!outcomes) throw new Error("No match results yet. Run `dropnow match`.");
  return outcomes;
}

// ---------------------------------------------------------------- pull

export type PullResult =
  | { kind: "no-data" }
  | { kind: "preparing"; retryAfterSeconds?: number }
  | { kind: "batch"; batchId: string; items: number; removed: number; warnings: string[]; recovered: boolean };

/** Download the next batch, or finish parsing one an interrupted pull left behind. */
export async function pull(d: Deps): Promise<PullResult> {
  let download = await d.state.unparsedDownload();
  const recovered = download !== null;

  if (!download) {
    const previous = await d.state.latestBatch();
    if (previous) {
      const uploaded = new Set(await d.state.loadUploaded(previous.batchId));
      const unreported = previous.items.filter((i) => !uploaded.has(i.id)).length;
      if (unreported > 0) {
        throw new Error(
          `Batch ${previous.batchId} still has ${unreported} unreported work items. ` +
            "DROP will not issue a new batch until they are reported.",
        );
      }
    }
    const res = await d.client().download();
    await d.audit.write("download", { environment: d.cfg.environment, result: res.kind });
    if (res.kind !== "zip") return res;

    download = { batchId: newBatchId(now(d)), bytes: res.bytes };
    await d.state.saveDownload(download.batchId, download.bytes);
  }

  const parsed = parseDownloadZip(download.bytes);
  const batch: Batch = {
    batchId: download.batchId,
    downloadedAt: batchIdToDate(download.batchId).toISOString(),
    items: parsed.items,
    removed: parsed.removed,
  };
  // Suppression first: if we crash before saveBatch, the next pull re-parses and
  // appends duplicates, which is harmless. The reverse order could lose entries.
  await d.state.appendSuppression(batch.items, batch.downloadedAt);
  await d.state.saveBatch(batch);
  await d.audit.write("batch.saved", {
    batchId: batch.batchId,
    items: batch.items.length,
    removed: batch.removed.length,
    warnings: parsed.warnings,
    recovered,
  });
  return {
    kind: "batch",
    batchId: batch.batchId,
    items: batch.items.length,
    removed: batch.removed.length,
    warnings: parsed.warnings,
    recovered,
  };
}

// ---------------------------------------------------------------- match

export interface StatusCounts {
  exempted: number;
  deleted: number;
  optedOut: number;
  notFound: number;
}

export function countStatuses(outcomes: Outcome[]): StatusCounts {
  const counts: StatusCounts = { exempted: 0, deleted: 0, optedOut: 0, notFound: 0 };
  for (const o of outcomes) {
    if (o.status === Status.Exempted) counts.exempted++;
    else if (o.status === Status.Deleted) counts.deleted++;
    else if (o.status === Status.OptedOut) counts.optedOut++;
    else counts.notFound++;
  }
  return counts;
}

export interface MatchSummary {
  batchId: string;
  recordsScanned: number;
  unmappedNameRecords: number;
  counts: StatusCounts;
}

/** Read-only: hash the store's records, match them to the batch, decide statuses. */
export async function match(d: Deps): Promise<MatchSummary> {
  const batch = await requireBatch(d.state);
  if ((await d.state.applyMarker(batch.batchId)) !== null) {
    // Consumers already deleted would now come back as "Not found" and be reported wrongly.
    throw new Error(
      `Changes for batch ${batch.batchId} have already been applied, so it cannot be re-matched. ` +
        "Continue with `dropnow apply --execute` and `dropnow upload`.",
    );
  }
  const store = d.openStore();
  try {
    const { matches, recordsScanned, unmappedNameRecords } = await matchBatch(batch.items, store.records());
    const outcomes = await decideOutcomes(batch.items, matches, store);
    await d.state.saveOutcomes(batch.batchId, outcomes);
    const summary = { batchId: batch.batchId, recordsScanned, unmappedNameRecords, counts: countStatuses(outcomes) };
    await d.audit.write("match", { store: store.name, ...summary });
    return summary;
  } finally {
    await store.close();
  }
}

// ---------------------------------------------------------------- apply

export interface ApplySummary {
  batchId: string;
  deletes: number;
  optOuts: number;
  executed: boolean;
}

/** Delete / opt out matched consumers. Without `execute` it only reports what it would do. */
export async function apply(d: Deps, opts: { execute: boolean }): Promise<ApplySummary> {
  const batch = await requireBatch(d.state);
  const actions = planActions(await requireOutcomes(d.state, batch.batchId));
  const summary: ApplySummary = {
    batchId: batch.batchId,
    deletes: actions.filter((a) => a.action === "delete").length,
    optOuts: actions.filter((a) => a.action === "opt_out").length,
    executed: false,
  };
  if (!opts.execute) return summary;

  if ((await d.state.applyMarker(batch.batchId))?.finishedAt) {
    throw new Error(`Batch ${batch.batchId} has already been applied. Run \`dropnow upload\`.`);
  }
  // Marked before the first change: from here on the saved outcomes are the record
  // of what to report, and `match` must not overwrite them. If a run fails part
  // way, running apply again repeats every action, so store actions must be idempotent.
  await d.state.markApplyStarted(batch.batchId, now(d));
  const store = d.openStore();
  try {
    for (const a of actions) {
      if (a.action === "delete") await store.deleteConsumer(a.consumerKey);
      else await store.optOutConsumer(a.consumerKey);
      await d.audit.write(`action.${a.action}`, {
        batchId: batch.batchId,
        workItemId: a.workItemId,
        consumerKey: a.consumerKey,
      });
    }
  } finally {
    await store.close();
  }
  await d.state.markApplyFinished(batch.batchId, now(d));
  await d.audit.write("apply.done", { batchId: batch.batchId, deletes: summary.deletes, optOuts: summary.optOuts });
  return { ...summary, executed: true };
}

// ---------------------------------------------------------------- upload

export interface UploadSummary {
  batchId: string;
  /** Work items in files DROP has accepted so far, including earlier runs. */
  reported: number;
  total: number;
  rejected: { fileName: string; message: string }[];
}

/** Report statuses to DROP, one Id,Status file per list. Safe to re-run: only unreported items are sent. */
export async function upload(d: Deps): Promise<UploadSummary> {
  const batch = await requireBatch(d.state);
  const outcomes = await requireOutcomes(d.state, batch.batchId);
  const applied = (await d.state.applyMarker(batch.batchId))?.finishedAt !== undefined;
  if (!applied && planActions(outcomes).length > 0) {
    throw new Error("Run `dropnow apply --execute` first, so nothing is reported as deleted before it is.");
  }

  const uploaded = new Set(await d.state.loadUploaded(batch.batchId));
  const pending = outcomes.filter((o) => !uploaded.has(o.id));
  const summary: UploadSummary = { batchId: batch.batchId, reported: uploaded.size, total: outcomes.length, rejected: [] };
  if (pending.length === 0) return summary;

  // DROP rejects duplicate file names, so each run gets its own suffix.
  const date = now(d);
  const suffix = date.getTime().toString(36).slice(-10);
  const idsByFile = new Map<string, string[]>();
  const files: UploadFile[] = [];
  for (const list of LIST_TYPES) {
    const rows = pending.filter((o) => o.list === list);
    if (rows.length === 0) continue;
    const name = uploadFileName({ date, dataBrokerId: d.cfg.dataBrokerId, list, suffix });
    files.push({ name, content: responseCsv(rows) });
    idsByFile.set(name, rows.map((r) => r.id));
  }

  // At most one file per list, so this always fits in a single request.
  const res = await d.client().upload(files);
  for (const accepted of res.accepted) {
    for (const id of idsByFile.get(accepted.fileName) ?? []) uploaded.add(id);
  }
  await d.state.saveUploaded(batch.batchId, [...uploaded]);
  await d.audit.write("upload", {
    batchId: batch.batchId,
    accepted: res.accepted.map((a) => a.fileName),
    rejected: res.rejected,
  });
  return { ...summary, reported: uploaded.size, rejected: res.rejected };
}

// ---------------------------------------------------------------- status

export interface StatusSummary {
  batch: { batchId: string; items: number; reported: number } | null;
  deadline: DeadlineStatus;
}

export async function status(d: Deps): Promise<StatusSummary> {
  const batch = await d.state.latestBatch();
  if (!batch) return { batch: null, deadline: deadlineStatus(null, false, now(d)) };
  const uploaded = new Set(await d.state.loadUploaded(batch.batchId));
  const reported = batch.items.filter((i) => uploaded.has(i.id)).length;
  return {
    batch: { batchId: batch.batchId, items: batch.items.length, reported },
    deadline: deadlineStatus(new Date(batch.downloadedAt), reported === batch.items.length, now(d)),
  };
}
