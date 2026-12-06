import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { DropClient } from "../src/drop/client.js";
import { hashForList } from "../src/hash.js";
import { fileStorage } from "../src/file-storage.js";
import { CycleState, newBatchId } from "../src/state.js";
import { CsvStore } from "../src/stores/csv.js";
import { apply, match, pull, status, upload, type Deps } from "../src/workflow.js";

const emailHash = (e: string) => hashForList("Email", { email: e })!;
const phoneHash = (p: string) => hashForList("Phone", { phone: p })!;

/** A fake DROP: serves one batch, then "No data"; records uploads. */
function fakeDrop() {
  const zip = zipSync({
    "20261203_4821_Email.csv": strToU8(
      `Id,Hash\nEMAILsolo001,${emailHash("solo@x.com")}\nEMAILshared1,${emailHash("shared@x.com")}\nEMAILnobody1,${emailHash("nobody@x.com")}\n`,
    ),
    "20261203_4821_Phone.csv": strToU8(`Id,Hash\nPHONEsolo001,${phoneHash("415-555-0001")}\n`),
  });
  const drop = {
    downloads: 0,
    uploads: [] as { name: string; content: string }[],
    rejectNext: false,
    client: undefined as unknown as DropClient,
  };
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
        { accepted: [], rejected: files.map((f) => ({ fileName: f.name, message: "Invalid CSV header" })) },
        { status: 202 },
      );
    }
    for (const f of files) drop.uploads.push({ name: f.name, content: await f.text() });
    return Response.json(
      { accepted: files.map((f) => ({ fileName: f.name, fileSizeBytes: f.size })), rejected: [] },
      { status: 202 },
    );
  }) as typeof fetch;
  drop.client = new DropClient({ apiKey: "test-key", fetch: fetchImpl });
  return drop;
}

describe("processing cycle", () => {
  let dir: string;
  let drop: ReturnType<typeof fakeDrop>;
  let deps: Deps;
  let clock: Date;
  const actionsPath = () => join(dir, "actions.csv");

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dropnow-"));
    await writeFile(
      join(dir, "people.csv"),
      "id,email,phone\np1,Solo@X.com,(415) 555-0001\np2,shared@x.com,\np3,SHARED@x.com,\np4,other@x.com,\n",
    );
    drop = fakeDrop();
    clock = new Date("2026-12-03T17:00:00.000Z");
    // The CLI's folder storage, so these tests also cover the .dropnow layout.
    const state = new CycleState(fileStorage(join(dir, "state")));
    deps = {
      cfg: { dataBrokerId: "4821", environment: "sandbox" },
      state,
      audit: state.audit,
      client: () => drop.client,
      openStore: () =>
        new CsvStore({
          path: join(dir, "people.csv"),
          keyColumn: "id",
          columns: { email: "email", phone: "phone" },
          actionsOut: actionsPath(),
        }),
      now: () => clock,
    };
  });

  it("runs pull -> match -> apply -> upload and enforces the order", async () => {
    await expect(match(deps)).rejects.toThrow(/dropnow pull/);

    expect(await pull(deps)).toMatchObject({ kind: "batch", items: 4, removed: 0, recovered: false });
    await expect(pull(deps)).rejects.toThrow(/4 unreported/);
    await expect(apply(deps, { execute: false })).rejects.toThrow(/dropnow match/);

    expect(await match(deps)).toMatchObject({
      recordsScanned: 4,
      counts: { deleted: 2, optedOut: 1, notFound: 1, exempted: 0 },
    });

    // Dry run changes nothing, and upload refuses to report changes that were not made.
    expect(await apply(deps, { execute: false })).toMatchObject({ deletes: 1, optOuts: 2, executed: false });
    await expect(readFile(actionsPath(), "utf8")).rejects.toThrow();
    await expect(upload(deps)).rejects.toThrow(/apply --execute/);

    expect(await apply(deps, { execute: true })).toMatchObject({ deletes: 1, optOuts: 2, executed: true });
    expect(await readFile(actionsPath(), "utf8")).toBe("p1,delete\np2,opt_out\np3,opt_out\n");
    await expect(apply(deps, { execute: true })).rejects.toThrow(/already been applied/);
    // Re-matching now would turn "Deleted" into "Not found".
    await expect(match(deps)).rejects.toThrow(/cannot be re-matched/);

    expect(await upload(deps)).toMatchObject({ reported: 4, total: 4, rejected: [] });
    expect(drop.uploads.map((u) => u.name).sort()).toEqual([
      expect.stringMatching(/^20261203_4821_Email_[a-z0-9]+\.csv$/),
      expect.stringMatching(/^20261203_4821_Phone_[a-z0-9]+\.csv$/),
    ]);
    const email = drop.uploads.find((u) => u.name.includes("Email"))!;
    expect(email.content).toBe("Id,Status\nEMAILsolo001,3\nEMAILshared1,4\nEMAILnobody1,5\n");

    // Nothing left to send; the next pull is allowed again.
    expect(await upload(deps)).toMatchObject({ reported: 4 });
    expect(drop.uploads).toHaveLength(2);
    expect(await pull(deps)).toEqual({ kind: "no-data" });

    expect(await status(deps)).toMatchObject({ batch: { items: 4, reported: 4 }, deadline: { daysLeft: 45 } });
    expect(await deps.state.verifyAudit()).toMatchObject({ ok: true });
    const suppression = await readFile(join(dir, "state", "suppression.jsonl"), "utf8");
    expect(suppression.trim().split("\n")).toHaveLength(4);
  });

  it("keeps rejected files pending so upload can be retried", async () => {
    await pull(deps);
    await match(deps);
    await apply(deps, { execute: true });

    drop.rejectNext = true;
    const first = await upload(deps);
    expect(first.reported).toBe(0);
    expect(first.rejected).toHaveLength(2);

    clock = new Date(clock.getTime() + 1000); // new run, new file suffix
    expect(await upload(deps)).toMatchObject({ reported: 4, rejected: [] });
  });

  it("lets upload run without apply when there is nothing to change", async () => {
    await writeFile(join(dir, "people.csv"), "id,email,phone\np9,unrelated@x.com,\n");
    await pull(deps);
    expect((await match(deps)).counts.notFound).toBe(4);
    expect(await upload(deps)).toMatchObject({ reported: 4, total: 4 });
  });

  it("recovers a download that was saved but never parsed", async () => {
    const res = await drop.client.download();
    if (res.kind !== "zip") throw new Error("expected zip");
    await deps.state.saveDownload(newBatchId(clock), res.bytes);

    expect(await pull(deps)).toMatchObject({ kind: "batch", items: 4, recovered: true });
    expect(drop.downloads).toBe(1); // did not call DROP again
    expect((await deps.state.latestBatch())?.downloadedAt).toBe(clock.toISOString());
  });
});
