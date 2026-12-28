import type { AddRow, ItemRow, PointerRow, StoreRow } from "../../shared/model.ts";
import type { Store } from "../../shared/store.ts";

export interface Snapshot {
  adds: AddRow[];
  items: ItemRow[];
  pointers: PointerRow[];
  stores: StoreRow[];
  /** The key index as [key, owning item ID], sorted by key. */
  keys: [string, string][];
}

/** In-memory Store. Copies on the way in and out, so callers cannot alias state. */
export class MemoryStore implements Store {
  private adds = new Map<string, AddRow>();
  private items = new Map<string, ItemRow>();
  private pointers = new Map<string, PointerRow>();
  private stores = new Map<string, StoreRow>();
  private keys = new Map<string, string>();

  getAdd(id: string): AddRow | undefined {
    const row = this.adds.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putAdd(row: AddRow): void {
    this.adds.set(row.id, structuredClone(row));
  }

  getItem(id: string): ItemRow | undefined {
    const row = this.items.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putItem(row: ItemRow): void {
    const previous = this.items.get(row.id);
    const keep = new Set([row.key, ...row.extraKeys]);
    if (previous !== undefined) this.dropKeys(row.id, [previous.key, ...previous.extraKeys], keep);
    this.items.set(row.id, structuredClone(row));
    for (const key of keep) this.keys.set(key, row.id);
  }

  removeItem(id: string): void {
    const previous = this.items.get(id);
    if (previous !== undefined) this.dropKeys(id, [previous.key, ...previous.extraKeys], new Set());
    this.items.delete(id);
  }

  /** Delete index entries `id` still owns among `candidates`, except those in `keep`. */
  private dropKeys(id: string, candidates: string[], keep: Set<string>): void {
    for (const key of candidates) {
      if (!keep.has(key) && this.keys.get(key) === id) this.keys.delete(key);
    }
  }

  getPointer(id: string): PointerRow | undefined {
    const row = this.pointers.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putPointer(row: PointerRow): void {
    this.pointers.set(row.id, structuredClone(row));
  }

  pointersTo(target: string): string[] {
    return [...this.pointers.values()].filter((row) => row.target === target).map((row) => row.id);
  }

  getKeyOwner(key: string): string | undefined {
    return this.keys.get(key);
  }

  getStore(id: string): StoreRow | undefined {
    const row = this.stores.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putStore(row: StoreRow): void {
    this.stores.set(row.id, structuredClone(row));
  }

  listStores(): StoreRow[] {
    return [...this.stores.values()].map((row) => structuredClone(row));
  }

  /** Replace everything with a snapshot taken earlier (transaction rollback in tests). */
  restore(snapshot: Snapshot): void {
    this.adds = new Map(snapshot.adds.map((row) => [row.id, structuredClone(row)]));
    this.items = new Map(snapshot.items.map((row) => [row.id, structuredClone(row)]));
    this.pointers = new Map(snapshot.pointers.map((row) => [row.id, structuredClone(row)]));
    this.stores = new Map(snapshot.stores.map((row) => [row.id, structuredClone(row)]));
    this.keys = new Map(snapshot.keys);
  }

  /** Full state in a canonical order, for deep-equality. */
  snapshot(): Snapshot {
    const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return {
      adds: [...this.adds.values()].map((row) => structuredClone(row)).sort(byId),
      items: [...this.items.values()].map((row) => structuredClone(row)).sort(byId),
      pointers: [...this.pointers.values()].map((row) => structuredClone(row)).sort(byId),
      stores: [...this.stores.values()].map((row) => structuredClone(row)).sort(byId),
      keys: [...this.keys.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    };
  }
}
