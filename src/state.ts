import { AuditLog, verifyAuditLog, type AuditCheck, type AuditWriter } from "./audit.js";
import type { StateStorage } from "./storage.js";
import type { Batch, Outcome, WorkItem } from "./types.js";

/** Batch ids are the download time, in a form that is a valid key or folder name and sorts by time. */
const BATCH_ID_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

export function newBatchId(at: Date): string {
  return at.toISOString().replace(/[:.]/g, "-");
}

export function isBatchId(s: string): boolean {
  return BATCH_ID_RE.test(s);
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
 * The storage keys. Values are UTF-8 text: JSON, JSON Lines, or Base64 for the
 * raw download. Listed in spec/SDK.md section 12; every SDK uses the same keys.
 */
export const KEYS = {
  latest: "latest",
  suppression: "suppression",
  download: (id: string) => `batches/${id}/download`,
  batch: (id: string) => `batches/${id}/batch`,
  outcomes: (id: string) => `batches/${id}/outcomes`,
  apply: (id: string) => `batches/${id}/apply`,
  uploaded: (id: string) => `batches/${id}/uploaded`,
} as const;

/** What the cycle needs to remember, built on the caller's StateStorage. */
export class CycleState {
  readonly audit: AuditLog;

  constructor(private readonly storage: StateStorage) {
    this.audit = new AuditLog(storage);
  }

  verifyAudit(): Promise<AuditCheck> {
    return verifyAuditLog(this.storage);
  }

  private async latestBatchId(): Promise<string | null> {
    const id = await this.storage.get(KEYS.latest);
    if (id === null) return null;
    if (!isBatchId(id)) throw new Error(`State key "${KEYS.latest}" does not hold a batch id: ${id.slice(0, 40)}`);
    return id;
  }

  private async readJson<T>(key: string): Promise<T | null> {
    const text = await this.storage.get(key);
    // A missing value is "none"; a corrupt one throws, so it is never mistaken for "none".
    return text === null ? null : (JSON.parse(text) as T);
  }

  private writeJson(key: string, value: unknown): Promise<void> {
    return this.storage.set(key, JSON.stringify(value));
  }

  async latestBatch(): Promise<Batch | null> {
    const id = await this.latestBatchId();
    return id ? this.readJson<Batch>(KEYS.batch(id)) : null;
  }

  /** Save the raw ZIP before parsing, so a crash cannot lose a batch DROP will not resend. */
  async saveDownload(batchId: string, bytes: Uint8Array): Promise<void> {
    await this.storage.set(KEYS.download(batchId), Buffer.from(bytes).toString("base64"));
    await this.storage.set(KEYS.latest, batchId);
  }

  /** A download that was saved but never parsed into a batch (interrupted pull). */
  async unparsedDownload(): Promise<{ batchId: string; bytes: Uint8Array } | null> {
    const id = await this.latestBatchId();
    if (!id || (await this.storage.get(KEYS.batch(id))) !== null) return null;
    const b64 = await this.storage.get(KEYS.download(id));
    return b64 === null ? null : { batchId: id, bytes: new Uint8Array(Buffer.from(b64, "base64")) };
  }

  saveBatch(batch: Batch): Promise<void> {
    return this.writeJson(KEYS.batch(batch.batchId), batch);
  }

  /** Record every received request so newly collected records can be screened later. */
  async appendSuppression(items: WorkItem[], at: string): Promise<void> {
    if (items.length === 0) return;
    const lines = items.map((i) => JSON.stringify({ list: i.list, hash: i.hash, at }));
    await this.storage.append(KEYS.suppression, lines.join("\n") + "\n");
  }

  saveOutcomes(batchId: string, outcomes: Outcome[]): Promise<void> {
    return this.writeJson(KEYS.outcomes(batchId), outcomes);
  }

  loadOutcomes(batchId: string): Promise<Outcome[] | null> {
    return this.readJson<Outcome[]>(KEYS.outcomes(batchId));
  }

  applyMarker(batchId: string): Promise<ApplyMarker | null> {
    return this.readJson<ApplyMarker>(KEYS.apply(batchId));
  }

  /** Keeps the original start time if an earlier apply was interrupted. */
  async markApplyStarted(batchId: string, at: Date): Promise<void> {
    if ((await this.applyMarker(batchId)) !== null) return;
    await this.writeJson(KEYS.apply(batchId), { startedAt: at.toISOString() } satisfies ApplyMarker);
  }

  async markApplyFinished(batchId: string, at: Date): Promise<void> {
    const marker = await this.applyMarker(batchId);
    await this.writeJson(KEYS.apply(batchId), {
      startedAt: marker?.startedAt ?? at.toISOString(),
      finishedAt: at.toISOString(),
    } satisfies ApplyMarker);
  }

  saveUploaded(batchId: string, ids: string[]): Promise<void> {
    return this.writeJson(KEYS.uploaded(batchId), ids);
  }

  async loadUploaded(batchId: string): Promise<string[]> {
    return (await this.readJson<string[]>(KEYS.uploaded(batchId))) ?? [];
  }
}

export type { AuditWriter };
