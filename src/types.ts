/** DROP list codes, as used in download/upload file names. */
export const LIST_TYPES = ["NDZ", "Email", "Phone", "MAID", "NameVIN", "CTVID"] as const;
export type ListType = (typeof LIST_TYPES)[number];

export function isListType(v: string): v is ListType {
  return (LIST_TYPES as readonly string[]).includes(v);
}

/** Response status codes accepted by DROP (0 and 1 are unused). */
export const Status = {
  Exempted: 2,
  Deleted: 3,
  OptedOut: 4,
  NotFound: 5,
} as const;
export type StatusCode = (typeof Status)[keyof typeof Status];

/** One row of a downloaded deletion list. */
export interface WorkItem {
  /** 12-char Base62 id, case-sensitive. Unique per consumer request, not per identifier. */
  id: string;
  /** SHA-256 Base64 of the standardized identifier (or composite). */
  hash: string;
  list: ListType;
}

export interface Batch {
  /** Folder name under the state dir; encodes the download time (see `newBatchId`). */
  batchId: string;
  downloadedAt: string;
  items: WorkItem[];
  /** Rows from "removed identifiers" files. Responding to these is optional. */
  removed: WorkItem[];
}

/** Raw identifier fields from a broker's record, before standardization. */
export interface RawIdentifiers {
  firstName?: string | null;
  lastName?: string | null;
  /** A string (YYYY-MM-DD, YYYYMMDD or MM/DD/YYYY) or a Date read by its UTC parts. */
  dob?: string | Date | null;
  zip?: string | null;
  email?: string | null;
  phone?: string | null;
  maid?: string | null;
  vin?: string | null;
  ctvid?: string | null;
}

/** The decision for a single work item after matching and policy. */
export interface Outcome {
  id: string;
  list: ListType;
  status: StatusCode;
  /** Broker-side consumer keys the item matched. */
  consumerKeys: string[];
}
