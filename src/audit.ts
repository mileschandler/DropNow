import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";

/** Where workflow steps record what they did. */
export interface AuditWriter {
  write(event: string, data?: Record<string, unknown>): Promise<void>;
}

export interface AuditCheck {
  ok: boolean;
  entries: number;
  /** 1-based line of the first entry that breaks the chain. */
  badLine?: number;
}

/**
 * Append-only JSONL audit log. Each entry carries the SHA-256 of the previous
 * line, so editing or removing an earlier entry breaks the chain
 * (`verifyAuditLog`). Dropping entries from the end is not detectable from the
 * file alone; that needs a copy of the latest hash kept elsewhere.
 *
 * Never write raw identifiers here: only work item ids and consumer keys.
 */
export class AuditLog implements AuditWriter {
  private lastHash: string | null = null;

  constructor(private readonly path: string) {}

  async write(event: string, data: Record<string, unknown> = {}): Promise<void> {
    this.lastHash ??= lastLineHash(await readLines(this.path));
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...data, prev: this.lastHash });
    await appendFile(this.path, line + "\n", "utf8");
    this.lastHash = sha256hex(line);
  }
}

/** A missing log is intact (nothing has been written yet). */
export async function verifyAuditLog(path: string): Promise<AuditCheck> {
  const lines = await readLines(path);
  let prev = "";
  for (const [i, line] of lines.entries()) {
    let entry: { prev?: unknown };
    try {
      entry = JSON.parse(line) as { prev?: unknown };
    } catch {
      return { ok: false, entries: lines.length, badLine: i + 1 };
    }
    if (entry.prev !== prev) return { ok: false, entries: lines.length, badLine: i + 1 };
    prev = sha256hex(line);
  }
  return { ok: true, entries: lines.length };
}

async function readLines(path: string): Promise<string[]> {
  try {
    return (await readFile(path, "utf8")).split("\n").filter(Boolean);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

function lastLineHash(lines: string[]): string {
  const last = lines[lines.length - 1];
  return last === undefined ? "" : sha256hex(last);
}

function sha256hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}
