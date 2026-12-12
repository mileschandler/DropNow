#!/usr/bin/env node
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { apiKeyFromEnv, CONFIG_GUIDE, initConfig, loadConfig, openStore } from "./config.js";
import { hashForList } from "./hash.js";
import { fileStorage } from "./file-storage.js";
import { createDropNow, type DropNow } from "./index.js";
import { LIST_TYPES, isListType, type ListType, type RawIdentifiers } from "./types.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const DESCRIPTION = "Process California DROP deletion lists inside your own environment";
const DEFAULT_CONFIG = "dropnow.config.json";

/** Set from -c/--config before a command runs. */
let configPath = DEFAULT_CONFIG;

interface CommandSpec {
  description: string;
  /** Positional arguments for help, e.g. "<list> <values...>". */
  args?: string;
  /** Lines describing the arguments, shown in the command's help. */
  argHelp?: [string, string][];
  /** Boolean flags only; the CLI has no command options that take values. */
  flags?: Record<string, string>;
  /** Number of positionals accepted: [min, max]. Default [0, 0]. */
  arity?: [number, number];
  run(positionals: string[], flags: Record<string, boolean>): void | Promise<void>;
}

const commands = new Map<string, CommandSpec>();
const command = (name: string, spec: CommandSpec) => commands.set(name, spec);

/**
 * The CLI is a thin layer over the SDK: it reads the config file and the
 * environment, passes them in, and prints the results.
 */
async function dropnow(): Promise<DropNow> {
  const cfg = await loadConfig(configPath);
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

command("init", {
  description: "Create a starter dropnow.config.json in this folder",
  async run() {
    const path = await initConfig(configPath);
    console.log(`Created ${path}`);
    console.log("");
    console.log("Next:");
    console.log("  1. Set dataBrokerId to your 4-digit DROP Data Broker ID.");
    console.log("  2. Point the store SQL (selectSql, deleteSql, optOutSql) at your own tables.");
    console.log("  3. Set DROPNOW_API_KEY, and DROPNOW_PG_URL for Postgres, in your environment.");
    console.log("  4. Check hashing with `dropnow hash Email anna.smith@domain.com`, then run `dropnow pull`.");
    console.log("");
    console.log(`Guide: ${CONFIG_GUIDE}`);
  },
});

command("pull", {
  description: "Download the next deletion-list batch from DROP",
  async run() {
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
  },
});

command("match", {
  description: "Match the latest batch against your store and decide statuses (read-only)",
  async run() {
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
  },
});

command("apply", {
  description: "Delete / opt out matched consumers (dry run unless --execute)",
  flags: { execute: "actually modify the store" },
  async run(_, flags) {
    const res = await (await dropnow()).apply({ execute: flags.execute === true });
    if (res.executed) return console.log(`Deleted ${res.deletes} and opted out ${res.optOuts} consumers.`);
    console.log(`Dry run: would delete ${res.deletes} and opt out ${res.optOuts} consumers.`);
    console.log("Re-run with --execute to apply.");
  },
});

command("upload", {
  description: "Report statuses for the latest batch to DROP",
  async run() {
    const res = await (await dropnow()).upload();
    for (const r of res.rejected) console.error(`Rejected ${r.fileName}: ${r.message}`);
    console.log(`${res.reported} of ${res.total} work items are in files DROP accepted.`);
    console.log("DROP validates each record after accepting a file. Check the results in the DROP portal.");
    if (res.rejected.length > 0) process.exitCode = 1;
  },
});

command("status", {
  description: "Show the current batch and deadline (exit code 2 when urgent or overdue)",
  async run() {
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
  },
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

command("hash", {
  description: "Standardize and hash one identifier, to compare with the DROP sandbox tool",
  args: "<list> <values...>",
  argHelp: [
    ["list", LIST_TYPES.join(" | ")],
    ["values", "NDZ: first last dob zip. NameVIN: first last vin. Others: one value"],
  ],
  arity: [2, Infinity],
  run([list = "", ...values]) {
    if (!isListType(list)) throw new Error(`Unknown list "${list}". Use one of: ${LIST_TYPES.join(", ")}`);
    const fields = HASH_ARGS[list];
    if (values.length !== fields.length) {
      throw new Error(`${list} needs ${fields.length} value(s): ${fields.join(" ")}`);
    }
    const identifiers: RawIdentifiers = {};
    fields.forEach((field, i) => (identifiers[field] = values[i]));
    console.log(hashForList(list, identifiers) ?? "(no valid value after standardization)");
  },
});

command("verify-audit", {
  description: "Check the audit log hash chain",
  async run() {
    const res = await (await dropnow()).verifyAudit();
    console.log(
      res.ok ? `Audit log intact (${res.entries} entries).` : `Audit log broken at line ${res.badLine}.`,
    );
    if (!res.ok) process.exitCode = 1;
  },
});

/** Pad names into a column, like most CLIs' help output. */
function table(rows: [string, string][]): string {
  const width = Math.max(...rows.map(([name]) => name.length)) + 2;
  return rows.map(([name, text]) => `  ${name.padEnd(width)}${text}`).join("\n");
}

function usage(name: string, spec: CommandSpec): string {
  const opts = spec.flags ? " [options]" : "";
  return `dropnow ${name}${opts}${spec.args ? ` ${spec.args}` : ""}`;
}

function globalHelp(): string {
  return [
    "Usage: dropnow [options] <command>",
    "",
    DESCRIPTION,
    "",
    "Options:",
    table([
      ["-V, --version", "output the version number"],
      ["-c, --config <path>", `config file (default: "${DEFAULT_CONFIG}")`],
      ["-h, --help", "display help"],
    ]),
    "",
    "Commands:",
    table([...commands].map(([name, spec]) => [`${name}${spec.args ? ` ${spec.args}` : ""}`, spec.description])),
    "",
    "Run `dropnow <command> --help` for a command's options.",
  ].join("\n");
}

function commandHelp(name: string, spec: CommandSpec): string {
  const lines = [`Usage: ${usage(name, spec)}`, "", spec.description];
  if (spec.argHelp) lines.push("", "Arguments:", table(spec.argHelp));
  const flags = Object.entries(spec.flags ?? {}).map(([flag, text]): [string, string] => [`--${flag}`, text]);
  lines.push("", "Options:", table([...flags, ["-c, --config <path>", "config file"], ["-h, --help", "display help"]]));
  return lines.join("\n");
}

class UsageError extends Error {}

const GLOBAL_OPTIONS = {
  config: { type: "string", short: "c" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
} as const;

async function main(argv: string[]): Promise<void> {
  // First pass: find the command name, skipping global options and their values.
  const { tokens } = parseArgs({ args: argv, options: GLOBAL_OPTIONS, strict: false, allowPositionals: true, tokens: true });
  const first = tokens.find((t) => t.kind === "positional");
  let name = first?.kind === "positional" ? first.value : undefined;
  let args = argv;
  // `dropnow help [command]` is the same as `dropnow [command] --help`.
  if (name === "help" && first?.kind === "positional") {
    args = [...argv.slice(0, first.index), ...argv.slice(first.index + 1), "--help"];
    const next = tokens.find((t) => t.kind === "positional" && t.index > first.index);
    name = next?.kind === "positional" ? next.value : undefined;
  }

  const spec = name === undefined ? undefined : commands.get(name);
  if (name !== undefined && !spec) throw new UsageError(`unknown command '${name}'`);

  const flagOptions = Object.fromEntries(Object.keys(spec?.flags ?? {}).map((flag) => [flag, { type: "boolean" as const }]));
  let parsed;
  try {
    parsed = parseArgs({ args, options: { ...GLOBAL_OPTIONS, ...flagOptions }, strict: true, allowPositionals: true });
  } catch (err) {
    // Node's messages are clear; drop its "To specify a positional argument..." hint.
    throw new UsageError((err instanceof Error ? err.message : String(err)).split(". To ")[0] ?? "invalid arguments");
  }
  const { values, positionals } = parsed;

  if (values.version && !spec) return console.log(version);
  if (!spec || name === undefined) {
    console.log(globalHelp());
    if (!values.help) process.exitCode = 1;
    return;
  }
  if (values.help) return console.log(commandHelp(name, spec));

  const operands = positionals.slice(1);
  const [min, max] = spec.arity ?? [0, 0];
  if (operands.length < min) throw new UsageError(`missing argument for '${name}'. Usage: ${usage(name, spec)}`);
  if (operands.length > max) throw new UsageError(`too many arguments for '${name}'. Usage: ${usage(name, spec)}`);

  configPath = typeof values.config === "string" ? values.config : DEFAULT_CONFIG;
  const flags = Object.fromEntries(Object.keys(spec.flags ?? {}).map((flag) => [flag, (values as Record<string, unknown>)[flag] === true]));
  await spec.run(operands, flags);
}

main(process.argv.slice(2)).catch((err: unknown) => {
  if (err instanceof UsageError) console.error(`error: ${err.message}`);
  else console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
