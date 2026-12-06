import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { DropEnvironment } from "./drop/client.js";
import { CsvStore, type CsvStoreOptions } from "./stores/csv.js";
import { PostgresStore, type PostgresStoreOptions } from "./stores/postgres.js";
import type { Store } from "./stores/types.js";

/*
 * The CLI's configuration: the config file plus environment variables. This is
 * the only module (with cli.ts) that reads the environment. The SDK takes every
 * setting as an argument (docs/DECISIONS.md D-028).
 */

/** In the config file the connection string is optional: it usually comes from DROPNOW_PG_URL. */
export interface PostgresStoreConfig extends Omit<PostgresStoreOptions, "connectionString"> {
  type: "postgres";
  connectionString?: string;
}

export interface CsvStoreConfig extends CsvStoreOptions {
  type: "csv";
}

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

export const CONFIG_GUIDE = "https://dropnow.ai/cli/configuration/";

/** The example config shipped with the package, one folder above src/ and dist/. */
const EXAMPLE_CONFIG = new URL("../dropnow.config.example.json", import.meta.url);

/**
 * Write a starter config (the shipped example) to `path`. Never overwrites: if the
 * file exists, it throws and leaves the file alone.
 */
export async function initConfig(path: string): Promise<string> {
  const example = await readFile(EXAMPLE_CONFIG, "utf8");
  try {
    await writeFile(path, example, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`${resolve(path)} already exists; leaving it unchanged.`);
    }
    throw err;
  }
  return resolve(path);
}

/** The API key comes only from the environment, never from the config file. */
export function apiKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.DROPNOW_API_KEY;
  if (!key) {
    throw new Error(
      "Set the DROPNOW_API_KEY environment variable to your DROP API key " +
        "(DROP portal > Consumer Deletion Lists > API Key). Start with a sandbox key.",
    );
  }
  return key;
}

export async function loadConfig(path: string): Promise<DropNowConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `No config file at ${resolve(path)}.\n` +
          "Run `dropnow init` to create one here, or pass -c <path> to use another.\n" +
          `Setup guide: ${CONFIG_GUIDE}`,
      );
    }
    throw new Error(`Cannot read config ${path}: ${(err as Error).message}`);
  }
  let raw: Partial<DropNowConfig>;
  try {
    raw = JSON.parse(text) as Partial<DropNowConfig>;
  } catch (err) {
    throw new Error(`Config ${path} is not valid JSON: ${(err as Error).message}`);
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

export function openStore(cfg: DropNowConfig["store"], env: NodeJS.ProcessEnv = process.env): Store {
  switch (cfg.type) {
    case "postgres": {
      const { type: _type, connectionString, ...rest } = cfg;
      const url = connectionString ?? env.DROPNOW_PG_URL;
      if (!url) throw new Error("Set the DROPNOW_PG_URL environment variable (or store.connectionString) for the Postgres store.");
      return new PostgresStore({ ...rest, connectionString: url });
    }
    case "csv": {
      const { type: _type, ...rest } = cfg;
      return new CsvStore(rest);
    }
  }
}
