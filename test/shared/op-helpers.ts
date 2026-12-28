import { formatStamp } from "../../shared/clock.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { applyOp } from "../../shared/reducer.ts";
import { MemoryStore, type Snapshot } from "./memory-store.ts";

let opCounter = 0;

/** A stamp at `ms` from `deviceId`. */
export function stampAt(ms: number, deviceId: string, counter = 0): string {
  return formatStamp(ms, counter, deviceId);
}

interface Base {
  id: string;
  deviceId: string;
  stamp: string;
  deviceTime: number;
  protocol: number;
}

function base(deviceId: string, ms: number): Base {
  opCounter += 1;
  return {
    id: `op-${opCounter}`,
    deviceId,
    stamp: stampAt(ms, deviceId),
    deviceTime: ms,
    protocol: 1,
  };
}

export const op = {
  add(
    deviceId: string,
    ms: number,
    addId: string,
    itemId = "item-milk",
    extra: { note?: string; urgent?: boolean; storeId?: string } = {},
  ): Op {
    return {
      ...base(deviceId, ms),
      type: "add",
      addId,
      itemId,
      note: extra.note ?? "",
      urgent: extra.urgent ?? false,
      ...(extra.storeId === undefined ? {} : { storeId: extra.storeId }),
    };
  },
  /** Typed text that matched no local item: `itemId` is a PROPOSED new item ID. */
  addTyped(
    deviceId: string,
    ms: number,
    addId: string,
    proposedItemId: string,
    name: string,
    extra: { note?: string; urgent?: boolean; storeId?: string } = {},
  ): Op {
    return {
      ...base(deviceId, ms),
      type: "add",
      addId,
      itemId: proposedItemId,
      name,
      note: extra.note ?? "",
      urgent: extra.urgent ?? false,
      ...(extra.storeId === undefined ? {} : { storeId: extra.storeId }),
    };
  },
  rename(deviceId: string, ms: number, itemId: string, name: string): Op {
    return { ...base(deviceId, ms), type: "rename", itemId, name };
  },
  combine(deviceId: string, ms: number, sourceId: string, targetId: string): Op {
    return { ...base(deviceId, ms), type: "combine", sourceId, targetId };
  },
  dontSuggest(deviceId: string, ms: number, itemId: string, value: boolean): Op {
    return { ...base(deviceId, ms), type: "dont-suggest", itemId, value };
  },
  setStore(deviceId: string, ms: number, itemId: string, storeId: string): Op {
    return { ...base(deviceId, ms), type: "set-store", itemId, storeId };
  },
  storeAdd(deviceId: string, ms: number, storeId: string, name: string): Op {
    return { ...base(deviceId, ms), type: "store-add", storeId, name };
  },
  storeRename(deviceId: string, ms: number, storeId: string, name: string): Op {
    return { ...base(deviceId, ms), type: "store-rename", storeId, name };
  },
  storeRemove(deviceId: string, ms: number, storeId: string): Op {
    return { ...base(deviceId, ms), type: "store-remove", storeId };
  },
  edit(
    deviceId: string,
    ms: number,
    addIds: string[],
    fields: { note?: string; urgent?: boolean },
  ): Op {
    return { ...base(deviceId, ms), type: "edit", addIds, ...fields };
  },
  check(deviceId: string, ms: number, addIds: string[], date = "2026-12-24"): Op {
    return { ...base(deviceId, ms), type: "check", addIds, date };
  },
  uncheck(deviceId: string, ms: number, targets: { addId: string; checks: string[] }[]): Op {
    return { ...base(deviceId, ms), type: "uncheck", targets };
  },
  remove(deviceId: string, ms: number, addIds: string[]): Op {
    return { ...base(deviceId, ms), type: "remove", addIds };
  },
};

/** Every interleaving of the sequences that keeps each sequence's own order. */
export function interleavings<T>(sequences: T[][]): T[][] {
  const results: T[][] = [];
  const positions = sequences.map(() => 0);
  const current: T[] = [];
  const total = sequences.reduce((sum, seq) => sum + seq.length, 0);
  const walk = () => {
    if (current.length === total) {
      results.push([...current]);
      return;
    }
    for (let s = 0; s < sequences.length; s++) {
      const seq = sequences[s] as T[];
      const pos = positions[s] as number;
      if (pos >= seq.length) continue;
      current.push(seq[pos] as T);
      positions[s] = pos + 1;
      walk();
      positions[s] = pos;
      current.pop();
    }
  };
  walk();
  return results;
}

/**
 * A store that already holds some items, as a phone's does when its user taps
 * a tile: an add that names no item is refused, so tests of tile taps need the
 * item to exist first.
 */
export function stockedStore(ids = ["item-milk", "item-eggs", "item-rice"]): MemoryStore {
  const store = new MemoryStore();
  for (const id of ids) {
    const name = id.replace(/^item-/, "");
    store.putItem({
      id,
      name,
      nameStamp: "",
      key: matchKey(name),
      extraKeys: [],
      dontSuggest: false,
      dontSuggestStamp: "",
    });
  }
  return store;
}

export function applyAll(ops: Op[], store = new MemoryStore()): MemoryStore {
  for (const next of ops) applyOp(store, next);
  return store;
}

/**
 * Apply `setup` first, then every order-preserving interleaving of the device
 * sequences, each on a fresh store. Asserts all end identical and returns that
 * state (and how many orders were tried).
 */
export function convergeOnSetup(
  setup: Op[],
  sequences: Op[][],
  newStore: () => MemoryStore = () => new MemoryStore(),
): { state: Snapshot; orders: number; store: MemoryStore } {
  const orders = interleavings(sequences);
  let first: Snapshot | undefined;
  let firstStore: MemoryStore | undefined;
  for (const order of orders) {
    const store = applyAll([...setup, ...order], newStore());
    const snap = store.snapshot();
    if (first === undefined) {
      first = snap;
      firstStore = store;
    } else if (JSON.stringify(first) !== JSON.stringify(snap)) {
      throw new Error(
        `arrival orders diverge:\n${JSON.stringify(first)}\nvs\n${JSON.stringify(snap)}`,
      );
    }
  }
  return { state: first as Snapshot, orders: orders.length, store: firstStore as MemoryStore };
}

export function itemOf(state: Snapshot, id: string): ItemRow {
  const row = state.items.find((item) => item.id === id);
  if (row === undefined) throw new Error(`no item ${id}`);
  return row;
}

export function addOf(state: Snapshot, id: string): AddRow {
  const row = state.adds.find((add) => add.id === id);
  if (row === undefined) throw new Error(`no add ${id}`);
  return row;
}
