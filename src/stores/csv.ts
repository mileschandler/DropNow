import { createReadStream } from "node:fs";
import { appendFile } from "node:fs/promises";
import { parse } from "csv-parse";
import type { RawIdentifiers } from "../types.js";
import type { ConsumerRecord, Store } from "./types.js";

export interface CsvStoreConfig {
  type: "csv";
  /** CSV export of consumer records, with a header row. */
  path: string;
  /** Column holding the consumer key. Defaults to the 1-based data row number. */
  keyColumn?: string;
  /** Map identifier fields to CSV column names. */
  columns: Partial<Record<keyof RawIdentifiers, string>>;
  /**
   * A CSV export is not the system of record, so deletions and opt-outs are
   * written to this file as "key,action" lines for the broker to apply upstream.
   */
  actionsOut: string;
}

export class CsvStore implements Store {
  readonly name = "csv";

  constructor(private readonly cfg: CsvStoreConfig) {}

  async *records(): AsyncIterable<ConsumerRecord> {
    const fields = Object.entries(this.cfg.columns) as [keyof RawIdentifiers, string][];
    const rows = createReadStream(this.cfg.path).pipe(
      parse({ bom: true, columns: true, skip_empty_lines: true }),
    ) as AsyncIterable<Record<string, string>>;

    let rowNumber = 0;
    for await (const row of rows) {
      rowNumber++;
      const key = this.cfg.keyColumn ? row[this.cfg.keyColumn] : String(rowNumber);
      if (!key) continue;
      const identifiers: RawIdentifiers = {};
      for (const [field, column] of fields) identifiers[field] = row[column] ?? null;
      yield { key, identifiers };
    }
  }

  async deleteConsumer(key: string): Promise<void> {
    await appendFile(this.cfg.actionsOut, `${key},delete\n`, "utf8");
  }

  async optOutConsumer(key: string): Promise<void> {
    await appendFile(this.cfg.actionsOut, `${key},opt_out\n`, "utf8");
  }

  async close(): Promise<void> {}
}
