// A Store that reads through to a base Store and keeps every write in a small
// layer of its own, so the base is never changed. The phone replays its queued
// operations through one of these on top of the server rows; the reducer
// cannot tell the difference. The key index follows the same rules as a real
// store: a put claims its keys, and a put or removal never deletes an entry
// the item no longer owns.

import { itemKeys } from "./items.ts";
import type { AddRow, ItemRow, PointerRow, StoreRow } from "./model.ts";
import type { Store } from "./store.ts";

/** A Store that can also list what it holds (the phone holds everything in memory). */
export interface ListableStore extends Store {
  listAdds(): AddRow[];
  listItems(): ItemRow[];
  listPointers(): PointerRow[];
}

interface Layer {
  adds: Map<string, AddRow>;
  /** null: the item row is gone (combined away), whatever the base holds. */
  items: Map<string, ItemRow | null>;
  pointers: Map<string, PointerRow>;
  /** null: the key is released, whatever the base index says. */
  keys: Map<string, string | null>;
  stores: Map<string, StoreRow>;
}

export class OverlayStore implements ListableStore {
  private base: ListableStore;
  private layer: Layer = {
    adds: new Map(),
    items: new Map(),
    pointers: new Map(),
    keys: new Map(),
    stores: new Map(),
  };

  constructor(base: ListableStore) {
    this.base = base;
  }

  /** Copy of the layer, to undo one operation that threw halfway. */
  save(): unknown {
    return {
      adds: new Map(this.layer.adds),
      items: new Map(this.layer.items),
      pointers: new Map(this.layer.pointers),
      keys: new Map(this.layer.keys),
      stores: new Map(this.layer.stores),
    } satisfies Layer;
  }

  restore(saved: unknown): void {
    this.layer = saved as Layer;
  }

  getAdd(id: string): AddRow | undefined {
    const row = this.layer.adds.get(id);
    return row === undefined ? this.base.getAdd(id) : structuredClone(row);
  }

  putAdd(row: AddRow): void {
    this.layer.adds.set(row.id, structuredClone(row));
  }

  getItem(id: string): ItemRow | undefined {
    if (!this.layer.items.has(id)) return this.base.getItem(id);
    const row = this.layer.items.get(id);
    return row === null || row === undefined ? undefined : structuredClone(row);
  }

  putItem(row: ItemRow): void {
    const previous = this.getItem(row.id);
    const keep = new Set(itemKeys(row));
    if (previous !== undefined) this.releaseKeys(row.id, itemKeys(previous), keep);
    this.layer.items.set(row.id, structuredClone(row));
    for (const key of keep) this.layer.keys.set(key, row.id);
  }

  removeItem(id: string): void {
    const previous = this.getItem(id);
    if (previous === undefined) return;
    this.releaseKeys(id, itemKeys(previous), new Set());
    this.layer.items.set(id, null);
  }

  private releaseKeys(id: string, candidates: string[], keep: Set<string>): void {
    for (const key of candidates) {
      if (!keep.has(key) && this.getKeyOwner(key) === id) this.layer.keys.set(key, null);
    }
  }

  getPointer(id: string): PointerRow | undefined {
    const row = this.layer.pointers.get(id);
    return row === undefined ? this.base.getPointer(id) : structuredClone(row);
  }

  putPointer(row: PointerRow): void {
    this.layer.pointers.set(row.id, structuredClone(row));
  }

  pointersTo(target: string): string[] {
    const ids = new Set<string>();
    for (const id of this.base.pointersTo(target)) {
      const own = this.layer.pointers.get(id);
      if (own === undefined || own.target === target) ids.add(id);
    }
    for (const row of this.layer.pointers.values()) if (row.target === target) ids.add(row.id);
    return [...ids];
  }

  getStore(id: string): StoreRow | undefined {
    const row = this.layer.stores.get(id);
    return row === undefined ? this.base.getStore(id) : structuredClone(row);
  }

  putStore(row: StoreRow): void {
    this.layer.stores.set(row.id, structuredClone(row));
  }

  listStores(): StoreRow[] {
    const all = new Map(this.base.listStores().map((row) => [row.id, row]));
    for (const [id, row] of this.layer.stores) all.set(id, row);
    return [...all.values()];
  }

  getKeyOwner(key: string): string | undefined {
    if (this.layer.keys.has(key)) return this.layer.keys.get(key) ?? undefined;
    const owner = this.base.getKeyOwner(key);
    if (owner === undefined) return undefined;
    if (!this.layer.items.has(owner)) return owner;
    const row = this.layer.items.get(owner);
    return row !== null && row !== undefined && itemKeys(row).includes(key) ? owner : undefined;
  }

  listAdds(): AddRow[] {
    const all = new Map(this.base.listAdds().map((row) => [row.id, row]));
    for (const [id, row] of this.layer.adds) all.set(id, row);
    return [...all.values()];
  }

  listItems(): ItemRow[] {
    const all = new Map(this.base.listItems().map((row) => [row.id, row]));
    for (const [id, row] of this.layer.items) {
      if (row === null) all.delete(id);
      else all.set(id, row);
    }
    return [...all.values()];
  }

  listPointers(): PointerRow[] {
    const all = new Map(this.base.listPointers().map((row) => [row.id, row]));
    for (const [id, row] of this.layer.pointers) all.set(id, row);
    return [...all.values()];
  }
}
