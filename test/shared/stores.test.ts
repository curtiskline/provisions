// Stores: the helpers in shared/stores.ts, the four store operations and an item's store in the
// reducer (shared/store-rules.ts, shared/items.ts), and the grouping the List screen will use.

import { describe, expect, it } from "vitest";
import { checkWholeSet, type InvariantLookups, type Violation } from "../../shared/invariants.ts";
import { MAX_CUSTOM_STORE_ROWS, MAX_LIVE_STORES } from "../../shared/limits.ts";
import type { ItemRow, StoreRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { applyOp, InvalidOperationError } from "../../shared/reducer.ts";
import {
  BUILTIN_STORES,
  cleanStoreName,
  DEFAULT_STORE_ID,
  groupByStore,
  liveStores,
  MAX_STORE_NAME_LENGTH,
  storeIdOf,
  storeNameKey,
} from "../../shared/stores.ts";
import { type ListLine, listView } from "../../shared/views.ts";
import { MemoryStore } from "./memory-store.ts";
import { convergeOnSetup, op, stampAt, stockedStore } from "./op-helpers.ts";
import { UTC_TIME } from "./views-helpers.ts";

const A = "device-a";
const B = "device-b";
const T0 = 1_800_000_000_000;
const at = (n: number) => T0 + n * 1000;

const GROCERY = "builtin-grocery";
const DRUGSTORE = "builtin-drugstore";
const TARGET = "builtin-target";

function itemRow(id: string, name: string, extra: Partial<ItemRow> = {}): ItemRow {
  return {
    id,
    name,
    nameStamp: "",
    key: matchKey(name),
    extraKeys: [],
    dontSuggest: false,
    dontSuggestStamp: "",
    ...extra,
  };
}

const openLine = (itemId: string, name = itemId): ListLine => ({
  kind: "open",
  itemId,
  name,
  addIds: [`add-${itemId}`],
  notes: [],
  note: "",
  urgent: false,
});

const checkedLine = (itemId: string, name = itemId): ListLine => ({
  kind: "checked",
  itemId,
  name,
  addIds: [`add-${itemId}`],
  notes: [],
  note: "",
  urgent: false,
  checks: [],
});

const row = (id: string, name: string, extra: Partial<StoreRow> = {}): StoreRow => ({
  id,
  name,
  nameStamp: "x",
  removedStamp: null,
  ...extra,
});

/** Apply operations in order; returns the last result. */
function run(store: MemoryStore, ...ops: Op[]) {
  let last: ReturnType<typeof applyOp> | undefined;
  for (const next of ops) last = applyOp(store, next);
  return last as ReturnType<typeof applyOp>;
}

const names = (store: MemoryStore) => liveStores(store.listStores()).map((s) => s.name);

/** The sections the List screen would get from what the store holds. */
function sectionsOf(store: MemoryStore) {
  const snap = store.snapshot();
  const input = {
    adds: snap.adds,
    items: snap.items,
    pointers: snap.pointers,
    importedPurchases: [],
    stores: snap.stores,
  };
  const grouped = groupByStore(listView(input, UTC_TIME), snap.items, snap.stores);
  return grouped.sections.map((s) => ({ title: s.store.name, lines: s.lines.map((l) => l.name) }));
}

describe("the built-in stores and the helpers", () => {
  it("a household with no store rows has exactly the three built-ins, the default first", () => {
    expect(BUILTIN_STORES.map((s) => s.id)).toEqual([GROCERY, DRUGSTORE, TARGET]);
    expect(DEFAULT_STORE_ID).toBe(GROCERY);
    expect(liveStores([]).map((s) => [s.id, s.name])).toEqual([
      [GROCERY, "Grocery Store"],
      [DRUGSTORE, "Drugstore"],
      [TARGET, "Target"],
    ]);
  });

  it("a row renames a built-in, a removal row hides it, and the default store can be renamed but never hidden", () => {
    const live = liveStores([
      row(TARGET, "Costco"),
      row(DRUGSTORE, "Drugstore", { nameStamp: "", removedStamp: "r" }),
      row(GROCERY, "Market"),
    ]);
    expect(live.map((s) => [s.id, s.name])).toEqual([
      [GROCERY, "Market"],
      [TARGET, "Costco"],
    ]);
    // A bad row that removes the default store changes nothing.
    expect(liveStores([row(GROCERY, "Grocery Store", { removedStamp: "r" })])[0]?.id).toBe(GROCERY);
  });

  it("orders custom stores by name key, then ID, after the default store (no locale involved)", () => {
    const live = liveStores([
      row("zz-1", "apple"),
      row("aa-2", "Apple"),
      row("mm-3", "Banana"),
      row("bb-4", "Zebra"),
    ]);
    expect(live.map((s) => s.id)).toEqual([
      GROCERY,
      "aa-2",
      "zz-1",
      "mm-3",
      DRUGSTORE,
      TARGET,
      "bb-4",
    ]);
  });

  it("the name key is NFKC and lower case, and does not fold plurals", () => {
    expect(storeNameKey("TARGET")).toBe("target");
    expect(storeNameKey("\uFF34arget")).toBe("target");
    expect(storeNameKey("Targets")).not.toBe(storeNameKey("Target"));
    expect(storeNameKey("Caf\u00e9")).toBe(storeNameKey("Cafe\u0301"));
  });

  it("cleans a name: control characters become spaces, whitespace collapses, and it must be 1 to 40 characters", () => {
    expect(cleanStoreName("  Corner \t\n Shop\u0007x ")).toBe("Corner Shop x");
    expect(cleanStoreName("x".repeat(MAX_STORE_NAME_LENGTH))).toBe("x".repeat(40));
    expect(cleanStoreName("x".repeat(MAX_STORE_NAME_LENGTH + 1))).toBeNull();
    expect(cleanStoreName("   ")).toBeNull();
    expect(cleanStoreName("\u0001\u0002\u007f")).toBeNull();
    expect(cleanStoreName("")).toBeNull();
    expect(cleanStoreName(7)).toBeNull();
    // The limit is on the cleaned name, so spaces that collapse do not count.
    expect(cleanStoreName(`${"x".repeat(38)}  \t  y`)).toBe(`${"x".repeat(38)} y`);
  });

  it("a name of invisible or format characters only has nothing to show and is refused", () => {
    expect(cleanStoreName("\u200B\u200B")).toBeNull();
    expect(cleanStoreName("\u200B \u00AD \uFEFF")).toBeNull();
    expect(cleanStoreName("\u200C\u200D")).toBeNull();
    // No letter or digit: symbols alone are refused too, but a digit alone is a name.
    expect(cleanStoreName("!!! --- \u{1F6D2}")).toBeNull();
    expect(cleanStoreName("7")).toBe("7");
    expect(cleanStoreName("\u00E9")).toBe("\u00E9");
  });

  it("drops format characters from the stored name except the two joiners", () => {
    expect(cleanStoreName("Target\u200B")).toBe("Target");
    expect(cleanStoreName("Tar\u00ADget")).toBe("Target");
    expect(cleanStoreName("\uFEFFCorner\u2060 Shop")).toBe("Corner Shop");
    // Emoji joined by U+200D, with letters, is kept intact; so is U+200C.
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467} Market";
    expect(cleanStoreName(family)).toBe(family);
    expect(cleanStoreName("a\u200Cb")).toBe("a\u200Cb");
    // The limit is measured after cleaning: forty letters plus invisible characters is fine.
    const padded = `${"x\u200B".repeat(MAX_STORE_NAME_LENGTH)}`;
    expect(cleanStoreName(padded)).toBe("x".repeat(MAX_STORE_NAME_LENGTH));
    expect(cleanStoreName(`${padded}x`)).toBeNull();
    // What the reducer can store cleans to itself.
    for (const typed of ["Target\u200B", family, "  a\u200Cb  c ", "x\u00AD y"]) {
      const cleaned = cleanStoreName(typed) as string;
      expect(cleanStoreName(cleaned)).toBe(cleaned);
    }
  });

  it("the name key ignores every format character, joiners included", () => {
    expect(storeNameKey("Target\u200B")).toBe(storeNameKey("Target"));
    expect(storeNameKey("Tar\u00ADget")).toBe("target");
    expect(storeNameKey("a\u200Db\u200Cc")).toBe("abc");
  });

  it("an add or rename to a name with no letter or digit is invalid, as an empty one is", () => {
    for (const bad of ["\u200B\u200B", "\u200C", "!!!", ""]) {
      for (const next of [
        op.storeAdd(A, at(1), "corner", bad),
        op.storeRename(A, at(1), TARGET, bad),
      ]) {
        const store = new MemoryStore();
        expect(() => applyOp(store, next), JSON.stringify(bad)).toThrow(InvalidOperationError);
        expect(store.listStores()).toEqual([]);
      }
    }
  });

  it("an item with no store, an unknown store and a removed store all read as the default", () => {
    const live = liveStores([
      row("c1", "Corner Shop"),
      row("c2", "Old Shop", { removedStamp: "r" }),
    ]);
    expect(storeIdOf(itemRow("a", "milk"), live)).toBe(GROCERY);
    expect(storeIdOf(undefined, live)).toBe(GROCERY);
    expect(storeIdOf(itemRow("a", "milk", { storeId: "nope", storeStamp: "s" }), live)).toBe(
      GROCERY,
    );
    expect(storeIdOf(itemRow("a", "milk", { storeId: "c2", storeStamp: "s" }), live)).toBe(GROCERY);
    expect(storeIdOf(itemRow("a", "milk", { storeId: "c1", storeStamp: "s" }), live)).toBe("c1");
    expect(storeIdOf(itemRow("a", "milk", { storeId: TARGET, storeStamp: "s" }), live)).toBe(
      TARGET,
    );
  });
});

describe("an item's store", () => {
  it("an item that never had a store has neither field; set-store adds both together", () => {
    const store = stockedStore();
    const before = store.getItem("item-milk") as ItemRow;
    expect("storeId" in before).toBe(false);
    expect("storeStamp" in before).toBe(false);
    const stamp = op.setStore(A, at(1), "item-milk", TARGET);
    expect(run(store, stamp)).toMatchObject({ outcome: "applied", changed: [{ table: "item" }] });
    const after = store.getItem("item-milk") as ItemRow;
    expect(after.storeId).toBe(TARGET);
    expect(after.storeStamp).toBe((stamp as { stamp: string }).stamp);
    // Other facts about the item are untouched, and other items still have neither field.
    expect({ ...after, storeId: undefined, storeStamp: undefined }).toEqual({
      ...before,
      storeId: undefined,
      storeStamp: undefined,
    });
    expect("storeId" in (store.getItem("item-eggs") as ItemRow)).toBe(false);
  });

  it("set-store moves the item and groupByStore shows it under the new store", () => {
    const store = stockedStore();
    run(store, op.add(A, at(1), "a1", "item-milk"), op.add(A, at(2), "a2", "item-eggs"));
    expect(sectionsOf(store)).toEqual([{ title: "Grocery Store", lines: ["milk", "eggs"] }]);
    run(store, op.setStore(A, at(3), "item-milk", TARGET));
    expect(sectionsOf(store)).toEqual([
      { title: "Grocery Store", lines: ["eggs"] },
      { title: "Target", lines: ["milk"] },
    ]);
  });

  it("set-store resolves the item through a pointer", () => {
    const store = stockedStore();
    run(store, op.addTyped(A, at(1), "a1", "item-milk-twin", "Milk"));
    expect(store.getPointer("item-milk-twin")?.target).toBe("item-milk");
    run(store, op.setStore(A, at(2), "item-milk-twin", DRUGSTORE));
    expect(store.getItem("item-milk")?.storeId).toBe(DRUGSTORE);
  });

  it("set-store to an unknown or removed store is allowed, and the item reads as the default", () => {
    const store = stockedStore();
    run(store, op.add(A, at(1), "a1", "item-milk"), op.setStore(A, at(2), "item-milk", "no-such"));
    expect(store.getItem("item-milk")?.storeId).toBe("no-such");
    expect(sectionsOf(store)).toEqual([{ title: "Grocery Store", lines: ["milk"] }]);
    run(
      store,
      op.storeAdd(A, at(3), "corner", "Corner Shop"),
      op.setStore(A, at(4), "item-milk", "corner"),
      op.storeRemove(A, at(5), "corner"),
    );
    expect(store.getItem("item-milk")?.storeId).toBe("corner");
    expect(sectionsOf(store)).toEqual([{ title: "Grocery Store", lines: ["milk"] }]);
  });

  it("the later stamp wins whatever the arrival order; an equal or earlier stamp changes nothing", () => {
    const first = op.setStore(A, at(1), "item-milk", DRUGSTORE);
    const second = op.setStore(B, at(2), "item-milk", TARGET);
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      const store = stockedStore();
      run(store, ...order);
      expect(store.getItem("item-milk")?.storeId).toBe(TARGET);
    }
    const store = stockedStore();
    run(store, second);
    expect(run(store, first)).toEqual({ outcome: "no-effect", changed: [] });
  });

  it("is idempotent: applying set-store twice changes nothing the second time", () => {
    const store = stockedStore();
    const next = op.setStore(A, at(1), "item-milk", TARGET);
    run(store, next);
    const once = JSON.stringify(store.snapshot());
    expect(run(store, next)).toEqual({ outcome: "no-effect", changed: [] });
    expect(JSON.stringify(store.snapshot())).toBe(once);
  });

  it("an unknown item is not an error and writes nothing", () => {
    const store = new MemoryStore();
    expect(run(store, op.setStore(A, at(1), "item-ghost", TARGET))).toEqual({
      outcome: "no-effect",
      changed: [],
    });
    expect(store.snapshot().items).toEqual([]);
  });

  it("rename, don't-suggest and later edits keep the store", () => {
    const store = stockedStore();
    run(
      store,
      op.setStore(A, at(1), "item-milk", TARGET),
      op.rename(A, at(2), "item-milk", "Oat milk"),
      op.dontSuggest(A, at(3), "item-milk", true),
    );
    expect(store.getItem("item-milk")).toMatchObject({ name: "Oat milk", storeId: TARGET });
  });
});

describe("add with a storeId", () => {
  it("is used when the add creates the item (storeStamp is the add's stamp)", () => {
    const store = new MemoryStore();
    const next = op.addTyped(A, at(1), "a1", "item-milk", "Milk", { storeId: TARGET });
    run(store, next);
    expect(store.getItem("item-milk")).toMatchObject({
      storeId: TARGET,
      storeStamp: (next as { stamp: string }).stamp,
    });
  });

  it("an unknown store ID is allowed", () => {
    const store = new MemoryStore();
    run(store, op.addTyped(A, at(1), "a1", "item-milk", "Milk", { storeId: "no-such" }));
    expect(store.getItem("item-milk")?.storeId).toBe("no-such");
  });

  it("is ignored when the name resolves to an existing item (which keeps its own store, or none)", () => {
    const store = new MemoryStore();
    run(store, op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    run(store, op.addTyped(B, at(2), "a2", "item-milk-twin", "milk", { storeId: TARGET }));
    expect("storeId" in (store.getItem("item-milk") as ItemRow)).toBe(false);
    // The proposed ID became a pointer; it did not become an item.
    expect(store.getItem("item-milk-twin")).toBeUndefined();
    expect(store.getPointer("item-milk-twin")?.target).toBe("item-milk");
  });

  it("is ignored when the proposed ID is already known to this item", () => {
    const store = new MemoryStore();
    run(store, op.addTyped(A, at(1), "a1", "item-milk", "Milk", { storeId: DRUGSTORE }));
    run(store, op.addTyped(A, at(2), "a2", "item-milk", "Milk", { storeId: TARGET }));
    expect(store.getItem("item-milk")?.storeId).toBe(DRUGSTORE);
  });

  it("is ignored when the add names an item by ID", () => {
    const store = stockedStore();
    run(store, op.add(A, at(1), "a1", "item-milk", { storeId: TARGET }));
    expect("storeId" in (store.getItem("item-milk") as ItemRow)).toBe(false);
    expect(store.snapshot().adds).toHaveLength(1);
  });

  it("is ignored when the add was already applied", () => {
    const store = new MemoryStore();
    run(store, op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    run(store, op.addTyped(A, at(2), "a1", "item-oat", "Oat milk", { storeId: TARGET }));
    expect(store.getItem("item-oat")).toBeUndefined();
  });

  it("is idempotent", () => {
    const store = new MemoryStore();
    const next = op.addTyped(A, at(1), "a1", "item-milk", "Milk", { storeId: TARGET });
    run(store, next);
    const once = JSON.stringify(store.snapshot());
    expect(run(store, next)).toEqual({ outcome: "no-effect", changed: [] });
    expect(JSON.stringify(store.snapshot())).toBe(once);
  });

  it("must be a plain ID, checked before any write and whether or not it would be used", () => {
    for (const bad of ["has space", "", "x".repeat(65), "caf\u00e9"]) {
      const named = stockedStore();
      const created = new MemoryStore();
      const byName = new MemoryStore();
      run(byName, op.addTyped(A, at(1), "a0", "item-milk", "Milk"));
      for (const [target, next] of [
        [created, op.addTyped(A, at(2), "a1", "item-oat", "Oat", { storeId: bad })],
        // Not used (the name has an owner), but still checked.
        [byName, op.addTyped(A, at(2), "a1", "item-twin", "Milk", { storeId: bad })],
        // Not used (names an item by ID), but still checked.
        [named, op.add(A, at(2), "a1", "item-milk", { storeId: bad })],
      ] as const) {
        const before = JSON.stringify(target.snapshot());
        expect(() => applyOp(target, next), JSON.stringify(bad)).toThrow(InvalidOperationError);
        expect(JSON.stringify(target.snapshot())).toBe(before);
      }
    }
    expect(() =>
      applyOp(new MemoryStore(), {
        ...op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
        storeId: 7,
      } as unknown as Op),
    ).toThrow(InvalidOperationError);
  });
});

describe("combine and the store", () => {
  const combineWith = (sourceStore: Op | null, targetStore: Op | null) => {
    const store = new MemoryStore();
    run(store, op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    run(store, op.addTyped(A, at(2), "a2", "item-oat", "Oat milk"));
    for (const next of [sourceStore, targetStore]) if (next !== null) run(store, next);
    run(store, op.combine(A, at(9), "item-oat", "item-milk"));
    return store.getItem("item-milk") as ItemRow;
  };

  it("the survivor takes the store with the later stamp, whichever item held it", () => {
    const sourceLater = combineWith(
      op.setStore(A, at(5), "item-oat", TARGET),
      op.setStore(A, at(4), "item-milk", DRUGSTORE),
    );
    expect([sourceLater.storeId, sourceLater.storeStamp]).toEqual([TARGET, expect.any(String)]);
    const targetLater = combineWith(
      op.setStore(A, at(4), "item-oat", TARGET),
      op.setStore(A, at(5), "item-milk", DRUGSTORE),
    );
    expect(targetLater.storeId).toBe(DRUGSTORE);
  });

  it("unset loses to set, in both directions", () => {
    expect(combineWith(op.setStore(A, at(5), "item-oat", TARGET), null).storeId).toBe(TARGET);
    expect(combineWith(null, op.setStore(A, at(5), "item-milk", DRUGSTORE)).storeId).toBe(
      DRUGSTORE,
    );
  });

  it("when neither has one the survivor has none (the keys stay absent)", () => {
    const survivor = combineWith(null, null);
    expect("storeId" in survivor).toBe(false);
    expect("storeStamp" in survivor).toBe(false);
  });

  it("a set-store aimed at the source after the combine reaches the survivor, and the result is the same either way", () => {
    const early = [
      op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(A, at(2), "a2", "item-oat", "Oat milk"),
    ];
    const combine = op.combine(A, at(5), "item-oat", "item-milk");
    const set = op.setStore(B, at(6), "item-oat", TARGET);
    const results = [
      [combine, set],
      [set, combine],
    ].map((order) => {
      const store = new MemoryStore();
      run(store, ...early, ...order);
      return store.snapshot();
    });
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.items.find((i) => i.id === "item-milk")?.storeId).toBe(TARGET);
  });
});

describe("store-add", () => {
  it("creates the row with the add's stamp, then set-store can use it", () => {
    const store = stockedStore();
    const added = op.storeAdd(A, at(1), "corner", "  Corner   Shop ");
    expect(run(store, added)).toEqual({
      outcome: "applied",
      changed: [{ table: "store", id: "corner" }],
    });
    expect(store.getStore("corner")).toEqual({
      id: "corner",
      name: "Corner Shop",
      nameStamp: (added as { stamp: string }).stamp,
      removedStamp: null,
    });
    run(store, op.add(A, at(2), "a1", "item-milk"), op.setStore(A, at(3), "item-milk", "corner"));
    expect(sectionsOf(store)).toEqual([{ title: "Corner Shop", lines: ["milk"] }]);
  });

  it("does nothing when a row with that ID exists, even a removed one (and does not rename it)", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    expect(run(store, op.storeAdd(B, at(2), "corner", "Other Name"))).toEqual({
      outcome: "no-effect",
      changed: [],
    });
    run(store, op.storeRemove(A, at(3), "corner"));
    expect(run(store, op.storeAdd(B, at(4), "corner", "Corner Shop"))).toEqual({
      outcome: "no-effect",
      changed: [],
    });
    expect(store.getStore("corner")?.name).toBe("Corner Shop");
    expect(store.getStore("corner")?.removedStamp).not.toBeNull();
  });

  it("re-adding the name of a removed store is a new ID", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"), op.storeRemove(A, at(2), "corner"));
    expect(run(store, op.storeAdd(A, at(3), "corner-2", "Corner Shop")).outcome).toBe("applied");
    expect(names(store)).toEqual(["Grocery Store", "Corner Shop", "Drugstore", "Target"]);
  });

  it("is idempotent", () => {
    const store = new MemoryStore();
    const next = op.storeAdd(A, at(1), "corner", "Corner Shop");
    run(store, next);
    const once = JSON.stringify(store.snapshot());
    expect(run(store, next)).toEqual({ outcome: "no-effect", changed: [] });
    expect(JSON.stringify(store.snapshot())).toBe(once);
  });
});

describe("store-rename", () => {
  it("changes the section title", () => {
    const store = stockedStore();
    run(
      store,
      op.storeAdd(A, at(1), "corner", "Corner Shop"),
      op.add(A, at(2), "a1", "item-milk"),
      op.setStore(A, at(3), "item-milk", "corner"),
    );
    expect(sectionsOf(store)[0]?.title).toBe("Corner Shop");
    run(store, op.storeRename(A, at(4), "corner", "Corner Market"));
    expect(sectionsOf(store)[0]?.title).toBe("Corner Market");
  });

  it("renames a built-in, creating its row; the old name is free afterwards", () => {
    const store = stockedStore();
    expect(store.getStore(TARGET)).toBeUndefined();
    const rename = op.storeRename(A, at(1), TARGET, "Costco");
    expect(run(store, rename).outcome).toBe("applied");
    expect(store.getStore(TARGET)).toMatchObject({
      name: "Costco",
      nameStamp: (rename as { stamp: string }).stamp,
      removedStamp: null,
    });
    expect(names(store)).toEqual(["Grocery Store", "Costco", "Drugstore"]);
    expect(run(store, op.storeAdd(A, at(2), "t2", "Target")).outcome).toBe("applied");
  });

  it("the default store can be renamed", () => {
    const store = new MemoryStore();
    run(store, op.storeRename(A, at(1), GROCERY, "Market"));
    expect(names(store)[0]).toBe("Market");
    expect(liveStores(store.listStores())[0]?.id).toBe(GROCERY);
  });

  it("last writer wins on the name stamp, strictly later; an unknown custom ID has no effect", () => {
    const first = op.storeRename(A, at(2), TARGET, "Costco");
    const second = op.storeRename(B, at(3), TARGET, "Walmart");
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      const store = new MemoryStore();
      run(store, ...order);
      expect(names(store)).toContain("Walmart");
    }
    const store = new MemoryStore();
    expect(run(store, op.storeRename(A, at(1), "ghost", "Whatever"))).toEqual({
      outcome: "no-effect",
      changed: [],
    });
    expect(store.listStores()).toEqual([]);
  });

  it("a store can be renamed to its own name in a different case", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    expect(run(store, op.storeRename(A, at(2), "corner", "CORNER SHOP")).outcome).toBe("applied");
    expect(store.getStore("corner")?.name).toBe("CORNER SHOP");
    expect(run(store, op.storeRename(A, at(3), GROCERY, "grocery store")).outcome).toBe("applied");
  });

  it("is idempotent", () => {
    const store = new MemoryStore();
    const next = op.storeRename(A, at(1), TARGET, "Costco");
    run(store, next);
    const once = JSON.stringify(store.snapshot());
    expect(run(store, next)).toEqual({ outcome: "no-effect", changed: [] });
    expect(JSON.stringify(store.snapshot())).toBe(once);
  });
});

describe("store-remove", () => {
  it("removes a custom store; its items read as the default; the row stays", () => {
    const store = stockedStore();
    run(
      store,
      op.storeAdd(A, at(1), "corner", "Corner Shop"),
      op.add(A, at(2), "a1", "item-milk"),
      op.setStore(A, at(3), "item-milk", "corner"),
    );
    const removal = op.storeRemove(A, at(4), "corner");
    expect(run(store, removal)).toEqual({
      outcome: "applied",
      changed: [{ table: "store", id: "corner" }],
    });
    expect(store.getStore("corner")?.removedStamp).toBe((removal as { stamp: string }).stamp);
    expect(sectionsOf(store)).toEqual([{ title: "Grocery Store", lines: ["milk"] }]);
  });

  it("removes a built-in that has no row yet by creating a row under the built-in name", () => {
    const store = new MemoryStore();
    const removal = op.storeRemove(A, at(1), DRUGSTORE);
    run(store, removal);
    expect(store.getStore(DRUGSTORE)).toEqual({
      id: DRUGSTORE,
      name: "Drugstore",
      nameStamp: "",
      removedStamp: (removal as { stamp: string }).stamp,
    });
    expect(names(store)).toEqual(["Grocery Store", "Target"]);
  });

  it("an unknown custom ID has no effect and writes nothing", () => {
    const store = new MemoryStore();
    expect(run(store, op.storeRemove(A, at(1), "ghost"))).toEqual({
      outcome: "no-effect",
      changed: [],
    });
    expect(store.listStores()).toEqual([]);
  });

  it("keeps the earliest removal stamp, whatever the order", () => {
    const early = op.storeRemove(A, at(5), "corner");
    const late = op.storeRemove(B, at(9), "corner");
    for (const order of [
      [early, late],
      [late, early],
    ]) {
      const store = new MemoryStore();
      run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"), ...order);
      expect(store.getStore("corner")?.removedStamp).toBe((early as { stamp: string }).stamp);
    }
  });

  it("is idempotent", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    for (const next of [op.storeRemove(A, at(2), "corner"), op.storeRemove(A, at(3), TARGET)]) {
      run(store, next);
      const once = JSON.stringify(store.snapshot());
      expect(run(store, next)).toEqual({ outcome: "no-effect", changed: [] });
      expect(JSON.stringify(store.snapshot())).toBe(once);
    }
  });

  it("remove on one phone and rename on another converge: the store is removed either way", () => {
    const setup = [op.storeAdd(A, at(1), "corner", "Corner Shop")];
    const { state, orders } = convergeOnSetup(
      setup,
      [[op.storeRemove(A, at(5), "corner")], [op.storeRename(B, at(6), "corner", "Corner Market")]],
      () => new MemoryStore(),
    );
    expect(orders).toBe(2);
    expect(state.stores).toHaveLength(1);
    expect(state.stores[0]?.removedStamp).not.toBeNull();
    expect(liveStores(state.stores).map((s) => s.id)).not.toContain("corner");
    // A rename aimed at a built-in and a removal of it converge the same way.
    const builtin = convergeOnSetup(
      [],
      [[op.storeRemove(A, at(5), TARGET)], [op.storeRename(B, at(6), TARGET, "Costco")]],
      () => new MemoryStore(),
    );
    expect(liveStores(builtin.state.stores).map((s) => s.id)).not.toContain(TARGET);
  });
});

describe("refusals (invalid operations)", () => {
  const refuses = (next: Op, store: MemoryStore = new MemoryStore()) => {
    const before = JSON.stringify(store.snapshot());
    expect(() => applyOp(store, next), JSON.stringify(next)).toThrow(InvalidOperationError);
    expect(JSON.stringify(store.snapshot())).toBe(before);
  };

  it("removing the default store", () => {
    refuses(op.storeRemove(A, at(1), GROCERY));
  });

  it("a blank, over-long or control-character-only name, in store-add and store-rename", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    for (const bad of ["", "   ", "\u0001\u0002", "x".repeat(MAX_STORE_NAME_LENGTH + 1), "\n\t"]) {
      refuses(op.storeAdd(A, at(2), "fresh", bad), store);
      refuses(op.storeRename(A, at(2), "corner", bad), store);
      refuses(op.storeRename(A, at(2), TARGET, bad), store);
    }
    refuses({ ...op.storeAdd(A, at(2), "fresh", "x"), name: 5 } as unknown as Op, store);
    refuses(
      { ...op.storeRename(A, at(2), "corner", "x"), name: undefined } as unknown as Op,
      store,
    );
  });

  it("a built-in ID in store-add", () => {
    for (const id of [GROCERY, DRUGSTORE, TARGET]) refuses(op.storeAdd(A, at(1), id, "Anything"));
  });

  it("a storeId that is not a plain ID, in every operation that carries one", () => {
    const store = stockedStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    for (const bad of ["has space", "", "x".repeat(65), "caf\u00e9", "a/b"]) {
      refuses(op.setStore(A, at(2), "item-milk", bad), store);
      refuses(op.storeAdd(A, at(2), bad, "Name"), store);
      refuses(op.storeRename(A, at(2), bad, "Name"), store);
      refuses(op.storeRemove(A, at(2), bad), store);
    }
    for (const missing of [undefined, null, 7]) {
      refuses(
        { ...op.setStore(A, at(2), "item-milk", "x"), storeId: missing } as unknown as Op,
        store,
      );
      refuses({ ...op.storeRemove(A, at(2), "x"), storeId: missing } as unknown as Op, store);
    }
  });
});

describe("not applied (nothing written)", () => {
  const notApplied = (result: ReturnType<typeof applyOp>) => {
    expect(result.outcome).toBe("not-applied");
    expect(result.changed).toEqual([]);
    return result as Extract<typeof result, { outcome: "not-applied" }>;
  };

  it("store-add with a name a custom store already has (any case, any spacing, compatibility forms)", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    const before = JSON.stringify(store.snapshot());
    for (const same of ["corner shop", "CORNER  SHOP", " Corner\tShop ", "Corner Shop"]) {
      expect(notApplied(run(store, op.storeAdd(B, at(2), "other", same)))).toMatchObject({
        reason: "store-name-taken",
        ownerStoreId: "corner",
      });
    }
    expect(JSON.stringify(store.snapshot())).toBe(before);
    // A plural is another name.
    expect(run(store, op.storeAdd(B, at(3), "other", "Corner Shops")).outcome).toBe("applied");
  });

  it("store-add with the name of a built-in under its default name, and not under a name it no longer has", () => {
    const store = new MemoryStore();
    expect(notApplied(run(store, op.storeAdd(A, at(1), "t1", "target")))).toMatchObject({
      reason: "store-name-taken",
      ownerStoreId: TARGET,
    });
    expect(notApplied(run(store, op.storeAdd(A, at(2), "g1", "grocery store")))).toMatchObject({
      ownerStoreId: GROCERY,
    });
    expect(store.listStores()).toEqual([]);
  });

  it("store-add with the name a built-in has after a rename", () => {
    const store = new MemoryStore();
    run(store, op.storeRename(A, at(1), TARGET, "Costco"));
    expect(notApplied(run(store, op.storeAdd(A, at(2), "c1", "costco")))).toMatchObject({
      reason: "store-name-taken",
      ownerStoreId: TARGET,
    });
    // A removed store's name is free again.
    run(store, op.storeRemove(A, at(3), TARGET));
    expect(run(store, op.storeAdd(A, at(4), "c1", "costco")).outcome).toBe("applied");
  });

  it("store-rename to the name of a different live store, custom or built-in", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    expect(notApplied(run(store, op.storeRename(A, at(2), "corner", "TARGET")))).toMatchObject({
      reason: "store-name-taken",
      ownerStoreId: TARGET,
    });
    expect(notApplied(run(store, op.storeRename(A, at(3), TARGET, "corner shop")))).toMatchObject({
      ownerStoreId: "corner",
    });
    expect(notApplied(run(store, op.storeRename(A, at(4), DRUGSTORE, "Target")))).toMatchObject({
      ownerStoreId: TARGET,
    });
    expect(store.getStore("corner")?.name).toBe("Corner Shop");
    expect(store.getStore(TARGET)).toBeUndefined();
    expect(store.getStore(DRUGSTORE)).toBeUndefined();
  });

  it("the live cap: the built-ins that are live count, a removal makes room", () => {
    const store = new MemoryStore();
    for (let n = 0; n < MAX_LIVE_STORES - 3; n++) {
      expect(run(store, op.storeAdd(A, at(n), `s-${n}`, `Store ${n}`)).outcome).toBe("applied");
    }
    expect(liveStores(store.listStores())).toHaveLength(MAX_LIVE_STORES);
    const before = JSON.stringify(store.snapshot());
    expect(notApplied(run(store, op.storeAdd(A, at(90), "one-more", "One More")))).toMatchObject({
      reason: "store-limit",
      limit: "live",
    });
    expect(JSON.stringify(store.snapshot())).toBe(before);
    run(store, op.storeRemove(A, at(91), "s-0"));
    expect(run(store, op.storeAdd(A, at(92), "one-more", "One More")).outcome).toBe("applied");
  });

  it("the live cap also counts a built-in kept live (removing one makes room)", () => {
    const store = new MemoryStore();
    run(store, op.storeRemove(A, at(1), TARGET));
    for (let n = 0; n < MAX_LIVE_STORES - 2; n++)
      run(store, op.storeAdd(A, at(2 + n), `s-${n}`, `Store ${n}`));
    expect(liveStores(store.listStores())).toHaveLength(MAX_LIVE_STORES);
    expect(notApplied(run(store, op.storeAdd(A, at(90), "x", "X")))).toMatchObject({
      reason: "store-limit",
      limit: "live",
    });
  });

  it("the row cap counts only custom rows: add/remove cycles fill it, built-ins are never refused, 30 live stores is still 'live'", () => {
    const store = new MemoryStore();
    // Built-in rows exist before the cycles, and must not use up any of the custom rows.
    run(store, op.storeRename(A, at(0), GROCERY, "Supermarket"));
    run(store, op.storeRemove(A, at(1), DRUGSTORE));
    for (let n = 0; n < MAX_CUSTOM_STORE_ROWS; n++) {
      const added = run(store, op.storeAdd(A, at(10 + n * 2), `s-${n}`, `Store ${n}`));
      expect(added.outcome, `add ${n}`).toBe("applied");
      run(store, op.storeRemove(A, at(11 + n * 2), `s-${n}`));
    }
    expect(store.listStores()).toHaveLength(MAX_CUSTOM_STORE_ROWS + 2);
    expect(names(store)).toEqual(["Supermarket", "Target"]);
    const base = 10 + MAX_CUSTOM_STORE_ROWS * 2;
    const before = JSON.stringify(store.snapshot());
    expect(notApplied(run(store, op.storeAdd(A, at(base), "fresh", "Fresh")))).toMatchObject({
      reason: "store-limit",
      limit: "rows",
    });
    expect(JSON.stringify(store.snapshot())).toBe(before);
    // At the cap, the default store can still be renamed and a built-in removed.
    expect(run(store, op.storeRename(A, at(base + 1), GROCERY, "Market")).outcome).toBe("applied");
    expect(run(store, op.storeRemove(A, at(base + 2), TARGET)).outcome).toBe("applied");
    expect(names(store)).toEqual(["Market"]);
    expect(store.listStores()).toHaveLength(MAX_CUSTOM_STORE_ROWS + 3);
    // A row that already exists can still change, and the cap still refuses a new custom row.
    expect(run(store, op.storeRename(A, at(base + 3), "s-0", "Renamed")).outcome).toBe("applied");
    expect(notApplied(run(store, op.storeAdd(A, at(base + 4), "again", "Again")))).toMatchObject({
      limit: "rows",
    });
  });

  it("a household at 30 live stores is refused with limit live, even with room in the rows", () => {
    const store = new MemoryStore();
    for (let n = 0; n < MAX_LIVE_STORES - 3; n++)
      run(store, op.storeAdd(A, at(n), `s-${n}`, `S ${n}`));
    expect(notApplied(run(store, op.storeAdd(A, at(90), "more", "More")))).toMatchObject({
      reason: "store-limit",
      limit: "live",
    });
  });

  it("a name that looks like another store's by invisible characters alone is the same store name", () => {
    for (const lookalike of ["Target\u200B", "Tar\u00ADget", "TAR\u200DGET"]) {
      const store = new MemoryStore();
      expect(notApplied(run(store, op.storeAdd(A, at(1), "t", lookalike)))).toMatchObject({
        reason: "store-name-taken",
        ownerStoreId: TARGET,
      });
      expect(store.getStore("t")).toBeUndefined();
    }
  });

  it("is repeatable: the same refused operation is refused again with the same reason", () => {
    const store = new MemoryStore();
    run(store, op.storeAdd(A, at(1), "corner", "Corner Shop"));
    const next = op.storeAdd(B, at(2), "other", "Corner Shop");
    expect(notApplied(run(store, next)).reason).toBe("store-name-taken");
    expect(notApplied(run(store, next)).reason).toBe("store-name-taken");
  });
});

describe("a rename of a removed store", () => {
  it("is stored (so the order of remove and rename does not matter) but the store stays gone and takes no name", () => {
    const store = new MemoryStore();
    run(
      store,
      op.storeAdd(A, at(1), "corner", "Corner Shop"),
      op.storeRemove(A, at(2), "corner"),
      op.storeRename(A, at(3), "corner", "Target"),
    );
    expect(names(store)).toEqual(["Grocery Store", "Drugstore", "Target"]);
    expect(store.getStore("corner")?.name).toBe("Target");
  });
});

describe("groupByStore", () => {
  const stores: StoreRow[] = [
    row("zebra", "Zebra Mart"),
    row("apple", "Apple Market"),
    row(DRUGSTORE, "Drugstore", { nameStamp: "", removedStamp: "r" }),
  ];
  const items = [
    itemRow("i-milk", "milk"),
    itemRow("i-eggs", "eggs", { storeId: "zebra", storeStamp: "s" }),
    itemRow("i-soap", "soap", { storeId: "apple", storeStamp: "s" }),
    itemRow("i-tape", "tape", { storeId: TARGET, storeStamp: "s" }),
    itemRow("i-pills", "pills", { storeId: DRUGSTORE, storeStamp: "s" }),
    itemRow("i-ghost", "ghost", { storeId: "gone", storeStamp: "s" }),
  ];
  const titles = (lines: ListLine[]) =>
    groupByStore(lines, items, stores).sections.map((s) => s.store.name);

  it("makes one section per store that has at least one line, default store first, then by name key", () => {
    const lines = [
      openLine("i-eggs"),
      openLine("i-tape"),
      openLine("i-soap"),
      openLine("i-milk"),
      openLine("i-ghost"),
    ];
    expect(titles(lines)).toEqual(["Grocery Store", "Apple Market", "Target", "Zebra Mart"]);
  });

  it("puts the default store's lines first even when its name sorts last", () => {
    const rows = [row(GROCERY, "Zzz Grocer"), row("apple", "Apple Market")];
    const grouped = groupByStore(
      [openLine("a"), openLine("b")],
      [itemRow("a", "a", { storeId: "apple", storeStamp: "s" }), itemRow("b", "b")],
      rows,
    );
    expect(grouped.sections.map((s) => s.store.name)).toEqual(["Zzz Grocer", "Apple Market"]);
  });

  it("breaks a tie on the name key by ID", () => {
    const rows = [row("s-2", "Shop"), row("s-1", "shop")];
    const grouped = groupByStore(
      [openLine("a"), openLine("b")],
      [
        itemRow("a", "a", { storeId: "s-2", storeStamp: "s" }),
        itemRow("b", "b", { storeId: "s-1", storeStamp: "s" }),
      ],
      rows,
    );
    expect(grouped.sections.map((s) => s.store.id)).toEqual(["s-1", "s-2"]);
  });

  it("leaves out a store with no line, and puts no-store, unknown-store and removed-store items under the default", () => {
    const grouped = groupByStore(
      [openLine("i-milk"), openLine("i-ghost"), openLine("i-pills")],
      items,
      stores,
    );
    expect(grouped.sections).toHaveLength(1);
    expect(grouped.sections[0]?.store.id).toBe(GROCERY);
    expect(grouped.sections[0]?.lines.map((l) => l.itemId)).toEqual([
      "i-milk",
      "i-ghost",
      "i-pills",
    ]);
  });

  it("keeps the lines in the order given within a section (partitions, never re-sorts)", () => {
    const lines = [
      openLine("i-soap", "zzz"),
      openLine("i-eggs", "mmm"),
      checkedLine("i-milk", "bbb"),
      openLine("i-milk", "ccc"),
      openLine("i-soap", "aaa"),
      checkedLine("i-soap", "000"),
      openLine("i-eggs", "ttt"),
    ];
    const grouped = groupByStore(lines, items, stores);
    const byStore = Object.fromEntries(
      grouped.sections.map((s) => [s.store.id, s.lines.map((l) => l.name)]),
    );
    expect(byStore).toEqual({
      [GROCERY]: ["bbb", "ccc"],
      apple: ["zzz", "aaa", "000"],
      zebra: ["mmm", "ttt"],
    });
  });

  it("a section with only checked lines sinks below those with open lines, keeping the same relative order", () => {
    const lines = [
      checkedLine("i-milk"), // default: only checked
      checkedLine("i-soap"), // apple: only checked
      openLine("i-eggs"), // zebra: open
      checkedLine("i-tape"), // target: only checked
      openLine("i-tape", "tape 2"),
    ];
    const grouped = groupByStore(lines, items, stores);
    expect(grouped.sections.map((s) => s.store.id)).toEqual([TARGET, "zebra", GROCERY, "apple"]);
    expect(grouped.sections.map((s) => s.hasOpen)).toEqual([true, true, false, false]);
    // Without any open line the order is the plain one.
    expect(titles([checkedLine("i-soap"), checkedLine("i-milk"), checkedLine("i-eggs")])).toEqual([
      "Grocery Store",
      "Apple Market",
      "Zebra Mart",
    ]);
  });

  it("titles are shown only when open lines are in more than one store", () => {
    expect(groupByStore([openLine("i-milk"), openLine("i-ghost")], items, stores).showTitles).toBe(
      false,
    );
    expect(groupByStore([openLine("i-milk"), openLine("i-soap")], items, stores).showTitles).toBe(
      true,
    );
    // Checked lines in another store do not count.
    expect(
      groupByStore(
        [openLine("i-milk"), checkedLine("i-soap"), checkedLine("i-eggs")],
        items,
        stores,
      ).showTitles,
    ).toBe(false);
    // All open lines in one non-default store.
    expect(
      groupByStore([openLine("i-soap"), openLine("i-soap", "b")], items, stores).showTitles,
    ).toBe(false);
    // Nothing open at all.
    expect(
      groupByStore([checkedLine("i-soap"), checkedLine("i-eggs")], items, stores).showTitles,
    ).toBe(false);
    expect(groupByStore([], items, stores)).toEqual({ sections: [], showTitles: false });
  });

  it("a line whose item is unknown is in the default store", () => {
    const grouped = groupByStore([openLine("i-nobody")], items, stores);
    expect(grouped.sections.map((s) => s.store.id)).toEqual([GROCERY]);
  });

  it("does not change the inputs", () => {
    const lines = [openLine("i-eggs"), openLine("i-milk")];
    const frozen = JSON.stringify([lines, items, stores]);
    groupByStore(lines, items, stores);
    expect(JSON.stringify([lines, items, stores])).toBe(frozen);
  });
});

describe("the data invariants about stores", () => {
  const stamp = (n: number) => stampAt(at(n), A);

  const problems = (
    items: ItemRow[],
    stores: StoreRow[],
    extra: Partial<InvariantLookups> = {},
  ): Violation[] => {
    const byId = new Map(items.map((item) => [item.id, item]));
    const keys = new Map(items.map((item) => [item.key, item.id]));
    return checkWholeSet(
      { items, pointers: [], adds: [], stores },
      {
        item: (id) => byId.get(id),
        pointerTarget: () => undefined,
        keyOwner: (key) => keys.get(key),
        ...extra,
      },
    );
  };
  const kinds = (found: Violation[]) => found.map((v) => v.kind);

  const good = row("corner", "Corner Shop", { nameStamp: stamp(1) });

  it("a sound set has no violations: items with and without a store, custom stores, built-in rows", () => {
    const items = [
      itemRow("a", "milk"),
      itemRow("b", "eggs", { storeId: "corner", storeStamp: stamp(2) }),
      itemRow("c", "rice", { storeId: "no-such-store", storeStamp: stamp(3) }),
    ];
    const stores = [
      good,
      row("builtin-target", "Costco", { nameStamp: stamp(4) }),
      row("builtin-drugstore", "Drugstore", { nameStamp: "", removedStamp: stamp(5) }),
      row("old", "Old Shop", { nameStamp: stamp(6), removedStamp: stamp(7) }),
    ];
    expect(problems(items, stores)).toEqual([]);
  });

  it("an item's two store fields come together, with a valid ID and stamp", () => {
    const bad = (extra: Partial<ItemRow>) => kinds(problems([itemRow("a", "milk", extra)], []));
    expect(bad({ storeId: "corner" })).toEqual(["item-store-fields-mismatch"]);
    expect(bad({ storeStamp: stamp(1) })).toEqual(["item-store-fields-mismatch"]);
    expect(bad({ storeId: "has space", storeStamp: stamp(1) })).toEqual(["item-store-malformed"]);
    expect(bad({ storeId: "corner", storeStamp: "" })).toEqual(["item-store-malformed"]);
    expect(bad({ storeId: "corner", storeStamp: "not a stamp" })).toEqual(["item-store-malformed"]);
  });

  it("a store row must be well formed", () => {
    const bad = (extra: Partial<StoreRow>) => kinds(problems([], [{ ...good, ...extra }]));
    expect(bad({ id: "has space" })).toEqual(["store-malformed"]);
    expect(bad({ name: " Corner  Shop" })).toEqual(["store-malformed"]);
    expect(bad({ name: "x".repeat(41) })).toEqual(["store-malformed"]);
    expect(bad({ name: "" })).toEqual(["store-malformed"]);
    expect(bad({ nameStamp: "" })).toEqual(["store-malformed"]); // only a built-in's removal row may
    expect(bad({ nameStamp: "junk" })).toEqual(["store-malformed"]);
    expect(bad({ removedStamp: "junk" })).toEqual(["store-malformed"]);
    // An empty name stamp is fine for a removed built-in under its own name, and nothing else.
    const removedBuiltin = row("builtin-target", "Target", {
      nameStamp: "",
      removedStamp: stamp(2),
    });
    expect(kinds(problems([], [removedBuiltin]))).toEqual([]);
    expect(kinds(problems([], [{ ...removedBuiltin, name: "Costco" }]))).toEqual([
      "store-malformed",
    ]);
    expect(kinds(problems([], [{ ...removedBuiltin, removedStamp: null }]))).toEqual([
      "store-malformed",
    ]);
  });

  it("the default store is never removed", () => {
    expect(
      kinds(
        problems(
          [],
          [
            row("builtin-grocery", "Grocery Store", {
              nameStamp: stamp(1),
              removedStamp: stamp(2),
            }),
          ],
        ),
      ),
    ).toEqual(["store-default-removed"]);
  });

  it("live store names are unique by key, built-ins as currently named; a removed store's name is free", () => {
    expect(
      kinds(problems([], [good, row("other", "CORNER shop", { nameStamp: stamp(2) })])),
    ).toEqual(["store-name-duplicate", "store-name-duplicate"].slice(0, 1));
    expect(kinds(problems([], [row("other", "target", { nameStamp: stamp(2) })]))).toEqual([
      "store-name-duplicate",
    ]);
    const free = row("other", "corner shop", { nameStamp: stamp(2), removedStamp: stamp(3) });
    expect(problems([], [good, free])).toEqual([]);
  });

  it("the row cap counts removed custom stores, not built-in rows, and the live cap counts the built-ins; each is reported once", () => {
    const removed = Array.from({ length: MAX_CUSTOM_STORE_ROWS + 1 }, (_, n) =>
      row(`r-${n}`, `Removed ${n}`, { nameStamp: stamp(1), removedStamp: stamp(2) }),
    );
    // One violation for the whole table, not one per row.
    expect(kinds(problems([], removed))).toEqual(["store-row-limit"]);
    expect(problems([], removed)[0]?.ids).toEqual(["stores"]);
    const builtinRows = BUILTIN_STORES.map((b) =>
      row(b.id, b.name, { nameStamp: "", removedStamp: stamp(2) }),
    );
    expect(problems([], [...removed.slice(1), ...builtinRows.slice(1)])).toEqual([]);
    const live = Array.from({ length: MAX_LIVE_STORES - 2 }, (_, n) =>
      row(`l-${n}`, `Live ${n}`, { nameStamp: stamp(1) }),
    );
    expect(kinds(problems([], live))).toEqual(["store-live-limit"]);
    expect(problems([], live.slice(1))).toEqual([]);
  });

  it("every store row needs a change entry, and an entry must name a row", () => {
    const missing = problems([], [good], { hasChange: () => false });
    expect(kinds(missing)).toEqual(["store-no-change-entry"]);
    expect(missing[0]?.ids).toEqual(["corner"]);
    const orphan = checkWholeSet(
      { items: [], pointers: [], adds: [], stores: [], changes: [{ table: "store", id: "ghost" }] },
      {
        item: () => undefined,
        pointerTarget: () => undefined,
        keyOwner: () => undefined,
        rowExists: () => false,
      },
    );
    expect(kinds(orphan)).toEqual(["change-entry-orphan"]);
  });

  it("whatever the reducer produces passes, whatever the order of operations", () => {
    const store = stockedStore();
    run(
      store,
      op.storeAdd(A, at(1), "corner", "Corner Shop"),
      op.storeAdd(A, at(2), "other", "Corner Shop"),
      op.storeRename(A, at(3), "builtin-target", "Costco"),
      op.storeRemove(A, at(4), "builtin-drugstore"),
      op.setStore(A, at(5), "item-milk", "corner"),
      op.addTyped(A, at(6), "a1", "item-oat", "Oat milk", { storeId: "builtin-target" }),
      op.storeRename(A, at(7), "corner", "Corner Market"),
      op.storeRemove(A, at(8), "corner"),
    );
    const snap = store.snapshot();
    expect(problems(snap.items, snap.stores)).toEqual([]);
  });
});
