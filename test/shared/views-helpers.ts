import type { AddRow, ItemRow } from "../../shared/model.ts";
import { applyOp } from "../../shared/reducer.ts";
import type { ImportedPurchase, ViewInput, ViewTime } from "../../shared/views.ts";
import { MemoryStore } from "./memory-store.ts";
import { op } from "./op-helpers.ts";

export const DEV = "device-a";
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** 2026-12-24 12:00 UTC. */
export const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

/** Offset zero: local time is UTC. */
export const UTC_TIME: ViewTime = { nowMs: NOW, utcOffsetMinutes: 0 };

export function utc(y: number, m: number, d: number, h = 0, min = 0): number {
  return Date.UTC(y, m - 1, d, h, min, 0);
}

export function dateOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Builds state by applying real operations to a MemoryStore. */
export class World {
  readonly store = new MemoryStore();
  imported: ImportedPurchase[] = [];
  private ids = new Map<string, string>();
  private counter = 0;

  private apply(o: ReturnType<typeof op.add>): void {
    applyOp(this.store, o);
  }

  /** The item ID for a name this world has created, if any. */
  itemId(name: string): string {
    const id = this.ids.get(name.toLowerCase());
    if (id === undefined) throw new Error(`no item named ${name}`);
    return id;
  }

  /** Add an item by name (creating it the first time). Returns the add ID. */
  add(name: string, ms: number, extra: { note?: string; urgent?: boolean } = {}): string {
    this.counter += 1;
    const addId = `add-${this.counter}`;
    const known = this.ids.get(name.toLowerCase());
    if (known === undefined) {
      const itemId = `item-${this.counter}`;
      this.ids.set(name.toLowerCase(), itemId);
      this.apply(op.addTyped(DEV, ms, addId, itemId, name, extra));
    } else {
      this.apply(op.add(DEV, ms, addId, known, extra));
    }
    return addId;
  }

  /** Add an item the way the other phone would: an unknown item ID under a proposal. */
  addOnOtherPhone(name: string, itemId: string, ms: number): string {
    this.counter += 1;
    const addId = `add-${this.counter}`;
    this.apply(op.addTyped("device-b", ms, addId, itemId, name));
    return addId;
  }

  /** Check adds; returns the check operation's ID (the check ID). */
  check(addIds: string[], ms: number, date = dateOf(ms)): string {
    const o = op.check(DEV, ms, addIds, date);
    this.apply(o);
    return o.id;
  }

  edit(addIds: string[], ms: number, fields: { note?: string; urgent?: boolean }): void {
    this.apply(op.edit(DEV, ms, addIds, fields));
  }

  rename(itemId: string, ms: number, name: string): void {
    this.apply(op.rename(DEV, ms, itemId, name));
  }

  uncheck(targets: { addId: string; checks: string[] }[], ms: number): void {
    this.apply(op.uncheck(DEV, ms, targets));
  }

  remove(addIds: string[], ms: number): void {
    this.apply(op.remove(DEV, ms, addIds));
  }

  combine(sourceId: string, targetId: string, ms: number): void {
    this.apply(op.combine(DEV, ms, sourceId, targetId));
  }

  dontSuggest(itemId: string, ms: number, value = true): void {
    this.apply(op.dontSuggest(DEV, ms, itemId, value));
  }

  /** An item bought on the given dates (one add, checked, per date). */
  bought(name: string, dates: string[]): void {
    for (const date of dates) {
      const ms = Date.parse(`${date}T09:00:00Z`);
      const addId = this.add(name, ms - HOUR);
      this.check([addId], ms, date);
    }
  }

  input(): ViewInput {
    const snap = this.store.snapshot();
    return {
      adds: snap.adds,
      items: snap.items,
      pointers: snap.pointers,
      importedPurchases: this.imported,
    };
  }
}

/** Direct rows for the performance test. */
export function rawItem(id: string, name: string): ItemRow {
  return {
    id,
    name,
    nameStamp: "s",
    key: name.toLowerCase(),
    extraKeys: [],
    dontSuggest: false,
    dontSuggestStamp: "",
  };
}

export function rawCheckedAdd(id: string, itemId: string, ms: number): AddRow {
  const date = dateOf(ms);
  return {
    id,
    itemId,
    note: "",
    urgent: false,
    stamp: `a${String(ms).padStart(15, "0")}-${id}`,
    deviceTime: ms,
    checks: [{ id: `c-${id}`, stamp: `a${String(ms).padStart(15, "0")}-c`, deviceTime: ms, date }],
    cancelled: [],
    removedStamp: null,
    noteStamp: "",
    urgentStamp: "",
  };
}
