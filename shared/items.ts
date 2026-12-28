// Item rules: creation by typed name, match keys, rename, combine, "don't
// suggest" and pointer resolution. (Stores and an item's store: store-rules.ts.)
//
// Pointers are resolved when an item is READ, and adds keep the item ID the
// phone named. Rewriting the adds of a combined-away item would make the
// reducer find every add of that item (a scan of the add table) and would make
// stored adds depend on arrival order (an add that arrives before a combine
// would be stored under the source, one after it under the survivor). Reading
// through a pointer is one lookup because pointers always lead directly to a
// live item. Imported purchases and the views resolve the same way.
//
// Outcomes that depend on the server's arrival order (everything else does not):
//  1. Both phones propose the same key: the first to arrive is the item, the
//     second proposed ID becomes a pointer to it (and its name is not used).
//  2. A rename meets an item of that name: rename first, the other phone's
//     proposal becomes a pointer to the renamed item; proposal first, the
//     rename is "not applied" and names the owner.
//  3. Opposite combines X->Y and Y->X: the first to arrive wins, the second
//     resolves to itself and does nothing.
//  4. A rename and a combine of the same item: renamed first, the new key
//     moves to the survivor with the combine and the survivor keeps its name;
//     combined first, the rename lands on the survivor if later than its name
//     stamp and replaces the survivor's name and key.
//  5. Two combines of one source into different targets (X->Y, X->Z): the
//     first to arrive moves X into its target, and the second then combines
//     that survivor into the other target, so the final survivor differs
//     (all three are one item either way).

import type { ItemRow, PointerRow } from "./model.ts";
import { matchKey, validateLengths } from "./normalize.ts";
import type { AddOp, CombineOp, DontSuggestOp, RenameOp } from "./ops.ts";
import { type ApplyResult, fail, isString, type RowRef, result } from "./result.ts";
import type { Store } from "./store.ts";
import { replaceControlCharacters } from "./value-rules.ts";

/** Longest chain followed before giving up. Chains are direct, so this only guards bad data. */
const MAX_HOPS = 32;

/** All match keys an item owns. */
export function itemKeys(item: ItemRow): string[] {
  return [item.key, ...item.extraKeys];
}

/**
 * The ID that `id` stands for after following pointers, with the lookups
 * passed in so views can use it over plain maps. Returns `id` itself when it
 * is not a pointer. A loop (impossible by construction) yields undefined.
 */
export function resolveId(
  id: string,
  pointerTarget: (id: string) => string | undefined,
): string | undefined {
  const seen = new Set<string>();
  let current = id;
  for (let hops = 0; hops <= MAX_HOPS; hops++) {
    const next = pointerTarget(current);
    if (next === undefined) return current;
    if (seen.has(current)) return undefined;
    seen.add(current);
    current = next;
  }
  return undefined;
}

/** The live item an ID stands for, or undefined when the ID is unknown. */
export function resolveItem(store: Store, id: string): ItemRow | undefined {
  const resolved = resolveId(id, (pid) => store.getPointer(pid)?.target);
  return resolved === undefined ? undefined : store.getItem(resolved);
}

/** Collapse runs of whitespace and trim, as parseEntry does for typed text. */
export function cleanName(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function checkName(value: unknown): { name: string; key: string } {
  if (typeof value !== "string") fail("name must be a string");
  if (!validateLengths(value).ok) fail("name is empty or too long");
  // Control characters (pasted text can carry them) become spaces, which cleanName then collapses.
  const name = cleanName(replaceControlCharacters(value));
  const key = matchKey(name);
  if (key === "") fail("name has no letters or digits to match on");
  return { name, key };
}

/** Sorted, no duplicates: the order extra keys are always stored in. */
export function sortedUnique(keys: string[]): string[] {
  return [...new Set(keys)].sort();
}

/** The shape checks for an add that carries a name. Run before any write. */
export function checkProposal(op: AddOp): { name: string; key: string } | null {
  if (op.name === undefined) return null;
  return checkName(op.name);
}

/**
 * Typed text with a proposed item ID. Called after the add row is known to be
 * new. Creates the item, or turns the proposed ID into a pointer to the item
 * that already owns the key. Throws if the ID already belongs to a different item.
 * Writes nothing before it has decided to accept the proposal.
 */
export function routeProposal(
  store: Store,
  op: AddOp,
  proposal: { name: string; key: string },
  changed: RowRef[],
): void {
  const { name, key } = proposal;
  const id = op.itemId;
  const existing = resolveItem(store, id);
  if (existing !== undefined) {
    // The ID is already known (an item, or a pointer to one): fine if it is the same name.
    if (!itemKeys(existing).includes(key)) fail("proposed item ID belongs to a different item");
    return;
  }
  if (store.getPointer(id) !== undefined) fail("proposed item ID leads nowhere");
  const ownerId = store.getKeyOwner(key);
  if (ownerId !== undefined) {
    store.putPointer({ id, target: ownerId });
    changed.push({ table: "pointer", id });
    return;
  }
  store.putItem({
    id,
    name,
    nameStamp: op.stamp,
    key,
    extraKeys: [],
    dontSuggest: false,
    dontSuggestStamp: "",
    // The store is only ever set by the add that creates the item (it was checked by applyAdd).
    ...(op.storeId === undefined ? {} : { storeId: op.storeId, storeStamp: op.stamp }),
  });
  changed.push({ table: "item", id });
}

export function applyRename(store: Store, op: RenameOp): ApplyResult {
  if (!isString(op.itemId)) fail("itemId is required");
  const { name, key } = checkName(op.name);
  const item = resolveItem(store, op.itemId);
  if (item === undefined) return result([]);
  // Last writer wins on the name, strictly later replaces.
  if (!(op.stamp > item.nameStamp)) return result([]);
  const ownerId = store.getKeyOwner(key);
  if (ownerId !== undefined && ownerId !== item.id) {
    return { outcome: "not-applied", changed: [], reason: "name-taken", ownerItemId: ownerId };
  }
  const next: ItemRow = {
    ...item,
    name,
    nameStamp: op.stamp,
    key,
    // A key the item already owned through a combine becomes its name's key.
    extraKeys: item.extraKeys.filter((extra) => extra !== key),
  };
  store.putItem(next);
  return result([{ table: "item", id: item.id }]);
}

export function applyCombine(store: Store, op: CombineOp): ApplyResult {
  if (!isString(op.sourceId)) fail("sourceId is required");
  if (!isString(op.targetId)) fail("targetId is required");
  const source = resolveItem(store, op.sourceId);
  const target = resolveItem(store, op.targetId);
  if (source === undefined || target === undefined || source.id === target.id) return result([]);

  // The survivor keeps its name and takes the source's keys. The "don't suggest"
  // flag is last-writer-wins across both, so a toggle aimed at the source
  // before or after the combine gives the same flag.
  const takeFlag = source.dontSuggestStamp > target.dontSuggestStamp;
  // The store works the same way (a missing stamp compares as ""): unset loses to set, and if
  // neither has one the survivor has none.
  const sourceStoreStamp = source.storeStamp ?? "";
  const takeStore =
    source.storeId !== undefined &&
    sourceStoreStamp !== "" &&
    sourceStoreStamp > (target.storeStamp ?? "");
  const moved = itemKeys(source);
  const merged: ItemRow = {
    ...target,
    extraKeys: sortedUnique([...target.extraKeys, ...moved].filter((k) => k !== target.key)),
    dontSuggest: takeFlag ? source.dontSuggest : target.dontSuggest,
    dontSuggestStamp: takeFlag ? source.dontSuggestStamp : target.dontSuggestStamp,
    ...(takeStore ? { storeId: source.storeId, storeStamp: sourceStoreStamp } : {}),
  };
  // Order matters: put the survivor first so it claims the source's keys (a put
  // wins the index entry), then remove the source, which drops only keys it
  // still owns, so none of the moved keys is lost.
  store.putItem(merged);
  store.removeItem(source.id);
  const sourcePointer: PointerRow = { id: source.id, target: target.id };
  store.putPointer(sourcePointer);

  // Pointers that led to the source now lead directly to the survivor.
  const repointed = store.pointersTo(source.id).sort();
  for (const id of repointed) store.putPointer({ id, target: target.id });

  const changed: RowRef[] = [
    { table: "item", id: target.id },
    { table: "pointer", id: source.id },
  ];
  for (const id of repointed) changed.push({ table: "pointer", id });
  return result(changed);
}

export function applyDontSuggest(store: Store, op: DontSuggestOp): ApplyResult {
  if (!isString(op.itemId)) fail("itemId is required");
  if (typeof op.value !== "boolean") fail("value must be a boolean");
  const item = resolveItem(store, op.itemId);
  if (item === undefined) return result([]);
  if (!(op.stamp > item.dontSuggestStamp)) return result([]);
  const next: ItemRow = { ...item, dontSuggest: op.value, dontSuggestStamp: op.stamp };
  store.putItem(next);
  return result([{ table: "item", id: item.id }]);
}
