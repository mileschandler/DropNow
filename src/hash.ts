import { createHash } from "node:crypto";
import {
  normalizeCtvid,
  normalizeDob,
  normalizeEmail,
  normalizeMaid,
  normalizeName,
  normalizePhone,
  normalizeVin,
  normalizeZip,
} from "./normalize/index.js";
import type { ListType, RawIdentifiers } from "./types.js";

/** SHA-256 over UTF-8 input, standard Base64 output (44 chars). */
export function sha256b64(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64");
}

/**
 * Composite lists: hash each part, concatenate the Base64 strings with no
 * separator, hash again. Returns null if any part is missing.
 */
function compositeHash(parts: (string | null)[]): string | null {
  const hashes: string[] = [];
  for (const part of parts) {
    if (part === null) return null;
    hashes.push(sha256b64(part));
  }
  return sha256b64(hashes.join(""));
}

function singleHash(value: string | null): string | null {
  return value === null ? null : sha256b64(value);
}

/**
 * Standardize and hash a record's identifiers for one DROP list.
 * Returns null when the record lacks a usable value for that list.
 */
export function hashForList(list: ListType, r: RawIdentifiers): string | null {
  switch (list) {
    case "Email":
      return singleHash(normalizeEmail(r.email));
    case "Phone":
      return singleHash(normalizePhone(r.phone));
    case "MAID":
      return singleHash(normalizeMaid(r.maid));
    case "CTVID":
      return singleHash(normalizeCtvid(r.ctvid));
    case "NDZ":
      return compositeHash([
        normalizeName(r.firstName),
        normalizeName(r.lastName),
        normalizeDob(r.dob),
        normalizeZip(r.zip),
      ]);
    case "NameVIN":
      return compositeHash([normalizeName(r.firstName), normalizeName(r.lastName), normalizeVin(r.vin)]);
  }
}
