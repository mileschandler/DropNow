import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { AuditLog, verifyAuditLog } from "../src/audit.js";
import { deadlineStatus } from "../src/deadlines.js";
import { decideOutcomes, planActions } from "../src/decide.js";
import { DropApiError, DropClient } from "../src/drop/client.js";
import { parseDownloadZip, responseCsv, uploadFileName } from "../src/drop/files.js";
import { hashForList } from "../src/hash.js";
import { matchBatch } from "../src/match.js";
import { batchIdToDate, newBatchId } from "../src/state.js";
import type { ConsumerRecord } from "../src/stores/types.js";
import type { WorkItem } from "../src/types.js";

const emailHash = (e: string) => hashForList("Email", { email: e })!;

async function* recs(rs: ConsumerRecord[]) {
  yield* rs;
}

describe("download parsing", () => {
  it("reads list files and removed-identifier files, and reports what it skipped", () => {
    const zip = zipSync({
      "20260312_4821_Email.csv": strToU8(`﻿Id,Hash\nA7kP2xQ9Lm4R,${emailHash("a@b.com")}\nbad,row\n`),
      "20260312_4821_Removed.csv": strToU8(`Id,Hash,List\nZZkP2xQ9Lm4R,${emailHash("c@d.com")},Email\n`),
      "20260312_4821_Fax.csv": strToU8(`Id,Hash\nB7kP2xQ9Lm4R,${emailHash("e@f.com")}\n`),
      "readme.txt": strToU8("hello"),
      "20260312_4821_Phone.csv": strToU8("Id,Hash\n"), // a selected list with nothing new
    });
    const emptyRemoved = parseDownloadZip(zipSync({ "20260312_4821_Removed.csv": strToU8("Id,Hash,List\n") }));
    expect(emptyRemoved).toEqual({ items: [], removed: [], warnings: [] });
    const p = parseDownloadZip(zip);
    expect(p.items).toEqual([{ id: "A7kP2xQ9Lm4R", hash: emailHash("a@b.com"), list: "Email" }]);
    expect(p.removed).toEqual([{ id: "ZZkP2xQ9Lm4R", hash: emailHash("c@d.com"), list: "Email" }]);
    expect(p.warnings).toHaveLength(3);
  });
});

describe("match + decide + plan", () => {
  const items: WorkItem[] = [
    { id: "AAAAAAAAAAA1", list: "Email", hash: emailHash("solo@x.com") },
    { id: "AAAAAAAAAAA2", list: "Email", hash: emailHash("shared@x.com") },
    { id: "AAAAAAAAAAA3", list: "Email", hash: emailHash("nobody@x.com") },
    { id: "AAAAAAAAAAA4", list: "Email", hash: emailHash("exempt@x.com") },
    { id: "AAAAAAAAAAA5", list: "Email", hash: emailHash("solo@x.com") }, // same identifier, second request
  ];
  const records: ConsumerRecord[] = [
    { key: "p1", identifiers: { email: "Solo@X.com " } },
    { key: "p1", identifiers: { email: "solo@x.com" } }, // same consumer in two rows
    { key: "p2", identifiers: { email: "shared@x.com" } },
    { key: "p3", identifiers: { email: "SHARED@x.com" } },
    { key: "p4", identifiers: { email: "exempt@x.com" } },
  ];

  it("assigns statuses and plans one action per consumer", async () => {
    const { matches, recordsScanned } = await matchBatch(items, recs(records));
    expect(recordsScanned).toBe(5);
    const outcomes = await decideOutcomes(items, matches, { isExempt: async (k) => k === "p4" });
    expect(outcomes.map((o) => o.status)).toEqual([3, 4, 5, 2, 3]);
    expect(planActions(outcomes)).toEqual([
      { action: "delete", consumerKey: "p1", workItemId: "AAAAAAAAAAA1" },
      { action: "opt_out", consumerKey: "p2", workItemId: "AAAAAAAAAAA2" },
      { action: "opt_out", consumerKey: "p3", workItemId: "AAAAAAAAAAA2" },
    ]);
  });

  it("does not opt out a consumer who is being deleted", () => {
    const actions = planActions([
      { id: "AAAAAAAAAAA1", list: "Phone", status: 4, consumerKeys: ["p1", "p2"] },
      { id: "AAAAAAAAAAA2", list: "Email", status: 3, consumerKeys: ["p1"] },
    ]);
    expect(actions).toEqual([
      { action: "delete", consumerKey: "p1", workItemId: "AAAAAAAAAAA2" },
      { action: "opt_out", consumerKey: "p2", workItemId: "AAAAAAAAAAA1" },
    ]);
  });

  it("counts names with letters DROP's mapping does not list, only for name lists", async () => {
    const cyrillic: ConsumerRecord[] = [{ key: "p1", identifiers: { firstName: "Ἀλέξης", lastName: "Petrov" } }];
    const ndz: WorkItem[] = [{ id: "AAAAAAAAAAA1", list: "NDZ", hash: emailHash("x@x.com") }];
    expect((await matchBatch(ndz, recs(cyrillic))).unmappedNameRecords).toBe(1);
    expect((await matchBatch(items, recs(cyrillic))).unmappedNameRecords).toBe(0);
  });
});

describe("upload files", () => {
  it("names and CSV format", () => {
    const date = new Date("2026-12-03T12:00:00Z");
    expect(uploadFileName({ date, dataBrokerId: "4821", list: "Email", suffix: "r1" })).toBe(
      "20261203_4821_Email_r1.csv",
    );
    expect(uploadFileName({ date, dataBrokerId: "4821", list: "NDZ" })).toBe("20261203_4821_NDZ.csv");
    expect(() => uploadFileName({ date, dataBrokerId: "48", list: "NDZ" })).toThrow();
    expect(() => uploadFileName({ date, dataBrokerId: "4821", list: "NDZ", suffix: "has_underscore" })).toThrow();
    expect(responseCsv([{ id: "A7kP2xQ9Lm4R", status: 2 }])).toBe("Id,Status\nA7kP2xQ9Lm4R,2\n");
  });
});

describe("DROP client", () => {
  const respond = (fn: (url: string, init: RequestInit) => Response) =>
    (async (url: string | URL | Request, init?: RequestInit) => fn(String(url), init ?? {})) as typeof fetch;

  it("handles 202 preparing and sends the API key to the sandbox by default", async () => {
    let seen: { url: string; key: string | null } | undefined;
    const client = new DropClient({
      apiKey: "k",
      fetch: respond((url, init) => {
        seen = { url, key: new Headers(init.headers).get("X-API-KEY") };
        return new Response("Preparing", { status: 202 });
      }),
    });
    expect(await client.download()).toEqual({ kind: "preparing" });
    expect(seen).toEqual({ url: "https://api.drop.privacy.ca.gov/sandbox/data/download", key: "k" });
  });

  it("uses a custom base URL when given", async () => {
    let seenUrl = "";
    const client = new DropClient({
      apiKey: "k",
      baseUrl: "http://127.0.0.1:4010/",
      fetch: respond((url) => {
        seenUrl = url;
        return new Response("No data", { status: 200 });
      }),
    });
    await client.download();
    expect(seenUrl).toBe("http://127.0.0.1:4010/data/download");
  });

  it("retries after 429", async () => {
    let calls = 0;
    const client = new DropClient({
      apiKey: "k",
      sleep: async () => {},
      fetch: respond(() =>
        ++calls === 1 ? new Response("", { status: 429 }) : new Response("No data", { status: 200 }),
      ),
    });
    expect(await client.download()).toEqual({ kind: "no-data" });
    expect(calls).toBe(2);
  });

  it("treats a 200 JSON message as no new data, and reads Retry-After on 202", async () => {
    const noData = new DropClient({
      apiKey: "k",
      fetch: respond(() =>
        Response.json({ message: "No new consumer request data or removed identifiers are available." }),
      ),
    });
    expect(await noData.download()).toEqual({ kind: "no-data" });

    const preparing = new DropClient({
      apiKey: "k",
      fetch: respond(() => Response.json({ message: "Being created" }, { status: 202, headers: { "Retry-After": "60" } })),
    });
    expect(await preparing.download()).toEqual({ kind: "preparing", retryAfterSeconds: 60 });
  });

  it("waits for Retry-After on 429", async () => {
    const waits: number[] = [];
    let calls = 0;
    const client = new DropClient({
      apiKey: "k",
      sleep: async (ms) => void waits.push(ms),
      fetch: respond(() =>
        ++calls === 1
          ? new Response("", { status: 429, headers: { "Retry-After": "7" } })
          : Response.json({ message: "nothing new" }),
      ),
    });
    await client.download();
    expect(waits).toEqual([7000]);
  });

  it("returns the rejected files when an upload gets 400", async () => {
    const body = {
      message: "No files were accepted",
      acceptedCount: 0,
      rejectedCount: 1,
      accepted: [],
      rejected: [{ fileName: "a.csv", message: "Invalid CSV header. Expected: Id,Status." }],
    };
    const client = new DropClient({ apiKey: "k", fetch: respond(() => Response.json(body, { status: 400 })) });
    expect(await client.upload([{ name: "a.csv", content: "x" }])).toEqual(body);
  });

  it("puts the API's message in the error", async () => {
    const client = new DropClient({
      apiKey: "k",
      fetch: respond(() => Response.json({ message: "Complete the current batch." }, { status: 409 })),
    });
    await expect(client.download()).rejects.toThrow("DROP API returned 409: Complete the current batch.");
  });

  it("throws DropApiError on other statuses", async () => {
    const client = new DropClient({ apiKey: "k", fetch: respond(() => new Response("nope", { status: 403 })) });
    await expect(client.download()).rejects.toBeInstanceOf(DropApiError);
    await expect(client.upload([{ name: "a.csv", content: "Id,Status\n" }])).rejects.toBeInstanceOf(DropApiError);
  });
});

describe("deadlines", () => {
  it("45 days before AB 883, 30 after", () => {
    const now = new Date("2026-12-03T00:00:00Z");
    expect(deadlineStatus(new Date("2026-11-01T00:00:00Z"), false, now).daysLeft).toBe(13);
    const jan = new Date("2027-01-10T00:00:00Z");
    expect(deadlineStatus(jan, false, jan).daysLeft).toBe(30);
  });
  it("levels", () => {
    const downloaded = new Date("2026-10-01T00:00:00Z");
    const at = (iso: string) => deadlineStatus(downloaded, true, new Date(iso)).level;
    expect(at("2026-10-02T00:00:00Z")).toBe("ok");
    expect(at("2026-11-08T00:00:00Z")).toBe("warn");
    expect(at("2026-11-14T00:00:00Z")).toBe("urgent");
    expect(at("2026-11-20T00:00:00Z")).toBe("overdue");
    expect(deadlineStatus(null, false).level).toBe("overdue");
  });
});

describe("batch ids", () => {
  it("round-trip through the download time", () => {
    const at = new Date("2026-12-03T17:04:05.678Z");
    expect(newBatchId(at)).toBe("2026-12-03T17-04-05-678Z");
    expect(batchIdToDate(newBatchId(at))).toEqual(at);
    expect(() => batchIdToDate("nope")).toThrow();
  });
});

describe("audit log", () => {
  it("chains entries across instances and detects tampering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dropnow-"));
    const path = join(dir, "audit.jsonl");
    expect(await verifyAuditLog(path)).toEqual({ ok: true, entries: 0 });

    await new AuditLog(path).write("a", { n: 1 });
    const log = new AuditLog(path);
    await log.write("b", { n: 2 });
    await log.write("c", { n: 3 });
    expect(await verifyAuditLog(path)).toEqual({ ok: true, entries: 3 });

    const lines = (await readFile(path, "utf8")).split("\n");
    lines[1] = lines[1]!.replace('"n":2', '"n":9');
    await writeFile(path, lines.join("\n"));
    expect(await verifyAuditLog(path)).toMatchObject({ ok: false, badLine: 3 });
  });
});
