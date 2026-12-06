import { appendFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AuditLog, verifyAuditLog, type AuditCheck, type AuditWriter } from "./audit.js";
import type { Batch, Outcome, WorkItem } from "./types.js";

/** Batch ids are the download time, in a form that is a valid folder name and sorts by time. */
const BATCH_ID_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

export function newBatchId(at: Date): string {
  return at.toISOString().replace(/[:.]/g, "-");
}

export function batchIdToDate(batchId: string): Date {
  const m = batchId.match(BATCH_ID_RE);
  if (!m) throw new Error(`Not a batch id: ${batchId}`);
  return new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
}

export interface ApplyMarker {
  startedAt: string;
  finishedAt?: string;
}

/**
 * Where DropNow keeps a cycle's state: downloaded batches, match results, what
 * has been applied and reported, the suppression list and the audit log.
 * `fileState` (a local folder) is the built-in implementation; anything that
 * keeps these durably can implement it (a database table, object storage...).
 *
 * Writes must be durable before the promise resolves: the cycle relies on, for
 * example, a saved download surviving a crash so DROP's batch is never lost.
 */
export interface StateStore {
  /** Optional one-time setup (create folders, tables...). Called before first use. */
  init?(): Promise<void>;
  latestBatch(): Promise<Batch | null>;
  /** Persist the raw ZIP before it is parsed. */
  saveDownload(batchId: string, bytes: Uint8Array): Promise<void>;
  /** The latest download if it was saved but never parsed into a batch. */
  unparsedDownload(): Promise<{ batchId: string; bytes: Uint8Array } | null>;
  saveBatch(batch: Batch): Promise<void>;
  /** Append to the list of every request ever received. Never shrinks. */
  appendSuppression(items: WorkItem[], at: string): Promise<void>;
  saveOutcomes(batchId: string, outcomes: Outcome[]): Promise<void>;
  loadOutcomes(batchId: string): Promise<Outcome[] | null>;
  applyMarker(batchId: string): Promise<ApplyMarker | null>;
  /** Must keep the original start time if one is already recorded. */
  markApplyStarted(batchId: string, at: Date): Promise<void>;
  markApplyFinished(batchId: string, at: Date): Promise<void>;
  saveUploaded(batchId: string, ids: string[]): Promise<void>;
  loadUploaded(batchId: string): Promise<string[]>;
  /** Tamper-evident log of every step. Never given raw identifiers. */
  readonly audit: AuditWriter;
  verifyAudit(): Promise<AuditCheck>;
}

/** State in a local folder (the CLI's default, `.dropnow`). */
export function fileState(dir: string): StateDir {
  return new StateDir(dir);
}

/**
 * Local state directory layout:
 *   batches/<batchId>/download.zip    the ZIP exactly as DROP returned it
 *   batches/<batchId>/batch.json      parsed work items
 *   batches/<batchId>/outcomes.json   decided statuses
 *   batches/<batchId>/apply.json      when store changes started / finished
 *   batches/<batchId>/uploaded.json   work item ids in files DROP accepted
 *   suppression.jsonl                 (list, hash) of every request ever received
 *   audit.jsonl                       hash-chained audit log
 */
export class StateDir implements StateStore {
  readonly audit: AuditLog;

  constructor(readonly root: string) {
    this.audit = new AuditLog(this.auditPath);
  }

  get auditPath(): string {
    return join(this.root, "audit.jsonl");
  }

  verifyAudit(): Promise<AuditCheck> {
    return verifyAuditLog(this.auditPath);
  }

  private get batchesDir(): string {
    return join(this.root, "batches");
  }

  private file(batchId: string, name: string): string {
    return join(this.batchesDir, batchId, name);
  }

  async init(): Promise<void> {
    await mkdir(this.batchesDir, { recursive: true });
  }

  private async latestBatchId(): Promise<string | null> {
    let names: string[];
    try {
      names = await readdir(this.batchesDir);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    return names.filter((n) => BATCH_ID_RE.test(n)).sort().pop() ?? null;
  }

  async latestBatch(): Promise<Batch | null> {
    const id = await this.latestBatchId();
    return id ? readJsonIfExists<Batch>(this.file(id, "batch.json")) : null;
  }

  /** Save the raw ZIP before parsing, so a crash cannot lose a batch DROP will not resend. */
  async saveDownload(batchId: string, bytes: Uint8Array): Promise<void> {
    await mkdir(join(this.batchesDir, batchId), { recursive: true });
    await writeAtomic(this.file(batchId, "download.zip"), bytes);
  }

  /** A download that was saved but never parsed into batch.json (interrupted pull). */
  async unparsedDownload(): Promise<{ batchId: string; bytes: Uint8Array } | null> {
    const id = await this.latestBatchId();
    if (!id || (await readJsonIfExists(this.file(id, "batch.json"))) !== null) return null;
    try {
      return { batchId: id, bytes: await readFile(this.file(id, "download.zip")) };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async saveBatch(batch: Batch): Promise<void> {
    await mkdir(join(this.batchesDir, batch.batchId), { recursive: true });
    await writeJson(this.file(batch.batchId, "batch.json"), batch);
  }

  /** Record every received request so newly collected records can be screened later. */
  async appendSuppression(items: WorkItem[], at: string): Promise<void> {
    if (items.length === 0) return;
    const lines = items.map((i) => JSON.stringify({ list: i.list, hash: i.hash, at }));
    await appendFile(join(this.root, "suppression.jsonl"), lines.join("\n") + "\n", "utf8");
  }

  saveOutcomes(batchId: string, outcomes: Outcome[]): Promise<void> {
    return writeJson(this.file(batchId, "outcomes.json"), outcomes);
  }

  loadOutcomes(batchId: string): Promise<Outcome[] | null> {
    return readJsonIfExists<Outcome[]>(this.file(batchId, "outcomes.json"));
  }

  applyMarker(batchId: string): Promise<ApplyMarker | null> {
    return readJsonIfExists<ApplyMarker>(this.file(batchId, "apply.json"));
  }

  /** Keeps the original start time if an earlier apply was interrupted. */
  async markApplyStarted(batchId: string, at: Date): Promise<void> {
    if ((await this.applyMarker(batchId)) !== null) return;
    await writeJson(this.file(batchId, "apply.json"), { startedAt: at.toISOString() } satisfies ApplyMarker);
  }

  async markApplyFinished(batchId: string, at: Date): Promise<void> {
    const marker = await this.applyMarker(batchId);
    await writeJson(this.file(batchId, "apply.json"), {
      startedAt: marker?.startedAt ?? at.toISOString(),
      finishedAt: at.toISOString(),
    } satisfies ApplyMarker);
  }

  saveUploaded(batchId: string, ids: string[]): Promise<void> {
    return writeJson(this.file(batchId, "uploaded.json"), ids);
  }

  async loadUploaded(batchId: string): Promise<string[]> {
    return (await readJsonIfExists<string[]>(this.file(batchId, "uploaded.json"))) ?? [];
  }
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** Write to a temp file and rename, so a crash never leaves a half-written file. */
async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

function writeJson(path: string, value: unknown): Promise<void> {
  return writeAtomic(path, JSON.stringify(value, null, 2));
}

/** Missing file -> null. A corrupt file still throws, so it is never mistaken for "no data". */
async function readJsonIfExists<T>(path: string): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  return JSON.parse(text) as T;
}
