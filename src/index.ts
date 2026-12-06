/**
 * The DropNow SDK. The `dropnow` command is built on it.
 *
 * Every setting is passed in: the SDK never reads environment variables or
 * config files. Your application decides where the API key and connection
 * strings come from (a secrets manager, its own config, env vars).
 *
 * ```ts
 * import { createDropNow, PostgresStore } from "dropnow";
 *
 * const dropnow = createDropNow({
 *   apiKey: secrets.dropApiKey,
 *   dataBrokerId: "1234",
 *   environment: "sandbox",
 *   storage: myStorage, // get / set / append, backed by whatever you run
 *   store: () => new PostgresStore({ connectionString: secrets.pgUrl, selectSql, deleteSql, optOutSql }),
 * });
 * const result = await dropnow.runCycle({ execute: true });
 * ```
 */
import type { AuditCheck } from "./audit.js";
import { DropClient, type DropEnvironment } from "./drop/client.js";
import { CycleState } from "./state.js";
import type { StateStorage } from "./storage.js";
import type { Store } from "./stores/types.js";
import * as workflow from "./workflow.js";

export interface DropNowOptions {
  /**
   * Your DROP API key. Needed only for steps that call DROP (pull and upload);
   * leave it out on a machine that only matches and applies. A function is
   * called only when a step first calls DROP, for keys fetched on demand.
   */
  apiKey?: string | (() => string);
  /** Your 4-digit DROP Data Broker ID, used in upload file names. */
  dataBrokerId: string;
  environment: DropEnvironment;
  /** Send DROP requests to this address instead of the official API. Only for testing against a mock. */
  apiBaseUrl?: string;
  /**
   * Where batches, results, the suppression list and the audit log are kept:
   * your own get / set / append storage (a database table, a key-value store,
   * object storage...). DropNow never writes files itself. `memoryStorage()`
   * keeps everything in memory, for tests and dry runs.
   */
  storage: StateStorage;
  /**
   * Your consumer records and how to act on them. Pass a function to have
   * DropNow open the store only for the steps that need it (match and apply) and
   * close it afterwards. Pass an instance to manage it yourself: DropNow then
   * never closes it.
   */
  store?: Store | (() => Store);
  /** Replaces the global fetch for DROP requests (proxies, tests). */
  fetch?: typeof fetch;
  /** Clock, for tests. */
  now?: () => Date;
}

export type CycleResult = {
  pull: workflow.PullResult | null;
  match?: workflow.MatchSummary;
  apply?: workflow.ApplySummary;
  upload?: workflow.UploadSummary;
};

export interface DropNow {
  /** Download the next batch from DROP. */
  pull(): Promise<workflow.PullResult>;
  /** Match the latest batch against the store and decide statuses. Reads only. */
  match(): Promise<workflow.MatchSummary>;
  /** Delete and opt out matched consumers. A dry run unless `execute` is true. */
  apply(opts?: { execute?: boolean }): Promise<workflow.ApplySummary>;
  /** Report statuses for the latest batch to DROP. Safe to repeat. */
  upload(): Promise<workflow.UploadSummary>;
  /** The latest batch and the next deadline. */
  status(): Promise<workflow.StatusSummary>;
  /** Check the audit log's hash chain. */
  verifyAudit(): Promise<AuditCheck>;
  /**
   * One full cycle, resuming wherever the last one stopped: finish the latest
   * batch if it is not fully reported, otherwise pull a new one; then match,
   * apply and upload. Without `execute` it stops after a dry-run apply.
   */
  runCycle(opts?: { execute?: boolean }): Promise<CycleResult>;
}

export function createDropNow(opts: DropNowOptions): DropNow {
  if (!/^\d{4}$/.test(opts.dataBrokerId)) throw new Error("dataBrokerId must be a string of 4 digits");
  if (opts.environment !== "sandbox" && opts.environment !== "production") {
    throw new Error('environment must be "sandbox" or "production"');
  }

  const state = new CycleState(opts.storage);
  const deps = async (): Promise<workflow.Deps> => {
    return {
      cfg: { dataBrokerId: opts.dataBrokerId, environment: opts.environment },
      state,
      audit: state.audit,
      client: () => {
        const apiKey = typeof opts.apiKey === "function" ? opts.apiKey() : opts.apiKey;
        if (!apiKey) throw new Error("apiKey is required for steps that call DROP (pull and upload).");
        return new DropClient({
          apiKey,
          environment: opts.environment,
          baseUrl: opts.apiBaseUrl,
          fetch: opts.fetch,
        });
      },
      openStore: () => {
        if (!opts.store) throw new Error("store is required for match and apply.");
        return typeof opts.store === "function" ? opts.store() : borrowed(opts.store);
      },
      now: opts.now,
    };
  };

  const api: DropNow = {
    pull: async () => workflow.pull(await deps()),
    match: async () => workflow.match(await deps()),
    apply: async (o = {}) => workflow.apply(await deps(), { execute: o.execute ?? false }),
    upload: async () => workflow.upload(await deps()),
    status: async () => workflow.status(await deps()),
    verifyAudit: () => state.verifyAudit(),
    runCycle: async (o = {}) => {
      const execute = o.execute ?? false;
      const result: CycleResult = { pull: null };

      const latest = await state.latestBatch();
      const unfinished =
        latest !== null &&
        (await state.loadUploaded(latest.batchId)).length < latest.items.length;
      if (!unfinished) {
        result.pull = await api.pull();
        if (result.pull.kind !== "batch") return result;
      }

      const batch = (await state.latestBatch())!;
      // Once apply has started, the saved outcomes are the record of what to report.
      if ((await state.applyMarker(batch.batchId)) === null) result.match = await api.match();
      result.apply = await api.apply({ execute: false });
      if (!execute) return result;

      if (!(await state.applyMarker(batch.batchId))?.finishedAt && result.apply.deletes + result.apply.optOuts > 0) {
        result.apply = await api.apply({ execute: true });
      }
      result.upload = await api.upload();
      return result;
    },
  };
  return api;
}

/** A store the caller owns: DropNow uses it but never closes it. */
function borrowed(store: Store): Store {
  return {
    name: store.name,
    records: () => store.records(),
    deleteConsumer: (key) => store.deleteConsumer(key),
    optOutConsumer: (key) => store.optOutConsumer(key),
    ...(store.isExempt && { isExempt: (key: string) => store.isExempt!(key) }),
    close: async () => {},
  };
}

export type { AuditCheck, AuditWriter } from "./audit.js";
export type { DeadlineStatus } from "./deadlines.js";
export { DropApiError, DropClient, DROP_BASE_URLS, type DropClientOptions, type DropEnvironment } from "./drop/client.js";
export { hashForList } from "./hash.js";
export type { ApplyMarker } from "./state.js";
export { memoryStorage, type StateStorage } from "./storage.js";
export { CsvStore, type CsvStoreOptions } from "./stores/csv.js";
export { PostgresStore, type PostgresStoreOptions } from "./stores/postgres.js";
export type { ConsumerRecord, Store } from "./stores/types.js";
export { LIST_TYPES, Status, isListType } from "./types.js";
export type { Batch, ListType, Outcome, RawIdentifiers, StatusCode, WorkItem } from "./types.js";
export type {
  ApplySummary,
  MatchSummary,
  PullResult,
  StatusCounts,
  StatusSummary,
  UploadSummary,
} from "./workflow.js";
