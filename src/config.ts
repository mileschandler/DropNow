import { readFile } from "node:fs/promises";
import type { DropEnvironment } from "./drop/client.js";
import { CsvStore, type CsvStoreConfig } from "./stores/csv.js";
import { PostgresStore, type PostgresStoreConfig } from "./stores/postgres.js";
import type { Store } from "./stores/types.js";

export interface DropNowConfig {
  /** 4-digit DROP data broker id, used in upload file names. */
  dataBrokerId: string;
  environment: DropEnvironment;
  /**
   * Optional. Send DROP requests (and the API key) to this address instead of the
   * official one. Only for testing against a mock DROP server.
   */
  apiBaseUrl?: string;
  /** Where batches, the suppression list and the audit log live. Default ".dropnow". */
  stateDir: string;
  store: PostgresStoreConfig | CsvStoreConfig;
}

/** The API key comes only from the environment, never from the config file. */
export function apiKeyFromEnv(): string {
  const key = process.env.DROPNOW_API_KEY;
  if (!key) throw new Error("Set the DROPNOW_API_KEY environment variable");
  return key;
}

export async function loadConfig(path: string): Promise<DropNowConfig> {
  let raw: Partial<DropNowConfig>;
  try {
    raw = JSON.parse(await readFile(path, "utf8")) as Partial<DropNowConfig>;
  } catch (err) {
    throw new Error(`Cannot read config ${path}: ${(err as Error).message}`);
  }
  if (typeof raw.dataBrokerId !== "string" || !/^\d{4}$/.test(raw.dataBrokerId)) {
    throw new Error("config: dataBrokerId must be a string of 4 digits");
  }
  if (raw.environment !== "sandbox" && raw.environment !== "production") {
    throw new Error('config: environment must be "sandbox" or "production"');
  }
  if (raw.apiBaseUrl !== undefined && !/^https?:\/\/\S+$/.test(String(raw.apiBaseUrl))) {
    throw new Error("config: apiBaseUrl must be an http(s) URL");
  }
  if (raw.store?.type !== "postgres" && raw.store?.type !== "csv") {
    throw new Error('config: store.type must be "postgres" or "csv"');
  }
  return {
    dataBrokerId: raw.dataBrokerId,
    environment: raw.environment,
    apiBaseUrl: raw.apiBaseUrl,
    stateDir: raw.stateDir ?? ".dropnow",
    store: raw.store,
  };
}

export function openStore(cfg: DropNowConfig["store"]): Store {
  switch (cfg.type) {
    case "postgres":
      return new PostgresStore(cfg);
    case "csv":
      return new CsvStore(cfg);
  }
}
