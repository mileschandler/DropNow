/**
 * Where DropNow keeps what it must remember between runs. The caller provides
 * it: a database table, a key-value store, object storage, anything. The SDK
 * never writes files or reads the environment on its own.
 *
 * Keys are short strings such as "latest" or "batches/<batchId>/outcomes";
 * values are UTF-8 text. spec/SDK.md section 12 lists every key.
 */
export interface StateStorage {
  /** The value stored under `key`, or null if there is none. */
  get(key: string): Promise<string | null>;
  /**
   * Replace the value under `key`. Must be durable when the promise resolves,
   * and atomic: a reader sees the old value or the new one, never a mix.
   */
  set(key: string, value: string): Promise<void>;
  /**
   * Add `text` to the end of the value under `key` (creating it if missing).
   * Used for the audit log and the suppression list, which only grow. Must be
   * durable when the promise resolves.
   */
  append(key: string, text: string): Promise<void>;
}

/**
 * Storage in this process's memory. Nothing is written anywhere, and
 * everything is lost when the process ends, so a crash part way through a
 * cycle cannot be recovered. For tests, trials and dry runs; use durable
 * storage for real cycles.
 */
export function memoryStorage(initial?: Record<string, string>): StateStorage & {
  /** A copy of everything stored, for inspection. */
  dump(): Record<string, string>;
} {
  const data = new Map(Object.entries(initial ?? {}));
  return {
    async get(key) {
      return data.get(key) ?? null;
    },
    async set(key, value) {
      data.set(key, value);
    },
    async append(key, text) {
      data.set(key, (data.get(key) ?? "") + text);
    },
    dump() {
      return Object.fromEntries(data);
    },
  };
}
