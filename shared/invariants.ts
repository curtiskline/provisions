// The data invariants, as pure checks over one row at a time. ONE definition: the tests'
// whole-state check (test/shared/item-invariants.ts) and the Worker's paged data check
// (worker/household-admin.ts) both call the functions below, so they cannot disagree.
//
// Each `...Kinds` function looks at ONE row and answers with the kinds it breaks (none when the row
// is sound). What else exists is reached through the lookups, so the caller decides where rows
// come from: a snapshot in memory, or a bounded page of SQL. `checkWholeSet` is nothing but these
// per-row checks run over every row of an in-memory state.
//
// Violations carry kinds and row IDs only, never names, notes or match keys, so a report is safe to
// print. This file has no test-runner and no platform imports.

import { itemKeys, resolveId } from "./items.ts";
import { MAX_CUSTOM_STORE_ROWS, MAX_LIVE_STORES } from "./limits.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "./model.ts";
import { matchKey } from "./normalize.ts";
import type { WireTable } from "./protocol.ts";
import {
  builtinStore,
  cleanStoreName,
  DEFAULT_STORE_ID,
  isBuiltinStoreId,
  liveStores,
} from "./stores.ts";
import { isValidId, isValidStamp } from "./value-rules.ts";

export type ViolationKind =
  | "item-empty-key"
  | "item-key-not-from-name"
  | "item-lists-key-twice"
  | "item-extra-keys-not-canonical"
  | "key-index-mismatch"
  | "key-index-orphan"
  | "pointer-and-item"
  | "pointer-target-missing"
  | "pointer-leads-to-pointer"
  | "add-points-nowhere"
  | "purchase-points-nowhere"
  | "item-store-fields-mismatch"
  | "item-store-malformed"
  | "store-malformed"
  | "store-name-duplicate"
  | "store-default-removed"
  | "store-row-limit"
  | "store-live-limit"
  | "store-no-change-entry"
  | "item-no-change-entry"
  | "pointer-no-change-entry"
  | "add-no-change-entry"
  | "purchase-no-change-entry"
  | "change-entry-orphan";

/** The phases of the paged data check, in the order they run. The tool and the Worker share this list. */
export const CHECK_PHASES = [
  "items",
  "keys",
  "pointers",
  "adds",
  "purchases",
  "stores",
  "changes",
] as const;
export type CheckPhase = (typeof CHECK_PHASES)[number];

export interface Violation {
  kind: ViolationKind;
  ids: string[];
}

export interface InvariantLookups {
  /** The live item with this ID, if any. */
  item(id: string): ItemRow | undefined;
  /** Where this ID points when it is a pointer. */
  pointerTarget(id: string): string | undefined;
  /** The item that owns a match key in the key index. */
  keyOwner(key: string): string | undefined;
  /** Every store row (the table is at most MAX_CUSTOM_STORE_ROWS plus the built-ins). Leave out to skip the checks that need the whole set. */
  stores?(): StoreRow[];
  /** Whether the change index holds an entry for this row. Leave out to skip those checks. */
  hasChange?(table: WireTable, id: string): boolean;
  /** Whether the row a change entry names exists. Leave out to skip those checks. */
  rowExists?(table: WireTable, id: string): boolean;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((entry, i) => entry === b[i]);

const noChange = (table: WireTable, l: InvariantLookups, id: string): boolean =>
  l.hasChange !== undefined && !l.hasChange(table, id);

/**
 * An item: a key that is the key of its name (a stale one is what is left after the matching rules
 * change and before `rekey` runs), canonical extra keys, and the key index naming it as the owner
 * of each.
 */
export function itemRowKinds(item: ItemRow, l: InvariantLookups): ViolationKind[] {
  const kinds: ViolationKind[] = [];
  if (item.key === "") kinds.push("item-empty-key");
  if (item.key !== matchKey(item.name)) kinds.push("item-key-not-from-name");
  if (item.extraKeys.includes(item.key)) kinds.push("item-lists-key-twice");
  if (!sameList(item.extraKeys, [...new Set(item.extraKeys)].sort())) {
    kinds.push("item-extra-keys-not-canonical");
  }
  if ([...new Set(itemKeys(item))].some((key) => l.keyOwner(key) !== item.id)) {
    kinds.push("key-index-mismatch");
  }
  // The store is optional, but its two fields come together and are well formed.
  if ((item.storeId === undefined) !== (item.storeStamp === undefined)) {
    kinds.push("item-store-fields-mismatch");
  } else if (
    item.storeId !== undefined &&
    !(isValidId(item.storeId) && isValidStamp(item.storeStamp))
  ) {
    kinds.push("item-store-malformed");
  }
  if (noChange("item", l, item.id)) kinds.push("item-no-change-entry");
  return kinds;
}

/**
 * A store row: well formed, the default store never removed, and no other live store with the same
 * name key (which needs every row, `l.stores`). The household-wide limits are `storeSetKinds`.
 */
export function storeRowKinds(row: StoreRow, l: InvariantLookups): ViolationKind[] {
  const kinds: ViolationKind[] = [];
  const builtin = builtinStore(row.id);
  // A row with no name stamp only records the removal of a built-in, under its constant name.
  const nameOk =
    row.nameStamp === ""
      ? builtin !== undefined && row.removedStamp !== null && row.name === builtin.name
      : cleanStoreName(row.name) === row.name && isValidStamp(row.nameStamp);
  if (
    !isValidId(row.id) ||
    !nameOk ||
    (row.removedStamp !== null && !isValidStamp(row.removedStamp))
  ) {
    kinds.push("store-malformed");
  }
  if (row.id === DEFAULT_STORE_ID && row.removedStamp !== null) kinds.push("store-default-removed");
  const all = l.stores?.();
  if (all !== undefined) {
    const live = liveStores(all);
    const mine = live.find((store) => store.id === row.id);
    if (mine !== undefined && live.some((s) => s.id !== row.id && s.nameKey === mine.nameKey)) {
      kinds.push("store-name-duplicate");
    }
  }
  if (noChange("store", l, row.id)) kinds.push("store-no-change-entry");
  return kinds;
}

/**
 * The violations of the store table as a whole: too many custom rows (built-in stores' rows do not
 * count) or too many live stores. They belong to no one row, so the caller asks ONCE per check and
 * flags the result under one ID, not once per row. Empty when `l.stores` is left out.
 */
export function storeSetKinds(l: InvariantLookups): ViolationKind[] {
  const all = l.stores?.();
  if (all === undefined) return [];
  const kinds: ViolationKind[] = [];
  if (all.filter((row) => !isBuiltinStoreId(row.id)).length > MAX_CUSTOM_STORE_ROWS) {
    kinds.push("store-row-limit");
  }
  if (liveStores(all).length > MAX_LIVE_STORES) kinds.push("store-live-limit");
  return kinds;
}

/** The ID the whole-table store violations are reported under. */
export const STORE_TABLE_ID = "stores";

/** A key-index entry: the item it names must exist and list the key. */
export function keyEntryKinds(
  entry: { key: string; itemId: string },
  l: InvariantLookups,
): ViolationKind[] {
  const owner = l.item(entry.itemId);
  return owner === undefined || !itemKeys(owner).includes(entry.key) ? ["key-index-orphan"] : [];
}

/** A pointer: not also an item, leads straight to a live item. */
export function pointerRowKinds(pointer: PointerRow, l: InvariantLookups): ViolationKind[] {
  const kinds: ViolationKind[] = [];
  if (l.item(pointer.id) !== undefined) kinds.push("pointer-and-item");
  if (l.item(pointer.target) === undefined) kinds.push("pointer-target-missing");
  if (l.pointerTarget(pointer.target) !== undefined) kinds.push("pointer-leads-to-pointer");
  if (noChange("pointer", l, pointer.id)) kinds.push("pointer-no-change-entry");
  return kinds;
}

function resolvesToLive(id: string, l: InvariantLookups): boolean {
  const resolved = resolveId(id, (pid) => l.pointerTarget(pid));
  return resolved !== undefined && l.item(resolved) !== undefined;
}

/** An add: its item ID resolves, through pointers, to a live item. */
export function addRowKinds(add: AddRow, l: InvariantLookups): ViolationKind[] {
  const kinds: ViolationKind[] = [];
  if (!resolvesToLive(add.itemId, l)) kinds.push("add-points-nowhere");
  if (noChange("add", l, add.id)) kinds.push("add-no-change-entry");
  return kinds;
}

/** A purchase: its item ID resolves, through pointers, to a live item. */
export function purchaseRowKinds(purchase: PurchaseRow, l: InvariantLookups): ViolationKind[] {
  const kinds: ViolationKind[] = [];
  if (!resolvesToLive(purchase.itemId, l)) kinds.push("purchase-points-nowhere");
  if (noChange("purchase", l, purchase.id)) kinds.push("purchase-no-change-entry");
  return kinds;
}

/** A change-index entry: the row it names must exist. */
export function changeEntryKinds(
  entry: { table: WireTable; id: string },
  l: InvariantLookups,
): ViolationKind[] {
  return l.rowExists !== undefined && !l.rowExists(entry.table, entry.id)
    ? ["change-entry-orphan"]
    : [];
}

/** Collects violations: a count per kind and the first few row IDs of each. */
export class ViolationTally {
  readonly counts: Partial<Record<ViolationKind, number>> = {};
  readonly ids: Partial<Record<ViolationKind, string[]>> = {};
  private readonly idsPerKind: number;

  constructor(idsPerKind = Number.POSITIVE_INFINITY) {
    this.idsPerKind = idsPerKind;
  }

  flag(kind: ViolationKind, id: string): void {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    const list = this.ids[kind] ?? [];
    this.ids[kind] = list;
    if (list.length < this.idsPerKind) list.push(id);
  }

  flagAll(kinds: readonly ViolationKind[], id: string): void {
    for (const kind of kinds) this.flag(kind, id);
  }

  /** One entry per kind that was flagged, in kind order. */
  violations(): Violation[] {
    return (Object.keys(this.counts) as ViolationKind[])
      .sort()
      .map((kind) => ({ kind, ids: [...(this.ids[kind] ?? [])] }));
  }
}

export interface WholeSet {
  items: readonly ItemRow[];
  pointers: readonly PointerRow[];
  adds: readonly AddRow[];
  purchases?: readonly PurchaseRow[];
  stores?: readonly StoreRow[];
  /** The key index, when the state has one to check. */
  keyEntries?: readonly { key: string; itemId: string }[];
  /** The change index, when the state has one to check. */
  changes?: readonly { table: WireTable; id: string }[];
}

/** The same per-row checks over every row of an in-memory state. `options.adds: false` skips the adds. */
export function checkWholeSet(
  set: WholeSet,
  l: InvariantLookups,
  options: { adds?: boolean } = {},
): Violation[] {
  const tally = new ViolationTally();
  const stores = set.stores;
  const lookups: InvariantLookups =
    stores !== undefined && l.stores === undefined ? { ...l, stores: () => [...stores] } : l;
  if (stores !== undefined) tally.flagAll(storeSetKinds(lookups), STORE_TABLE_ID);
  for (const row of stores ?? []) tally.flagAll(storeRowKinds(row, lookups), row.id);
  for (const item of set.items) tally.flagAll(itemRowKinds(item, l), item.id);
  for (const entry of set.keyEntries ?? []) tally.flagAll(keyEntryKinds(entry, l), entry.itemId);
  for (const pointer of set.pointers) tally.flagAll(pointerRowKinds(pointer, l), pointer.id);
  if (options.adds ?? true) {
    for (const add of set.adds) tally.flagAll(addRowKinds(add, l), add.id);
  }
  for (const purchase of set.purchases ?? []) {
    tally.flagAll(purchaseRowKinds(purchase, l), purchase.id);
  }
  for (const entry of set.changes ?? []) tally.flagAll(changeEntryKinds(entry, l), entry.id);
  return tally.violations();
}
