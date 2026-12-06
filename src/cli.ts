#!/usr/bin/env node
import { createRequire } from "node:module";
import { Command } from "commander";
import { apiKeyFromEnv, CONFIG_GUIDE, initConfig, loadConfig, openStore } from "./config.js";
import { hashForList } from "./hash.js";
import { fileStorage } from "./file-storage.js";
import { createDropNow, type DropNow } from "./index.js";
import { LIST_TYPES, isListType, type ListType, type RawIdentifiers } from "./types.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const program = new Command()
  .name("dropnow")
  .version(version)
  .description("Process California DROP deletion lists inside your own environment")
  .option("-c, --config <path>", "config file", "dropnow.config.json");

/**
 * The CLI is a thin layer over the SDK: it reads the config file and the
 * environment, passes them in, and prints the results.
 */
async function dropnow(): Promise<DropNow> {
  const cfg = await loadConfig(program.opts<{ config: string }>().config);
  return createDropNow({
    // Read only when a step calls DROP, so match and apply work without a key.
    apiKey: () => {
      if (cfg.apiBaseUrl) console.warn(`Note: using custom DROP address ${cfg.apiBaseUrl} (not the official API).`);
      return apiKeyFromEnv();
    },
    dataBrokerId: cfg.dataBrokerId,
    environment: cfg.environment,
    apiBaseUrl: cfg.apiBaseUrl,
    storage: fileStorage(cfg.stateDir),
    store: () => openStore(cfg.store),
  });
}

program
  .command("init")
  .description("Create a starter dropnow.config.json in this folder")
  .action(async () => {
    const path = await initConfig(program.opts<{ config: string }>().config);
    console.log(`Created ${path}`);
    console.log("");
    console.log("Next:");
    console.log("  1. Set dataBrokerId to your 4-digit DROP Data Broker ID.");
    console.log("  2. Point the store SQL (selectSql, deleteSql, optOutSql) at your own tables.");
    console.log("  3. Set DROPNOW_API_KEY, and DROPNOW_PG_URL for Postgres, in your environment.");
    console.log("  4. Check hashing with `dropnow hash Email anna.smith@domain.com`, then run `dropnow pull`.");
    console.log("");
    console.log(`Guide: ${CONFIG_GUIDE}`);
  });

program
  .command("pull")
  .description("Download the next deletion-list batch from DROP")
  .action(async () => {
    const res = await (await dropnow()).pull();
    if (res.kind !== "batch") {
      if (res.kind === "no-data") console.log("No new data.");
      else if (res.retryAfterSeconds) console.log(`DROP is preparing the batch. Try again in about ${res.retryAfterSeconds} seconds.`);
      else console.log("DROP is preparing the batch. Try again later.");
      return;
    }
    for (const w of res.warnings) console.warn(`Warning: ${w}`);
    if (res.recovered) console.log("Finished an earlier download that was interrupted.");
    console.log(`Batch ${res.batchId}: ${res.items} work items, ${res.removed} removed identifiers.`);
  });

program
  .command("match")
  .description("Match the latest batch against your store and decide statuses (read-only)")
  .action(async () => {
    const res = await (await dropnow()).match();
    const c = res.counts;
    console.log(`Scanned ${res.recordsScanned} records for batch ${res.batchId}.`);
    console.log(`Deleted ${c.deleted}, opted out ${c.optedOut}, exempted ${c.exempted}, not found ${c.notFound}.`);
    if (res.unmappedNameRecords > 0) {
      console.warn(
        `Warning: ${res.unmappedNameRecords} records have a Greek or Cyrillic letter in a name that DROP's ` +
          "character mapping does not list. These are compared as they are and may not match.",
      );
    }
  });

program
  .command("apply")
  .description("Delete / opt out matched consumers (dry run unless --execute)")
  .option("--execute", "actually modify the store", false)
  .action(async (opts: { execute: boolean }) => {
    const res = await (await dropnow()).apply(opts);
    if (res.executed) return console.log(`Deleted ${res.deletes} and opted out ${res.optOuts} consumers.`);
    console.log(`Dry run: would delete ${res.deletes} and opt out ${res.optOuts} consumers.`);
    console.log("Re-run with --execute to apply.");
  });

program
  .command("upload")
  .description("Report statuses for the latest batch to DROP")
  .action(async () => {
    const res = await (await dropnow()).upload();
    for (const r of res.rejected) console.error(`Rejected ${r.fileName}: ${r.message}`);
    console.log(`${res.reported} of ${res.total} work items are in files DROP accepted.`);
    console.log("DROP validates each record after accepting a file. Check the results in the DROP portal.");
    if (res.rejected.length > 0) process.exitCode = 1;
  });

program
  .command("status")
  .description("Show the current batch and deadline (exit code 2 when urgent or overdue)")
  .action(async () => {
    const { batch, deadline } = await (await dropnow()).status();
    console.log(
      batch
        ? `Batch ${batch.batchId}: ${batch.reported} of ${batch.items} work items reported.`
        : "No batch downloaded yet.",
    );
    const due = deadline.nextDownloadDue.toISOString().slice(0, 10);
    const what = deadline.responsesDue ? "Responses and next download due" : "Next download due";
    console.log(`[${deadline.level.toUpperCase()}] ${what} ${due} (${deadline.daysLeft} days).`);
    if (deadline.level === "urgent" || deadline.level === "overdue") process.exitCode = 2;
  });

/** Which values `dropnow hash` expects for each list, in order. */
const HASH_ARGS: Record<ListType, (keyof RawIdentifiers)[]> = {
  Email: ["email"],
  Phone: ["phone"],
  MAID: ["maid"],
  CTVID: ["ctvid"],
  NDZ: ["firstName", "lastName", "dob", "zip"],
  NameVIN: ["firstName", "lastName", "vin"],
};

program
  .command("hash")
  .description("Standardize and hash one identifier, to compare with the DROP sandbox tool")
  .argument("<list>", LIST_TYPES.join(" | "))
  .argument("<values...>", "NDZ: first last dob zip. NameVIN: first last vin. Others: one value")
  .action((list: string, values: string[]) => {
    if (!isListType(list)) throw new Error(`Unknown list "${list}". Use one of: ${LIST_TYPES.join(", ")}`);
    const fields = HASH_ARGS[list];
    if (values.length !== fields.length) {
      throw new Error(`${list} needs ${fields.length} value(s): ${fields.join(" ")}`);
    }
    const identifiers: RawIdentifiers = {};
    fields.forEach((field, i) => (identifiers[field] = values[i]));
    console.log(hashForList(list, identifiers) ?? "(no valid value after standardization)");
  });

program
  .command("verify-audit")
  .description("Check the audit log hash chain")
  .action(async () => {
    const res = await (await dropnow()).verifyAudit();
    console.log(
      res.ok ? `Audit log intact (${res.entries} entries).` : `Audit log broken at line ${res.badLine}.`,
    );
    if (!res.ok) process.exitCode = 1;
  });

program.parseAsync().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
