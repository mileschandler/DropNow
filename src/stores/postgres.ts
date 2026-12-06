import pg from "pg";
import type { RawIdentifiers } from "../types.js";
import type { ConsumerRecord, Store } from "./types.js";

// Return DATE columns as "YYYY-MM-DD" strings. The default parser builds a Date
// at local midnight, which can shift a date of birth by a day depending on the
// machine's time zone and break NDZ matching. Set on this store's pool only, so
// a host app that also uses pg keeps its own parsing.
const types = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === pg.types.builtins.DATE ? (value: string) => value : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
};

export interface PostgresStoreOptions {
  /** Postgres connection string. Passed in by the caller; never read from the environment. */
  connectionString: string;
  /**
   * SELECT returning one row per consumer. Must alias a `key` column plus any of:
   * first_name, last_name, dob, zip, email, phone, maid, vin, ctvid.
   * A consumer with several emails or phones may appear in several rows with the same key.
   * `dob` should be a DATE or text column, not a timestamp.
   */
  selectSql: string;
  /** Run with $1 = key. Should delete all non-exempt personal information for that consumer. */
  deleteSql: string;
  /** Run with $1 = key. Should mark the consumer opted out of sale and sharing. */
  optOutSql: string;
  /** Optional. Run with $1 = key; must return one row with a boolean column `exempt`. */
  exemptSql?: string;
  /** Rows fetched per round trip. Default 5000. */
  batchSize?: number;
}

const CURSOR = "dropnow_records";

function text(value: unknown): string | null {
  return value == null ? null : String(value);
}

function toIdentifiers(row: Record<string, unknown>): RawIdentifiers {
  return {
    firstName: text(row.first_name),
    lastName: text(row.last_name),
    dob: row.dob instanceof Date ? row.dob : text(row.dob),
    zip: text(row.zip),
    email: text(row.email),
    phone: text(row.phone),
    maid: text(row.maid),
    vin: text(row.vin),
    ctvid: text(row.ctvid),
  };
}

export class PostgresStore implements Store {
  readonly name = "postgres";
  private readonly pool: pg.Pool;

  constructor(private readonly cfg: PostgresStoreOptions) {
    if (!cfg.connectionString) throw new Error("PostgresStore needs a connectionString");
    this.pool = new pg.Pool({ connectionString: cfg.connectionString, max: 2, types });
  }

  /** Streams through a server-side cursor in a read-only transaction. */
  async *records(): AsyncIterable<ConsumerRecord> {
    const selectSql = this.cfg.selectSql.trim().replace(/;+$/, "");
    const batchSize = this.cfg.batchSize ?? 5000;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`DECLARE ${CURSOR} NO SCROLL CURSOR FOR ${selectSql}`);
      for (;;) {
        const { rows } = await client.query<Record<string, unknown>>(`FETCH ${batchSize} FROM ${CURSOR}`);
        for (const row of rows) {
          if (row.key != null) yield { key: String(row.key), identifiers: toIdentifiers(row) };
        }
        if (rows.length < batchSize) break;
      }
    } finally {
      // Also runs when the consumer stops iterating early.
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  async deleteConsumer(key: string): Promise<void> {
    await this.pool.query(this.cfg.deleteSql, [key]);
  }

  async optOutConsumer(key: string): Promise<void> {
    await this.pool.query(this.cfg.optOutSql, [key]);
  }

  async isExempt(key: string): Promise<boolean> {
    if (!this.cfg.exemptSql) return false;
    const { rows } = await this.pool.query<{ exempt: unknown }>(this.cfg.exemptSql, [key]);
    return rows[0]?.exempt === true;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
