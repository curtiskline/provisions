// The operations that touch stores: set-store, store-add, store-rename and store-remove.
//
// Stores follow the same rules as items. A name and an item's store are last-writer-wins on a
// stamp (strictly later replaces); a removal is the earliest stamp seen, so it never un-happens and
// does not depend on arrival order. Everything is validated before the first write.
//
// Outcomes that depend on arrival order (like a rename meeting a taken item name, see items.ts):
//  1. Two phones add or rename stores to the same name key: the first to arrive keeps it and the
//     other is "not applied" (store-name-taken).
//  2. A name freed by a removal and then taken: whichever arrives first decides.
//  3. The limits (MAX_LIVE_STORES, MAX_CUSTOM_STORE_ROWS) refuse whichever store-add arrives past
//     them. Renaming or removing a store never adds a live store, and a built-in store's row never
//     counts toward the row limit, so those are never refused for a limit.
// A rename of a store that has been removed is stored without a name-taken check, because a removed
// store is not live and its name is never shown. So remove-then-rename always stores the new name,
// while rename-then-remove can have the rename refused (name taken, while the store was still
// live) and the final row then keeps the old name. That is fine: the server applies operations in
// arrival order and is the only authority.

import { resolveItem } from "./items.ts";
import { MAX_CUSTOM_STORE_ROWS, MAX_LIVE_STORES } from "./limits.ts";
import type { ItemRow, StoreRow } from "./model.ts";
import type { SetStoreOp, StoreAddOp, StoreRemoveOp, StoreRenameOp } from "./ops.ts";
import { type ApplyResult, fail, isString, result } from "./result.ts";
import type { Store } from "./store.ts";
import {
  builtinStore,
  cleanStoreName,
  DEFAULT_STORE_ID,
  isBuiltinStoreId,
  liveStores,
  storeNameKey,
} from "./stores.ts";
import { isValidId } from "./value-rules.ts";

function checkStoreId(value: unknown, what: string): string {
  if (!isValidId(value)) fail(`${what} must be a plain ID`);
  return value;
}

function checkStoreName(value: unknown): string {
  const name = cleanStoreName(value);
  if (name === null) fail("store name is empty, too long or not text");
  return name;
}

export function applySetStore(store: Store, op: SetStoreOp): ApplyResult {
  if (!isString(op.itemId)) fail("itemId is required");
  const storeId = checkStoreId(op.storeId, "storeId");
  const item = resolveItem(store, op.itemId);
  if (item === undefined) return result([]);
  // Last writer wins, strictly later replaces. A missing stamp compares as "".
  if (!(op.stamp > (item.storeStamp ?? ""))) return result([]);
  const next: ItemRow = { ...item, storeId, storeStamp: op.stamp };
  store.putItem(next);
  return result([{ table: "item", id: item.id }]);
}

export function applyStoreAdd(store: Store, op: StoreAddOp): ApplyResult {
  const storeId = checkStoreId(op.storeId, "storeId");
  if (isBuiltinStoreId(storeId)) fail("a built-in store cannot be added");
  const name = checkStoreName(op.name);
  if (store.getStore(storeId) !== undefined) return result([]);
  const rows = store.listStores();
  const live = liveStores(rows);
  const key = storeNameKey(name);
  const owner = live.find((candidate) => candidate.nameKey === key);
  if (owner !== undefined) {
    return {
      outcome: "not-applied",
      changed: [],
      reason: "store-name-taken",
      ownerStoreId: owner.id,
    };
  }
  if (live.length >= MAX_LIVE_STORES) {
    return { outcome: "not-applied", changed: [], reason: "store-limit", limit: "live" };
  }
  if (rows.filter((row) => !isBuiltinStoreId(row.id)).length >= MAX_CUSTOM_STORE_ROWS) {
    return { outcome: "not-applied", changed: [], reason: "store-limit", limit: "rows" };
  }
  store.putStore({ id: storeId, name, nameStamp: op.stamp, removedStamp: null });
  return result([{ table: "store", id: storeId }]);
}

export function applyStoreRename(store: Store, op: StoreRenameOp): ApplyResult {
  const storeId = checkStoreId(op.storeId, "storeId");
  const name = checkStoreName(op.name);
  const stored = store.getStore(storeId);
  const builtin = builtinStore(storeId);
  // An unknown custom ID has nothing to rename. A built-in with no row is renamed from its constant.
  const current: StoreRow | undefined =
    stored ??
    (builtin === undefined
      ? undefined
      : { id: storeId, name: builtin.name, nameStamp: "", removedStamp: null });
  if (current === undefined) return result([]);
  if (!(op.stamp > current.nameStamp)) return result([]);
  if (current.removedStamp === null) {
    const rows = store.listStores();
    const key = storeNameKey(name);
    // Another store's name is taken; the store's own name, in any case, is not.
    const owner = liveStores(rows).find(
      (candidate) => candidate.id !== storeId && candidate.nameKey === key,
    );
    if (owner !== undefined) {
      return {
        outcome: "not-applied",
        changed: [],
        reason: "store-name-taken",
        ownerStoreId: owner.id,
      };
    }
  }
  store.putStore({ ...current, name, nameStamp: op.stamp });
  return result([{ table: "store", id: storeId }]);
}

export function applyStoreRemove(store: Store, op: StoreRemoveOp): ApplyResult {
  const storeId = checkStoreId(op.storeId, "storeId");
  if (storeId === DEFAULT_STORE_ID) fail("the default store cannot be removed");
  const stored = store.getStore(storeId);
  const builtin = builtinStore(storeId);
  if (stored === undefined) {
    if (builtin === undefined) return result([]);
    store.putStore({ id: storeId, name: builtin.name, nameStamp: "", removedStamp: op.stamp });
    return result([{ table: "store", id: storeId }]);
  }
  // Keep the earliest removal stamp: min is order-independent.
  if (stored.removedStamp !== null && stored.removedStamp <= op.stamp) return result([]);
  store.putStore({ ...stored, removedStamp: op.stamp });
  return result([{ table: "store", id: storeId }]);
}
