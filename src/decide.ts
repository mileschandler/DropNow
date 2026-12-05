import type { Store } from "./stores/types.js";
import { Status, type Outcome, type WorkItem } from "./types.js";

/**
 * Turn match results into DROP outcomes:
 *  - no match            -> 5 Not found
 *  - one consumer        -> 3 Deleted, or 2 Exempted if the store says so
 *  - several consumers   -> 4 Opted out (all of them)
 */
export async function decideOutcomes(
  items: WorkItem[],
  matches: Map<string, Set<string>>,
  store: Pick<Store, "isExempt">,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const item of items) {
    const consumerKeys = [...(matches.get(item.id) ?? [])];
    let status: Outcome["status"];
    if (consumerKeys.length === 0) status = Status.NotFound;
    else if (consumerKeys.length > 1) status = Status.OptedOut;
    else status = (await store.isExempt?.(consumerKeys[0]!)) ? Status.Exempted : Status.Deleted;
    outcomes.push({ id: item.id, list: item.list, status, consumerKeys });
  }
  return outcomes;
}

export interface Action {
  action: "delete" | "opt_out";
  consumerKey: string;
  /** The first work item that caused this action, for the audit log. */
  workItemId: string;
}

/**
 * The store changes a set of outcomes calls for: one action per consumer.
 * A consumer who is being deleted is not also opted out.
 */
export function planActions(outcomes: Outcome[]): Action[] {
  const deletes = new Map<string, string>();
  const optOuts = new Map<string, string>();
  for (const o of outcomes) {
    const target = o.status === Status.Deleted ? deletes : o.status === Status.OptedOut ? optOuts : null;
    if (!target) continue;
    for (const key of o.consumerKeys) if (!target.has(key)) target.set(key, o.id);
  }
  const actions: Action[] = [];
  for (const [consumerKey, workItemId] of deletes) actions.push({ action: "delete", consumerKey, workItemId });
  for (const [consumerKey, workItemId] of optOuts) {
    if (!deletes.has(consumerKey)) actions.push({ action: "opt_out", consumerKey, workItemId });
  }
  return actions;
}
