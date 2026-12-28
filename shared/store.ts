import type { AddRow, ItemRow, PointerRow, StoreRow } from "./model.ts";

/**
 * What the reducer reads and writes through. Synchronous on purpose: the
 * Durable Object uses indexed SQL, the phone an in-memory map. The reducer
 * never needs the whole data set: every method is a lookup by ID or key, the
 * one indexed reverse lookup `pointersTo`, or `listStores` (a table of at most
 * MAX_CUSTOM_STORE_ROWS rows plus the built-ins).
 * Implementations must return values the caller may not mutate in place
 * (or copies); the reducer never mutates what it reads.
 */
export interface Store {
  getAdd(id: string): AddRow | undefined;
  putAdd(row: AddRow): void;

  /** A live item. An ID that is a pointer has no item row. */
  getItem(id: string): ItemRow | undefined;
  /**
   * Store an item row. The store derives key ownership from the item rows it
   * holds, so the key index cannot drift: this makes `row.id` the owner of
   * `row.key` and every `row.extraKeys` entry, and drops any other key that ID
   * owned before. If a key is currently owned by another item, this put wins
   * the index entry (pulled rows can arrive a page apart); the other item's
   * later put or removal must not delete an entry it no longer owns.
   */
  putItem(row: ItemRow): void;
  /**
   * Remove the item row for an ID that has just become a pointer (combine).
   * This is a move between the item and pointer tables, not a data deletion:
   * the reducer calls it only together with `putPointer` for the same ID.
   * Drops the keys that ID still owns in the index, and only those.
   */
  removeItem(id: string): void;

  getPointer(id: string): PointerRow | undefined;
  putPointer(row: PointerRow): void;
  /** IDs of every pointer whose target is `target`. */
  pointersTo(target: string): string[];

  /** A store row by ID. Built-in stores have a row only once renamed or removed. */
  getStore(id: string): StoreRow | undefined;
  putStore(row: StoreRow): void;
  /**
   * Every store row. The table is at most MAX_CUSTOM_STORE_ROWS rows plus the built-ins, so a full list is fine; the
   * name and limit checks read it.
   */
  listStores(): StoreRow[];

  /** The live item that owns a match key (the derived unique-key index). */
  getKeyOwner(key: string): string | undefined;
}
