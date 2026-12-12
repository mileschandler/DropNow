import type pg from "pg";
import type { RawIdentifiers } from "../types.js";
import type { ConsumerRecord, Store } from "./types.js";

/**
 * pg is an optional dependency, loaded the first time a PostgresStore talks to
 * the database. Importing the SDK, or using only CsvStore, never loads it, and
 * installs that leave out optional dependencies still work.
 */
let pgModule: Promise<typeof pg> | undefined;
function loadPg(): Promise<typeof pg> {
  pgModule ??= import("pg").then(
    (m) => (m as { default?: typeof pg }).default ?? (m as unknown as typeof pg),
    (err: unknown) => {
      pgModule = undefined;
      throw new Error("PostgresStore needs the pg package. Install it with `npm install pg`.", { cause: err });
    },
  );
  return pgModule;
}

// Return DATE columns as "YYYY-MM-DD" strings. The default parser builds a Date
// at local midnight, which can shift a date of birth by a day depending on the
// machine's time zone and break NDZ matching. Set on this store's pool only, so
// a host app that also uses pg keeps its own parsing.
function dateAsText(lib: typeof pg) {
  return {
    getTypeParser: ((oid: number, format?: "text" | "binary") =>
      oid === lib.types.builtins.DATE ? (value: string) => value : lib.types.getTypeParser(oid, format)) as typeof lib.types.getTypeParser,
  };
}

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
  private poolPromise: Promise<pg.Pool> | undefined;

  constructor(private readonly cfg: PostgresStoreOptions) {
    if (!cfg.connectionString) throw new Error("PostgresStore needs a connectionString");
  }

  private pool(): Promise<pg.Pool> {
    // A failed load is not cached, so a later call can retry after pg is installed.
    this.poolPromise ??= loadPg().then(
      (lib) => new lib.Pool({ connectionString: this.cfg.connectionString, max: 2, types: dateAsText(lib) }),
      (err: unknown) => {
        this.poolPromise = undefined;
        throw err;
      },
    );
    return this.poolPromise;
  }

  /** Streams through a server-side cursor in a read-only transaction. */
  async *records(): AsyncIterable<ConsumerRecord> {
    const selectSql = this.cfg.selectSql.trim().replace(/;+$/, "");
    const batchSize = this.cfg.batchSize ?? 5000;
    const client = await (await this.pool()).connect();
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
    await (await this.pool()).query(this.cfg.deleteSql, [key]);
  }

  async optOutConsumer(key: string): Promise<void> {
    await (await this.pool()).query(this.cfg.optOutSql, [key]);
  }

  async isExempt(key: string): Promise<boolean> {
    if (!this.cfg.exemptSql) return false;
    const { rows } = await (await this.pool()).query<{ exempt: unknown }>(this.cfg.exemptSql, [key]);
    return rows[0]?.exempt === true;
  }

  async close(): Promise<void> {
    // Never connected: nothing to close, and no reason to load pg.
    if (!this.poolPromise) return;
    const pool = await this.poolPromise;
    this.poolPromise = undefined;
    await pool.end();
  }
}
