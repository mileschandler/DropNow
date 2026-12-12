import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createDropNow,
  CsvStore,
  hashForList,
  memoryStorage,
  PostgresStore,
  type DropNowOptions,
  type StateStorage,
  type Store,
} from "../src/index.js";

const emailHash = (e: string) => hashForList("Email", { email: e })!;

/** A fake DROP behind the SDK's `fetch` option: one batch, then "No data". */
function fakeDropFetch() {
  const zip = zipSync({
    "20261203_4821_Email.csv": strToU8(
      `Id,Hash\nEMAILsolo001,${emailHash("solo@x.com")}\nEMAILnobody1,${emailHash("nobody@x.com")}\n`,
    ),
  });
  const drop = { downloads: 0, uploads: [] as string[], rejectNext: false };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/data/download")) {
      return ++drop.downloads === 1
        ? new Response(zip, { status: 200, headers: { "content-type": "application/zip" } })
        : new Response("No data", { status: 200 });
    }
    const files = (init!.body as FormData).getAll("files") as File[];
    if (drop.rejectNext) {
      drop.rejectNext = false;
      return Response.json(
        { accepted: [], rejected: files.map((f) => ({ fileName: f.name, message: "Invalid" })) },
        { status: 202 },
      );
    }
    for (const f of files) drop.uploads.push(await f.text());
    return Response.json(
      { accepted: files.map((f) => ({ fileName: f.name, fileSizeBytes: f.size })), rejected: [] },
      { status: 202 },
    );
  }) as typeof fetch;
  return { drop, fetchImpl };
}

describe("SDK", () => {
  let dir: string;
  let fake: ReturnType<typeof fakeDropFetch>;
  let options: DropNowOptions;
  const actionsPath = () => join(dir, "actions.csv");
  const csvStore = () =>
    new CsvStore({
      path: join(dir, "people.csv"),
      keyColumn: "id",
      columns: { email: "email" },
      actionsOut: actionsPath(),
    });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dropnow-sdk-"));
    await writeFile(join(dir, "people.csv"), "id,email\np1,Solo@X.com\np2,other@x.com\n");
    fake = fakeDropFetch();
    options = {
      apiKey: "test-key",
      dataBrokerId: "4821",
      environment: "sandbox",
      storage: memoryStorage(),
      store: csvStore,
      fetch: fake.fetchImpl,
      now: () => new Date("2026-12-03T17:00:00.000Z"),
    };
  });

  it("runCycle without execute stops at a dry run", async () => {
    const res = await createDropNow(options).runCycle();
    expect(res.pull).toMatchObject({ kind: "batch", items: 2 });
    expect(res.match?.counts).toMatchObject({ deleted: 1, notFound: 1 });
    expect(res.apply).toMatchObject({ deletes: 1, executed: false });
    expect(res.upload).toBeUndefined();
    await expect(readFile(actionsPath(), "utf8")).rejects.toThrow();
  });

  it("runCycle with execute pulls, matches, applies and reports", async () => {
    const dn = createDropNow(options);
    const res = await dn.runCycle({ execute: true });
    expect(res.apply).toMatchObject({ deletes: 1, executed: true });
    expect(res.upload).toMatchObject({ reported: 2, total: 2, rejected: [] });
    expect(await readFile(actionsPath(), "utf8")).toBe("p1,delete\n");
    expect(fake.drop.uploads).toEqual(["Id,Status\nEMAILsolo001,3\nEMAILnobody1,5\n"]);
    expect(await dn.verifyAudit()).toMatchObject({ ok: true });

    // The batch is done, so the next cycle asks DROP for a new one.
    expect(await dn.runCycle({ execute: true })).toEqual({ pull: { kind: "no-data" } });
  });

  it("runCycle resumes an unfinished batch instead of pulling", async () => {
    const dn = createDropNow(options);
    fake.drop.rejectNext = true;
    const first = await dn.runCycle({ execute: true });
    expect(first.upload).toMatchObject({ reported: 0 });

    const second = await dn.runCycle({ execute: true });
    expect(second.pull).toBeNull();
    expect(second.match).toBeUndefined(); // outcomes were fixed once apply started
    expect(second.upload).toMatchObject({ reported: 2 });
    expect(fake.drop.downloads).toBe(1);
    expect(await readFile(actionsPath(), "utf8")).toBe("p1,delete\n"); // not applied twice
  });

  it("keeps state only in the storage it is given, and writes no files", async () => {
    // A store that lives in memory too, so the only thing that could write a file is the SDK.
    const deleted: string[] = [];
    const store: Store = {
      name: "memory",
      async *records() {
        yield { key: "p1", identifiers: { email: "Solo@X.com" } };
        yield { key: "p2", identifiers: { email: "other@x.com" } };
      },
      deleteConsumer: async (k) => void deleted.push(k),
      optOutConsumer: async () => {},
      close: async () => {},
    };
    const written: string[] = [];
    const data = new Map<string, string>();
    const storage: StateStorage = {
      get: async (k) => data.get(k) ?? null,
      set: async (k, v) => void (written.push(k), data.set(k, v)),
      append: async (k, t) => void (written.push(k), data.set(k, (data.get(k) ?? "") + t)),
    };
    const before = await readdir(dir);
    const dn = createDropNow({ ...options, storage, store });
    const res = await dn.runCycle({ execute: true });

    expect(res.upload).toMatchObject({ reported: 2, total: 2 });
    expect(deleted).toEqual(["p1"]);
    expect(await readdir(dir)).toEqual(before);
    const batchId = (res.pull as { batchId: string }).batchId;
    expect(new Set(written)).toEqual(
      new Set([
        "audit",
        "latest",
        "suppression",
        `batches/${batchId}/download`,
        `batches/${batchId}/batch`,
        `batches/${batchId}/outcomes`,
        `batches/${batchId}/apply`,
        `batches/${batchId}/uploaded`,
      ]),
    );
    expect(await dn.verifyAudit()).toMatchObject({ ok: true });
  });

  it("never closes a store instance it was given", async () => {
    let closed = 0;
    const inner = csvStore();
    const store: Store = {
      name: "mine",
      records: () => inner.records(),
      deleteConsumer: (k) => inner.deleteConsumer(k),
      optOutConsumer: (k) => inner.optOutConsumer(k),
      close: async () => void closed++,
    };
    const dn = createDropNow({ ...options, store });
    await dn.runCycle({ execute: true });
    expect(closed).toBe(0);
  });

  it("asks for the API key only when a step calls DROP", async () => {
    let keyReads = 0;
    const dn = createDropNow({ ...options, apiKey: () => (keyReads++, "test-key") });
    await dn.status();
    expect(keyReads).toBe(0);
    await dn.pull();
    expect(keyReads).toBe(1);
    await dn.match();
    expect(keyReads).toBe(1);

    const noKey = createDropNow({ ...options, apiKey: undefined, storage: memoryStorage() });
    await expect(noKey.pull()).rejects.toThrow(/apiKey is required/);
  });

  it("checks its options", () => {
    expect(() => createDropNow({ ...options, dataBrokerId: "12" })).toThrow(/4 digits/);
    expect(() => createDropNow({ ...options, environment: "prod" as never })).toThrow(/sandbox/);
  });
});

/** spec/SDK.md section 1: the SDK takes every setting as an argument. Only the CLI reads the environment. */
describe("no environment variables in the SDK", () => {
  const CLI_ONLY = new Set(["cli.ts", "config.ts", "file-storage.ts"]);

  async function sourceFiles(root: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) out.push(...(await sourceFiles(path)));
      else if (entry.name.endsWith(".ts") && !CLI_ONLY.has(entry.name)) out.push(path);
    }
    return out;
  }

  it("only the CLI reads process.env", async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles(join(import.meta.dirname, "..", "src"))) {
      if ((await readFile(file, "utf8")).includes("process.env")) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("only the CLI and the CSV store touch the file system", async () => {
    // file-storage.ts is the CLI's .dropnow folder; CsvStore reads a file the caller names.
    const allowed = new Set(["file-storage.ts", "csv.ts"]);
    const offenders: string[] = [];
    for (const file of await sourceFiles(join(import.meta.dirname, "..", "src"))) {
      if (allowed.has(basename(file))) continue;
      if (/from "node:fs/.test(await readFile(file, "utf8"))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("pg is optional: no file imports it at load time", async () => {
    // PostgresStore loads pg with a dynamic import on first use, so the SDK and
    // CsvStore work in installs that leave out optional dependencies.
    const offenders: string[] = [];
    for (const file of await sourceFiles(join(import.meta.dirname, "..", "src"))) {
      if (/^import (?!type )[^;]*from "pg"/m.test(await readFile(file, "utf8"))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("a PostgresStore that never ran a query closes without loading pg", async () => {
    const store = new PostgresStore({ connectionString: "postgres://unused", selectSql: "", deleteSql: "", optOutSql: "" });
    await expect(store.close()).resolves.toBeUndefined();
  });

  it("no SDK file imports the CLI or its config", async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles(join(import.meta.dirname, "..", "src"))) {
      if (/from "(\.\.?\/)+(config|cli)\.js"/.test(await readFile(file, "utf8"))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
