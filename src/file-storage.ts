/**
 * The CLI's storage: the `.dropnow` folder. Part of the command, not the SDK;
 * the SDK never writes files (spec/SDK.md section 1).
 *
 * Maps the state keys onto the folder layout the CLI has always used, so
 * folders written by earlier versions keep working:
 *
 *   latest                    the newest folder under batches/ (not stored)
 *   batches/<id>/download     batches/<id>/download.zip (raw bytes)
 *   batches/<id>/<name>       batches/<id>/<name>.json
 *   suppression               suppression.jsonl
 *   audit                     audit.jsonl
 */
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isBatchId, KEYS } from "./state.js";
import type { StateStorage } from "./storage.js";

const BATCH_KEY = /^batches\/([^/]+)\/([a-z]+)$/;

export function fileStorage(root: string): StateStorage {
  const batchesDir = join(root, "batches");

  function pathFor(key: string): { path: string; binary: boolean } {
    if (key === KEYS.suppression) return { path: join(root, "suppression.jsonl"), binary: false };
    if (key === "audit") return { path: join(root, "audit.jsonl"), binary: false };
    const m = key.match(BATCH_KEY);
    if (m && isBatchId(m[1]!)) {
      const [, id, name] = m;
      return name === "download"
        ? { path: join(batchesDir, id!, "download.zip"), binary: true }
        : { path: join(batchesDir, id!, `${name}.json`), binary: false };
    }
    throw new Error(`Unexpected state key: ${key}`);
  }

  return {
    async get(key) {
      if (key === KEYS.latest) {
        let names: string[];
        try {
          names = await readdir(batchesDir);
        } catch (err) {
          if (isNotFound(err)) return null;
          throw err;
        }
        return names.filter(isBatchId).sort().pop() ?? null;
      }
      const { path, binary } = pathFor(key);
      try {
        const data = await readFile(path);
        return binary ? data.toString("base64") : data.toString("utf8");
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    async set(key, value) {
      // The newest batch folder is the latest batch, so there is nothing to store.
      if (key === KEYS.latest) return;
      const { path, binary } = pathFor(key);
      await mkdir(dirname(path), { recursive: true });
      // Write then rename, so a crash never leaves a half-written file.
      const tmp = `${path}.tmp`;
      await writeFile(tmp, binary ? Buffer.from(value, "base64") : value);
      await rename(tmp, path);
    },

    async append(key, text) {
      const { path } = pathFor(key);
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, text, "utf8");
    },
  };
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}
