// Re-keying: making every stored item key agree with the current match-key rules (NORMALIZE_VERSION
// in shared/normalize.ts) after the rules changed. One pure function, used by the server's rekey
// command and by the export reader, so a stored household and an old backup get the same answer.
//
// An item's key is always matchKey(name), so it is recomputed from the name. An extra key (the key
// of an item that was combined away) has no name left, so the OLD key is passed through matchKey;
// the rules only ever merge spellings, so that lands where the name would have.
//
// Nothing here is written anywhere. The caller writes the changed rows only when the answer is ok,
// so a failure changes nothing. Errors carry item IDs only, never names or keys (see invariants.ts).

import { sortedUnique } from "./items.ts";
import type { ItemRow } from "./model.ts";
import { matchKey } from "./normalize.ts";

export type RekeyResult =
  | { ok: true; changed: ItemRow[]; checked: number }
  /** Two or more items now claim one key. `items` holds every item involved. */
  | { ok: false; error: "collision"; items: string[] }
  /** A name no longer yields a key. */
  | { ok: false; error: "empty-key"; items: string[] };

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((entry, i) => entry === b[i]);

/**
 * The items whose key or extra keys differ under the current rules, with the new values. The input
 * rows are not modified. The result does not depend on the order of `items`.
 */
export function rekeyItems(items: readonly ItemRow[]): RekeyResult {
  const empty = items.filter((item) => matchKey(item.name) === "").map((item) => item.id);
  if (empty.length > 0)
    return { ok: false, error: "empty-key", items: [...new Set(empty)].sort(byText) };

  const next = items.map((item) => {
    const key = matchKey(item.name);
    // An old extra key that no longer means anything (it re-keys to nothing) is dropped.
    const extraKeys = sortedUnique(
      item.extraKeys.map(matchKey).filter((extra) => extra !== "" && extra !== key),
    );
    return { item, key, extraKeys };
  });

  const owners = new Map<string, Set<string>>();
  for (const { item, key, extraKeys } of next) {
    for (const claimed of [key, ...extraKeys]) {
      const owner = owners.get(claimed) ?? new Set<string>();
      owner.add(item.id);
      owners.set(claimed, owner);
    }
  }
  const clashing = new Set<string>();
  for (const owner of owners.values()) {
    if (owner.size > 1) for (const id of owner) clashing.add(id);
  }
  if (clashing.size > 0)
    return { ok: false, error: "collision", items: [...clashing].sort(byText) };

  const changed = next
    .filter(({ item, key, extraKeys }) => key !== item.key || !sameList(extraKeys, item.extraKeys))
    .map(({ item, key, extraKeys }): ItemRow => ({ ...item, key, extraKeys }))
    .sort((a, b) => byText(a.id, b.id));
  return { ok: true, changed, checked: items.length };
}
