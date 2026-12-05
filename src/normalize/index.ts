/**
 * Identifier standardization, following the "Standardization Rules" in the
 * official DROP Data Broker API spec (1.3.0) and technical docs. Each function returns the standardized string, or
 * null when the input is empty or cannot produce a valid value.
 */
import { transliterate } from "./transliteration.js";

const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/gu;
const LATIN_CHAR = /\p{Script=Latin}/u;
const COMBINING_MARK = /\p{M}/gu;
const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{Nd}]/gu;
/** Five digits, a hyphen or plus (including the Unicode variants DROP recognizes), four digits. */
const ZIP_PLUS_4 = /^(\d{5})[-+‐-—−＋]\d{4}$/;
/** "x123", "ext. 123", "extension 123" or "#123" at the end of a phone number. */
const PHONE_EXTENSION = /\s*(?:e?xt(?:ension)?\.?|x|#)\s*\d+\s*$/iu;

function emptyToNull(s: string): string | null {
  return s.length === 0 ? null : s;
}

/** Fold accented Latin letters to ASCII. Other scripts are left untouched. */
function foldLatin(s: string): string {
  let out = "";
  for (const ch of s) {
    out += LATIN_CHAR.test(ch) ? ch.normalize("NFD").replace(COMBINING_MARK, "") : ch;
  }
  return out;
}

/** First or last name. Compound names are joined ("Juan Pablo" -> "juanpablo"). */
export function normalizeName(input: string | null | undefined): string | null {
  if (input == null) return null;
  let s = input.normalize("NFKC").replace(CONTROL_OR_FORMAT, "");
  s = s.toLowerCase();
  s = transliterate(s);
  s = foldLatin(s);
  return emptyToNull(s.replace(NOT_LETTER_OR_DIGIT, ""));
}

function formatDate(y: number, m: number, d: number): string | null {
  if (y < 1000 || y > 9999) return null;
  // Round-trip through Date to reject impossible dates such as Feb 30.
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}${String(m).padStart(2, "0")}${String(d).padStart(2, "0")}`;
}

/**
 * Date of birth as YYYYMMDD. Accepts ISO-like strings (YYYY-MM-DD, YYYY/MM/DD,
 * YYYYMMDD, with an optional time part), US style MM/DD/YYYY, and Date objects.
 * A Date is read by its UTC parts, so pass strings when the source is a
 * calendar date without a time zone.
 */
export function normalizeDob(input: string | Date | null | undefined): string | null {
  if (input == null) return null;
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    return formatDate(input.getUTCFullYear(), input.getUTCMonth() + 1, input.getUTCDate());
  }
  const s = input.trim();
  const iso = s.match(/^(\d{4})[-/.]?(\d{2})[-/.]?(\d{2})(?:[T\s].*)?$/);
  if (iso) return formatDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (us) return formatDate(Number(us[3]), Number(us[1]), Number(us[2]));
  return null;
}

export function normalizeZip(input: string | null | undefined): string | null {
  if (input == null) return null;
  let s = input.trim();
  const plus4 = s.match(ZIP_PLUS_4);
  if (plus4) s = plus4[1]!;
  s = s.replace(NOT_LETTER_OR_DIGIT, "").toLowerCase();
  if (s.length === 0) return null;
  s = s.replace(/^0+/, "") || "0";
  return s.slice(0, 5);
}

/** Dots, plus signs and other characters are kept on purpose. */
export function normalizeEmail(input: string | null | undefined): string | null {
  if (input == null) return null;
  return emptyToNull(input.replace(/\s+/gu, "").toLowerCase());
}

/** Last 10 digits, after dropping any extension. */
export function normalizePhone(input: string | null | undefined): string | null {
  if (input == null) return null;
  const digits = input.replace(PHONE_EXTENSION, "").replace(/\D/gu, "");
  return emptyToNull(digits.slice(-10));
}

/**
 * Spaces and hyphens are removed; any other punctuation makes the value
 * invalid. The result must be 5 to 17 letters or digits.
 */
export function normalizeVin(input: string | null | undefined): string | null {
  if (input == null) return null;
  const s = input.trim();
  if (!/^[A-Za-z0-9 -]+$/.test(s)) return null;
  const vin = s.replace(/[ -]/g, "").toLowerCase();
  return vin.length >= 5 && vin.length <= 17 ? vin : null;
}

/** Returns null unless the result is exactly 32 hex characters. */
export function normalizeMaid(input: string | null | undefined): string | null {
  if (input == null) return null;
  const s = input.replace(/[^0-9A-Fa-f]/g, "").toLowerCase();
  return s.length === 32 ? s : null;
}

/** Letters and digits only; the result must be 8 to 32 characters. */
export function normalizeCtvid(input: string | null | undefined): string | null {
  if (input == null) return null;
  const id = input.replace(NOT_LETTER_OR_DIGIT, "").toLowerCase();
  return id.length >= 8 && id.length <= 32 ? id : null;
}
