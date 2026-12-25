import { describe, expect, it } from "vitest";
import type { ItemRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import { rekeyItems } from "../../shared/rekey.ts";
import { matchKeyV1 } from "./normalize-v1.ts";

/** An item as version 1 stored it: the key comes from the version 1 rules. */
const old = (id: string, name: string, extraKeys: string[] = []): ItemRow => ({
  id,
  name,
  nameStamp: "s",
  key: matchKeyV1(name),
  extraKeys,
  dontSuggest: false,
  dontSuggestStamp: "",
});

/** An item whose key is already right. */
const current = (id: string, name: string, extraKeys: string[] = []): ItemRow => ({
  ...old(id, name, extraKeys),
  key: matchKey(name),
});

describe("rekeyItems", () => {
  it("has nothing to change when every key is already right", () => {
    const result = rekeyItems([current("a", "Milk"), current("b", "Kiwis", ["fruit"])]);
    expect(result).toEqual({ ok: true, changed: [], checked: 2 });
  });

  it("has nothing to change for no items", () => {
    expect(rekeyItems([])).toEqual({ ok: true, changed: [], checked: 0 });
  });

  it("changes one item and leaves the others out of `changed`", () => {
    const result = rekeyItems([old("a", "Milk"), old("b", "Kiwis"), old("c", "Eggs")]);
    expect(result).toEqual({
      ok: true,
      checked: 3,
      changed: [{ ...old("b", "Kiwis"), key: matchKey("kiwi") }],
    });
  });

  it("keeps everything but the key and extra keys of a changed row", () => {
    const row: ItemRow = {
      ...old("a", "Quiche"),
      nameStamp: "stamp-1",
      dontSuggest: true,
      dontSuggestStamp: "stamp-2",
    };
    const result = rekeyItems([row]);
    if (!result.ok) throw new Error(result.error);
    expect(result.changed).toEqual([{ ...row, key: "quich" }]);
  });

  it("re-keys extra keys through the rules, de-duplicates and sorts them, and never repeats the own key", () => {
    // "kiwis" and "kiwi" are one key now, and "quiche" and "quiches" are one; "milk" is the own key.
    const row = old("a", "Milk", ["kiwi", "kiwis", "quiche", "quiches", "milk"]);
    const result = rekeyItems([row]);
    if (!result.ok) throw new Error(result.error);
    expect(result.changed).toHaveLength(1);
    const extra = result.changed[0]?.extraKeys;
    expect(extra).toEqual([matchKey("kiwi"), matchKey("quiche")].sort());
    expect(extra).not.toContain(result.changed[0]?.key);
  });

  it("re-keys an item whose only change is an extra key", () => {
    const result = rekeyItems([old("a", "Milk", ["kiwis"])]);
    if (!result.ok) throw new Error(result.error);
    expect(result.changed.map((row) => [row.key, row.extraKeys])).toEqual([["milk", ["kiwy"]]]);
  });

  it("drops an extra key that comes to equal the item's own new key", () => {
    // "Kiwi" is now "kiwy"; its old extra key "kiwis" is "kiwy" too.
    const result = rekeyItems([old("a", "Kiwi", ["kiwis"])]);
    if (!result.ok) throw new Error(result.error);
    expect(result.changed[0]?.extraKeys).toEqual([]);
  });

  it("refuses two items that come to share an own key, naming both IDs", () => {
    const result = rekeyItems([old("b", "Kiwis"), old("a", "Kiwi"), old("c", "Milk")]);
    expect(result).toEqual({ ok: false, error: "collision", items: ["a", "b"] });
  });

  it("refuses an own key that meets another item's extra key", () => {
    const result = rekeyItems([old("a", "Kiwis"), old("b", "Milk", ["kiwi"]), old("c", "Eggs")]);
    expect(result).toEqual({ ok: false, error: "collision", items: ["a", "b"] });
  });

  it("refuses two items whose extra keys meet", () => {
    const result = rekeyItems([old("a", "Milk", ["kiwi"]), old("b", "Eggs", ["kiwis"])]);
    expect(result).toEqual({ ok: false, error: "collision", items: ["a", "b"] });
  });

  it("names every item in a clash of three, each once", () => {
    const result = rekeyItems([
      old("c", "Kiwis"),
      old("a", "Kiwi", ["kiwis"]),
      old("b", "Milk", ["kiwi"]),
    ]);
    expect(result).toEqual({ ok: false, error: "collision", items: ["a", "b", "c"] });
  });

  it("refuses a name that gives no key, naming the item", () => {
    const blank: ItemRow = { ...old("z", "Milk"), name: "?!", key: "x" };
    expect(rekeyItems([old("a", "Eggs"), blank])).toEqual({
      ok: false,
      error: "empty-key",
      items: ["z"],
    });
  });

  it("puts only IDs in a refusal: no name and no key", () => {
    const result = rekeyItems([old("a", "Kiwi"), old("b", "Kiwis")]);
    expect(JSON.stringify(result)).not.toMatch(/kiwi/i);
  });

  it("gives the same answer whatever order the items come in", () => {
    const items = [
      old("d", "Quiche"),
      old("a", "Kiwis"),
      old("c", "Milk", ["salamis"]),
      old("b", "Chili"),
    ];
    const forward = rekeyItems(items);
    const backward = rekeyItems([...items].reverse());
    const shuffled = rekeyItems([items[2], items[0], items[3], items[1]] as ItemRow[]);
    expect(backward).toEqual(forward);
    expect(shuffled).toEqual(forward);
    if (!forward.ok) throw new Error(forward.error);
    expect(forward.changed.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
    const clash = [old("b", "Kiwis"), old("a", "Kiwi")];
    expect(rekeyItems([...clash].reverse())).toEqual(rekeyItems(clash));
  });

  it("does not change the rows it is given", () => {
    const items = [old("a", "Kiwis", ["salamis", "quiche"]), old("b", "Milk")];
    const before = JSON.stringify(items);
    const result = rekeyItems(items);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(items)).toBe(before);
    if (result.ok) {
      expect(result.changed[0]).not.toBe(items[0]);
      expect(result.changed[0]?.extraKeys).not.toBe(items[0]?.extraKeys);
    }
  });

  it("is a fixed point: running it on its own output changes nothing", () => {
    const items = [old("a", "Kiwis", ["salamis"]), old("b", "Quiche"), old("c", "Milk")];
    const first = rekeyItems(items);
    if (!first.ok) throw new Error(first.error);
    const byId = new Map(first.changed.map((row) => [row.id, row]));
    const again = rekeyItems(items.map((row) => byId.get(row.id) ?? row));
    expect(again).toEqual({ ok: true, changed: [], checked: 3 });
  });
});
