/**
 * Runs the language-neutral vectors in spec/vectors/. Every DropNow SDK, in any
 * language, must pass the same files (spec/SDK.md, "Conformance").
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deadlineStatus } from "../src/deadlines.js";
import { decideOutcomes, planActions } from "../src/decide.js";
import { responseCsv, uploadFileName } from "../src/drop/files.js";
import { hashForList } from "../src/hash.js";
import {
  normalizeCtvid,
  normalizeDob,
  normalizeEmail,
  normalizeMaid,
  normalizeName,
  normalizePhone,
  normalizeVin,
  normalizeZip,
} from "../src/normalize/index.js";
import { hasUnmappedChars } from "../src/normalize/transliteration.js";
import type { ListType, Outcome, RawIdentifiers, StatusCode, WorkItem } from "../src/types.js";

const vectors = (name: string): any => JSON.parse(readFileSync(join(import.meta.dirname, "..", "spec", "vectors", name), "utf8"));
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");

const NORMALIZERS: Record<string, (v: string | null) => string | null> = {
  name: normalizeName,
  dob: normalizeDob,
  zip: normalizeZip,
  email: normalizeEmail,
  phone: normalizePhone,
  vin: normalizeVin,
  maid: normalizeMaid,
  ctvid: normalizeCtvid,
};

describe("hashing.json", () => {
  const { cases } = vectors("hashing.json") as {
    cases: { list: ListType; identifiers: RawIdentifiers; hash: string | null; note?: string }[];
  };
  it.each(cases.map((c) => [c.note ?? `${c.list} ${JSON.stringify(c.identifiers)}`, c] as const))("%s", (_, c) => {
    expect(hashForList(c.list, c.identifiers)).toBe(c.hash);
  });
});

describe("normalize.json", () => {
  const data = vectors("normalize.json") as {
    cases: { field: string; input: string | null; output: string | null; hash?: string }[];
    unmappedNames: { cases: [string, boolean][] };
  };
  it.each(data.cases.map((c) => [`${c.field} ${JSON.stringify(c.input)}`, c] as const))("%s", (_, c) => {
    expect(NORMALIZERS[c.field]!(c.input)).toBe(c.output);
    if (c.hash) expect(sha(c.output!)).toBe(c.hash);
  });
  it.each(data.unmappedNames.cases)("unmapped name %s", (name, expected) => {
    expect(hasUnmappedChars(name)).toBe(expected);
  });
});

describe("decisions.json", () => {
  const { cases } = vectors("decisions.json") as {
    cases: {
      note: string;
      items: Omit<WorkItem, "hash">[];
      matches: Record<string, string[]>;
      exempt: string[];
      outcomes: { id: string; status: StatusCode; consumerKeys: string[] }[];
      actions: unknown[];
    }[];
  };
  it.each(cases.map((c) => [c.note, c] as const))("%s", async (_, c) => {
    const items = c.items.map((i) => ({ ...i, hash: "" }));
    const matches = new Map(Object.entries(c.matches).map(([id, keys]) => [id, new Set(keys)]));
    const outcomes = await decideOutcomes(items, matches, { isExempt: async (k) => c.exempt.includes(k) });
    expect(outcomes.map(({ id, status, consumerKeys }) => ({ id, status, consumerKeys }))).toEqual(c.outcomes);
    expect(planActions(outcomes as Outcome[])).toEqual(c.actions);
  });
});

describe("deadlines.json", () => {
  const { cases } = vectors("deadlines.json") as {
    cases: {
      lastDownloadAt: string | null;
      fullyReported: boolean;
      now: string;
      nextDownloadDue: string;
      responsesDue: string | null;
      daysLeft: number;
      level: string;
    }[];
  };
  it.each(cases.map((c) => [`${c.lastDownloadAt} at ${c.now}`, c] as const))("%s", (_, c) => {
    const s = deadlineStatus(c.lastDownloadAt ? new Date(c.lastDownloadAt) : null, c.fullyReported, new Date(c.now));
    expect({
      nextDownloadDue: s.nextDownloadDue.toISOString(),
      responsesDue: s.responsesDue?.toISOString() ?? null,
      daysLeft: s.daysLeft,
      level: s.level,
    }).toEqual({ nextDownloadDue: c.nextDownloadDue, responsesDue: c.responsesDue, daysLeft: c.daysLeft, level: c.level });
  });
});

describe("files.json", () => {
  const data = vectors("files.json") as {
    uploadFileNames: { date: string; dataBrokerId: string; list: ListType; suffix: string | null; name: string }[];
    responseCsv: { outcomes: { id: string; status: StatusCode }[]; csv: string }[];
  };
  it.each(data.uploadFileNames.map((c) => [c.name, c] as const))("upload name %s", (_, c) => {
    expect(uploadFileName({ date: new Date(c.date), dataBrokerId: c.dataBrokerId, list: c.list, suffix: c.suffix ?? undefined })).toBe(c.name);
  });
  it.each(data.responseCsv.map((c, i) => [i, c] as const))("response csv %s", (_, c) => {
    expect(responseCsv(c.outcomes)).toBe(c.csv);
  });
});
