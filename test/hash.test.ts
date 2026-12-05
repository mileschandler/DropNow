import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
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

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");

// Test vectors published in CalPrivacy DROP technical docs v1.3.0 ("Working with data").
describe("official DROP test vectors", () => {
  it("Email", () => {
    expect(hashForList("Email", { email: "anna.smith@domain.com" })).toBe(
      "KA18MT/ph6IHYjzT9zwETySDQyvSh87YuoSBpOQtkhE=",
    );
  });
  it("Phone", () => {
    expect(hashForList("Phone", { phone: "+1(415)555-9317" })).toBe(
      "vGM7y5n+hBXRSEAklhHDPCbysyNgYTmXdMcagGUOY8E=",
    );
  });
  it("MAID", () => {
    expect(hashForList("MAID", { maid: "a3f1c2d4-5678-90ab-cdef-1234567890ab" })).toBe(
      "250KY6lOgzYUB3EHrkbDCE2kMEZQE69SF38muhoDudI=",
    );
  });
  it("NDZ composite", () => {
    expect(
      hashForList("NDZ", { firstName: "Danielle", lastName: "Johnson", dob: "1985-07-04", zip: "91790" }),
    ).toBe("PQOfn1RffEKmqMmNAzDKKaoZCwxWbQZkQzPWmQo9REA=");
  });
  it("NameVIN composite", () => {
    expect(hashForList("NameVIN", { firstName: "Eve", lastName: "Genesis", vin: "1HGCM82633A004352" })).toBe(
      "rtnDuXIe63jXYQQXW5r07GJ7lSsrib8+46QuKFwkOmk=",
    );
  });
});

// Single-name vectors from the same docs: input -> standardized -> hash.
describe("official name vectors", () => {
  it.each([
    ["Juan Pablo", "juanpablo", "91hIbrbzNeqHs3o81O5yNrXUj7wDd2shvZ6THKi9qz8="],
    ["Martinez", "martinez", "2wRPGbwBNxhShjRczx8GfS2c4cjvs4NJskeWloUNtp8="],
    ["María José", "mariajose", "3VsywV/Fa+hXC9SFqmuszWhThL0Dyf6UelEDdsxJeKY="],
    ["O'Connor", "oconnor", "eg+/30DL65dCm9uI9RLOzSfw1Et+V5hqtXhCO7YZNqw="],
    ["דוד", "דוד", "m4LFnWfqjtywvdjHlgqUPu5+lb3ol9jttbjwG591/JE="],
    ["张", "张", "9WoEn8wj8ev84f3WTLJPQFW8UZrPLpEK451DCDoc7PY="],
  ])("%s", (input, standardized, hash) => {
    expect(normalizeName(input)).toBe(standardized);
    expect(sha(standardized)).toBe(hash);
  });
  it("date of birth", () => {
    expect(sha(normalizeDob("1776-07-04")!)).toBe("skXYXxBER6HQTZ3rXSZH1wVGLQ054mS5rbR/bwvzy4I=");
  });
});

describe("hashForList", () => {
  it("returns null when a value is missing or invalid", () => {
    expect(hashForList("Email", {})).toBeNull();
    expect(hashForList("MAID", { maid: "abc" })).toBeNull();
    expect(hashForList("NDZ", { firstName: "A", lastName: "B", dob: "1985-07-04" })).toBeNull();
    expect(hashForList("NameVIN", { firstName: "A", lastName: "B", vin: " " })).toBeNull();
  });
  it("gives the same hash for differently formatted input", () => {
    const a = hashForList("NDZ", { firstName: "Danielle", lastName: "Johnson", dob: "1985-07-04", zip: "91790" });
    const b = hashForList("NDZ", { firstName: " DANIELLE ", lastName: "johnson", dob: "7/4/1985", zip: "91790-1234" });
    expect(b).toBe(a);
  });
});

describe("normalization rules", () => {
  it("names: compound, accents, punctuation", () => {
    expect(normalizeName("Juan Pablo")).toBe("juanpablo");
    expect(normalizeName("O'Brien-Smith")).toBe("obriensmith");
    expect(normalizeName("Åsa Öberg")).toBe("asaoberg");
    expect(normalizeName("Muñoz")).toBe("munoz");
    expect(normalizeName("José")).toBe("jose"); // decomposed accent
    expect(normalizeName("Zoe​")).toBe("zoe"); // zero-width space
    expect(normalizeName("  ")).toBeNull();
    expect(normalizeName(null)).toBeNull();
  });
  it("names: CJK is not transliterated or decomposed", () => {
    expect(normalizeName("김 민준")).toBe("김민준");
  });
  it("names: DROP character mapping for Greek, Cyrillic and special Latin", () => {
    expect(normalizeName("Иван")).toBe("ivan");
    expect(normalizeName("Ёлкин")).toBe("yolkin");
    expect(normalizeName("Щербаков")).toBe("shcherbakov");
    expect(normalizeName("Игорь")).toBe("igor"); // soft sign is removed
    expect(normalizeName("Γιώργος")).toBe("giorgos");
    expect(normalizeName("Θεοδώρα")).toBe("theodora");
    expect(normalizeName("Straße")).toBe("strasse");
    expect(normalizeName("Łukasz")).toBe("lukasz");
    expect(normalizeName("Søren")).toBe("soren");
    expect(normalizeName("Þór")).toBe("thor");
    expect(normalizeName("Æsa")).toBe("aesa");
  });
  it("flags Greek or Cyrillic letters the mapping does not list", () => {
    expect(hasUnmappedChars("Иван")).toBe(false);
    expect(hasUnmappedChars("Straße")).toBe(false);
    expect(hasUnmappedChars("Muñoz")).toBe(false);
    expect(hasUnmappedChars("Ἀλέξης")).toBe(true); // polytonic alpha
  });
  it("dob formats", () => {
    expect(normalizeDob("1985-07-04")).toBe("19850704");
    expect(normalizeDob("19850704")).toBe("19850704");
    expect(normalizeDob("1985-07-04T00:00:00Z")).toBe("19850704");
    expect(normalizeDob("7/4/1985")).toBe("19850704");
    expect(normalizeDob(new Date(Date.UTC(1985, 6, 4)))).toBe("19850704");
  });
  it("dob rejects impossible or unparseable dates", () => {
    expect(normalizeDob("1985-02-30")).toBeNull();
    expect(normalizeDob("1985-13-01")).toBeNull();
    expect(normalizeDob("not a date")).toBeNull();
    expect(normalizeDob(new Date(NaN))).toBeNull();
  });
  it("zip", () => {
    expect(normalizeZip(" 91790-1234 ")).toBe("91790");
    expect(normalizeZip("91790+1234")).toBe("91790");
    expect(normalizeZip("91790–1234")).toBe("91790"); // en dash
    expect(normalizeZip("02134")).toBe("2134");
    expect(normalizeZip("00000")).toBe("0");
    expect(normalizeZip("K1A 0B1")).toBe("k1a0b");
    expect(normalizeZip("-")).toBeNull();
  });
  it("email keeps dots and plus", () => {
    expect(normalizeEmail(" Anna.Smith+x@Domain.com ")).toBe("anna.smith+x@domain.com");
  });
  it("phone strips extension and keeps last 10", () => {
    expect(normalizePhone("+1 (415) 555-9317 ext. 22")).toBe("4155559317");
    expect(normalizePhone("415.555.9317 x9")).toBe("4155559317");
    expect(normalizePhone("555-9317")).toBe("5559317");
    expect(normalizePhone("n/a")).toBeNull();
  });
  it("vin, maid, ctvid", () => {
    expect(normalizeVin(" 1HG-CM82633 A004352 ")).toBe("1hgcm82633a004352");
    expect(normalizeVin("1HGCM82633A00435_2")).toBeNull(); // other punctuation is invalid
    expect(normalizeVin("AB12")).toBeNull(); // shorter than 5
    expect(normalizeVin("1HGCM82633A0043521")).toBeNull(); // longer than 17
    expect(normalizeMaid("A3F1C2D4-5678-90AB-CDEF-1234567890AB")).toBe("a3f1c2d4567890abcdef1234567890ab");
    expect(normalizeMaid("abc")).toBeNull();
    expect(normalizeCtvid("Roku:AB-12")).toBe("rokuab12");
    expect(normalizeCtvid("AB-12")).toBeNull(); // shorter than 8
  });
});
