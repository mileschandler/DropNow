import { hashForList } from "./hash.js";
import { hasUnmappedChars } from "./normalize/transliteration.js";
import type { ConsumerRecord } from "./stores/types.js";
import { LIST_TYPES, type ListType, type WorkItem } from "./types.js";

export interface MatchResult {
  /** work item id -> distinct broker consumer keys whose identifier hash matched */
  matches: Map<string, Set<string>>;
  recordsScanned: number;
  /**
   * Records whose name has a Greek or Cyrillic letter that DROP's character
   * mapping does not list. Only counted when the batch has a name-based list.
   */
  unmappedNameRecords: number;
}

/**
 * Hash every broker record for each list present in the batch and look the
 * hash up in the batch. Memory is O(batch size), not O(broker records).
 */
export async function matchBatch(
  items: WorkItem[],
  records: AsyncIterable<ConsumerRecord>,
): Promise<MatchResult> {
  // (list, hash) -> work item ids. The same identifier can arrive under several ids.
  const index = new Map<string, string[]>();
  const listsInBatch = new Set<ListType>();
  for (const item of items) {
    const key = `${item.list}:${item.hash}`;
    const ids = index.get(key);
    if (ids) ids.push(item.id);
    else index.set(key, [item.id]);
    listsInBatch.add(item.list);
  }
  const lists = LIST_TYPES.filter((l) => listsInBatch.has(l));
  const usesNames = listsInBatch.has("NDZ") || listsInBatch.has("NameVIN");

  const matches = new Map<string, Set<string>>();
  let recordsScanned = 0;
  let unmappedNameRecords = 0;
  for await (const record of records) {
    recordsScanned++;
    const { firstName, lastName } = record.identifiers;
    if (usesNames && (hasUnmappedChars(firstName ?? "") || hasUnmappedChars(lastName ?? ""))) {
      unmappedNameRecords++;
    }
    for (const list of lists) {
      const hash = hashForList(list, record.identifiers);
      if (hash === null) continue;
      for (const id of index.get(`${list}:${hash}`) ?? []) {
        let keys = matches.get(id);
        if (!keys) matches.set(id, (keys = new Set()));
        keys.add(record.key);
      }
    }
  }
  return { matches, recordsScanned, unmappedNameRecords };
}
