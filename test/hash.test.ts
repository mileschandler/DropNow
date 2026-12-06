/**
 * Most hashing and standardization cases live in spec/vectors/ and run in
 * conformance.test.ts. This file keeps the TypeScript-only cases: Date objects.
 */
import { describe, expect, it } from "vitest";
import { normalizeDob } from "../src/normalize/index.js";

describe("dob from a Date object", () => {
  it("reads the UTC calendar date", () => {
    expect(normalizeDob(new Date(Date.UTC(1985, 6, 4)))).toBe("19850704");
  });
  it("rejects an invalid Date", () => {
    expect(normalizeDob(new Date(NaN))).toBeNull();
  });
});
