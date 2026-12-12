import { parse } from "csv-parse/sync";
import { strFromU8, unzipSync } from "fflate";
import { isListType, type ListType, type Outcome, type WorkItem } from "../types.js";

const ID_RE = /^[0-9A-Za-z]{12}$/;
/** SHA-256 in Base64: 43 characters plus one "=". */
const HASH_RE = /^[A-Za-z0-9+/]{43}=$/;
/** <YYYYMMDD>_<DataBrokerId>_<DataType>.csv */
const DOWNLOAD_NAME_RE = /^\d{8}_\d+_([A-Za-z]+)\.csv$/;

export interface ParsedDownload {
  items: WorkItem[];
  /** Rows from "removed identifiers" files (columns Id,Hash,List). */
  removed: WorkItem[];
  /** Anything that was skipped. Skipped work items block the next batch, so surface these. */
  warnings: string[];
}

/** Parse the ZIP returned by GET /data/download. */
export function parseDownloadZip(bytes: Uint8Array): ParsedDownload {
  const out: ParsedDownload = { items: [], removed: [], warnings: [] };

  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    const name = path.split("/").pop() ?? "";
    if (name === "") continue; // directory entry
    if (!name.toLowerCase().endsWith(".csv")) {
      out.warnings.push(`${path}: not a CSV file, ignored`);
      continue;
    }

    const rows = parse(strFromU8(data), {
      bom: true,
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
    }) as Record<string, string>[];

    // Deletion lists take their list type from the file name. The Removed file
    // (<date>_<broker>_Removed.csv, columns Id,Hash,List) carries it per row.
    const listFromName = name.match(DOWNLOAD_NAME_RE)?.[1];
    const isRemovedFile = listFromName === "Removed" || (rows[0] !== undefined && "List" in rows[0]);
    if (!isRemovedFile && (listFromName === undefined || !isListType(listFromName))) {
      out.warnings.push(`${name}: unknown list type in file name, ${rows.length} rows ignored`);
      continue;
    }

    let malformed = 0;
    for (const row of rows) {
      const id = row.Id ?? "";
      const hash = row.Hash ?? "";
      const list = isRemovedFile ? (row.List ?? "") : (listFromName as ListType);
      if (!ID_RE.test(id) || !HASH_RE.test(hash) || !isListType(list)) {
        malformed++;
        continue;
      }
      (isRemovedFile ? out.removed : out.items).push({ id, hash, list });
    }
    if (malformed > 0) out.warnings.push(`${name}: ${malformed} malformed rows skipped`);
  }
  return out;
}

export interface UploadNameParts {
  date: Date;
  /** 4 digits. */
  dataBrokerId: string;
  list: ListType;
  /** Up to 10 alphanumeric characters. DROP rejects duplicate file names. */
  suffix?: string;
}

/** <YYYYMMDD>_<DataBrokerId>_<DataType>[_<OptionalSuffix>].csv */
export function uploadFileName({ date, dataBrokerId, list, suffix }: UploadNameParts): string {
  if (!/^\d{4}$/.test(dataBrokerId)) throw new Error("DataBrokerId must be 4 digits");
  if (suffix !== undefined && !/^[A-Za-z0-9]{1,10}$/.test(suffix)) {
    throw new Error("Suffix must be 1-10 alphanumeric characters");
  }
  const yyyymmdd = date.toISOString().slice(0, 10).replaceAll("-", "");
  return `${yyyymmdd}_${dataBrokerId}_${list}${suffix ? `_${suffix}` : ""}.csv`;
}

/**
 * Response CSV. The header must be exactly "Id,Status", with LF line endings.
 * Ids are 12 alphanumeric characters and statuses are integers, so no field
 * ever needs quoting; an id that would is rejected rather than escaped.
 */
export function responseCsv(outcomes: Pick<Outcome, "id" | "status">[]): string {
  const lines = ["Id,Status"];
  for (const o of outcomes) {
    if (!ID_RE.test(o.id)) throw new Error(`Invalid work item id: ${JSON.stringify(o.id)}`);
    if (!Number.isInteger(o.status)) throw new Error(`Invalid status for ${o.id}: ${String(o.status)}`);
    lines.push(`${o.id},${o.status}`);
  }
  return lines.join("\n") + "\n";
}
