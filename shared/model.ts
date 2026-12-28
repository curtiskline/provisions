// Stored rows. Everything here is plain JSON so it can live in SQLite and
// IndexedDB and cross the wire. Every collection is kept in a canonical order
// (sorted, no duplicates) so two stores that hold the same facts hold equal
// values whatever order the facts arrived in.

/**
 * One check-off of an add, identified by the ID of the check operation. Stamps
 * are for ORDER only: the server may clamp a stamp, so identity must not
 * depend on it.
 */
export interface Check {
  /** The check operation's random ID. */
  id: string;
  /** Ordering stamp (possibly clamped by the server). */
  stamp: string;
  /** Raw device time (ms) when the check was made. */
  deviceTime: number;
  /** Device-local date, YYYY-MM-DD. */
  date: string;
}

export interface AddRow {
  id: string;
  itemId: string;
  note: string;
  urgent: boolean;
  /** Ordering stamp of the add itself. */
  stamp: string;
  /** Raw device time (ms) of the add. */
  deviceTime: number;
  /** Grow-only set of checks, unique by id, sorted by (stamp, id). */
  checks: Check[];
  /** Grow-only set of cancelled check IDs, sorted, unique. May name checks not yet seen. */
  cancelled: string[];
  /** Earliest removal stamp seen, or null. */
  removedStamp: string | null;
  /** Stamp of the write that set `note` (last writer wins, strictly later replaces). */
  noteStamp: string;
  /** Stamp of the write that set `urgent`. */
  urgentStamp: string;
}

/**
 * A live item. At most one live item owns a given match key. The keys it owns
 * are `key` (the key of its current name) plus `extraKeys` (keys of items
 * combined into it); `extraKeys` is sorted, unique and never contains `key`.
 */
export interface ItemRow {
  id: string;
  /** Shown name. */
  name: string;
  /** Stamp of the write that set `name` (last writer wins, strictly later replaces). */
  nameStamp: string;
  /** Match key of `name`. Never empty. */
  key: string;
  extraKeys: string[];
  /** "Don't suggest" flag. */
  dontSuggest: boolean;
  /** Stamp of the write that set `dontSuggest`; "" while never set. */
  dontSuggestStamp: string;
  /**
   * The store this item is bought from. OPTIONAL: an item that has never had a store set has
   * neither this nor `storeStamp` (the keys are absent from its stored JSON, never undefined and
   * never empty). Once set they stay. Both are present or both absent. An ID that names no live
   * store reads as the default store (shared/stores.ts).
   */
  storeId?: string;
  /** Stamp of the write that set `storeId`; a missing stamp compares as "". */
  storeStamp?: string;
}

/**
 * A store a household added, or a built-in store it renamed or removed. Built-in stores are
 * constants (shared/stores.ts) and have a row only once one of those happens. Nothing is seeded.
 */
export interface StoreRow {
  /** A plain ID. Built-in IDs are allowed. */
  id: string;
  /** Cleaned shown name. */
  name: string;
  /** Stamp of the write that set `name`; "" when the row only records the removal of a built-in. */
  nameStamp: string;
  /** Earliest removal stamp seen, or null (grow-only, like AddRow.removedStamp). */
  removedStamp: string | null;
}

/**
 * An ID that stands for another, live item: an item combined away, or a
 * duplicate created on the other phone. Always points directly at a live item,
 * never at another pointer. An ID is an item or a pointer, never both.
 */
export interface PointerRow {
  id: string;
  target: string;
}

/**
 * A purchase imported from history (the import writes these; the reducer never reads
 * them). One per (item, date): the ID is derived from both, so re-importing
 * changes nothing. `itemId` may later become a pointer, so readers resolve it.
 */
export interface PurchaseRow {
  id: string;
  itemId: string;
  /** Device-local date, YYYY-MM-DD. */
  date: string;
}
