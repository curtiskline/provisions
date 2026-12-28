import { describe, expect, it } from "vitest";
import type { ItemRow, StoreRow } from "../../shared/model.ts";
import type { Store } from "../../shared/store.ts";

function item(id: string, key: string, extraKeys: string[] = []): ItemRow {
  return {
    id,
    name: key,
    nameStamp: "s",
    key,
    extraKeys: [...extraKeys].sort(),
    dontSuggest: false,
    dontSuggestStamp: "",
  };
}

/** The behaviour every Store implementation must have. Call once per implementation. */
export function describeStoreContract(name: string, makeStore: () => Store): void {
  describe(`${name} store contract`, () => {
    it("put claims the item's key and every extra key", () => {
      const store = makeStore();
      store.putItem(item("a", "hummus", ["houmous", "dip"]));
      expect(store.getKeyOwner("hummus")).toBe("a");
      expect(store.getKeyOwner("houmous")).toBe("a");
      expect(store.getKeyOwner("dip")).toBe("a");
      expect(store.getKeyOwner("other")).toBeUndefined();
      expect(store.getItem("a")?.extraKeys).toEqual(["dip", "houmous"]);
    });

    it("a put with fewer keys releases the dropped ones and keeps the rest", () => {
      const store = makeStore();
      store.putItem(item("a", "milk", ["dairy"]));
      store.putItem(item("a", "oat milk"));
      expect(store.getKeyOwner("milk")).toBeUndefined();
      expect(store.getKeyOwner("dairy")).toBeUndefined();
      expect(store.getKeyOwner("oat milk")).toBe("a");
    });

    it("a put by B of a key A holds moves it to B, and a later re-put of A without that key does not delete B's entry", () => {
      const store = makeStore();
      store.putItem(item("a", "chips", ["crisps"]));
      store.putItem(item("b", "b-name", ["crisps"]));
      expect(store.getKeyOwner("crisps")).toBe("b");
      store.putItem(item("a", "chips"));
      expect(store.getKeyOwner("crisps")).toBe("b");
      expect(store.getKeyOwner("chips")).toBe("a");
    });

    it("a put of the same ID under a different key frees the old key and claims the new one", () => {
      const store = makeStore();
      store.putItem(item("a", "kiwis"));
      store.putItem(item("a", "kiwy"));
      expect(store.getKeyOwner("kiwis")).toBeUndefined();
      expect(store.getKeyOwner("kiwy")).toBe("a");
      expect(store.getItem("a")?.key).toBe("kiwy");
    });

    it("two items that swap keys end up owning each other's, whichever is put first", () => {
      for (const order of [
        ["a", "b"],
        ["b", "a"],
      ] as const) {
        const store = makeStore();
        store.putItem(item("a", "x"));
        store.putItem(item("b", "y"));
        const next = { a: item("a", "y"), b: item("b", "x") };
        for (const id of order) store.putItem(next[id]);
        expect(store.getKeyOwner("x"), order.join()).toBe("b");
        expect(store.getKeyOwner("y"), order.join()).toBe("a");
      }
    });

    it("an item that takes a key from another item's extra keys leaves it there until that item is put again", () => {
      for (const order of [
        ["a", "b"],
        ["b", "a"],
      ] as const) {
        const store = makeStore();
        store.putItem(item("a", "old-a"));
        store.putItem(item("b", "name-b", ["shared"]));
        const next = { a: item("a", "shared"), b: item("b", "name-b") };
        for (const id of order) store.putItem(next[id]);
        expect(store.getKeyOwner("shared"), order.join()).toBe("a");
        expect(store.getKeyOwner("old-a"), order.join()).toBeUndefined();
        expect(store.getKeyOwner("name-b"), order.join()).toBe("b");
      }
    });

    it("removeItem drops only the keys the item still owns", () => {
      const store = makeStore();
      store.putItem(item("a", "chips", ["crisps"]));
      store.putItem(item("b", "salsa", ["crisps"]));
      store.removeItem("a");
      expect(store.getItem("a")).toBeUndefined();
      expect(store.getKeyOwner("chips")).toBeUndefined();
      expect(store.getKeyOwner("crisps")).toBe("b");
      expect(store.getKeyOwner("salsa")).toBe("b");
      store.removeItem("nope");
      expect(store.getKeyOwner("salsa")).toBe("b");
    });

    it("putting the same row again changes nothing", () => {
      const store = makeStore();
      store.putItem(item("a", "milk", ["dairy"]));
      store.putItem(item("a", "milk", ["dairy"]));
      expect(store.getKeyOwner("milk")).toBe("a");
      expect(store.getKeyOwner("dairy")).toBe("a");
    });

    it("returns copies the caller cannot use to change stored rows", () => {
      const store = makeStore();
      store.putItem(item("a", "milk"));
      const row = store.getItem("a") as ItemRow;
      row.name = "changed";
      row.extraKeys.push("x");
      expect(store.getItem("a")?.name).toBe("milk");
      expect(store.getKeyOwner("x")).toBeUndefined();
    });

    it("pointersTo lists the IDs of pointers aimed at a target, and follows a repoint", () => {
      const store = makeStore();
      store.putPointer({ id: "p1", target: "t1" });
      store.putPointer({ id: "p2", target: "t1" });
      store.putPointer({ id: "p3", target: "t2" });
      expect([...store.pointersTo("t1")].sort()).toEqual(["p1", "p2"]);
      expect(store.pointersTo("nobody")).toEqual([]);
      store.putPointer({ id: "p1", target: "t2" });
      expect(store.pointersTo("t1")).toEqual(["p2"]);
      expect([...store.pointersTo("t2")].sort()).toEqual(["p1", "p3"]);
      expect(store.getPointer("p1")).toEqual({ id: "p1", target: "t2" });
      expect(store.getPointer("zzz")).toBeUndefined();
    });

    it("keeps store rows by ID: none at first, put replaces, list returns every row", () => {
      const store = makeStore();
      const corner: StoreRow = {
        id: "corner",
        name: "Corner Shop",
        nameStamp: "s1",
        removedStamp: null,
      };
      expect(store.getStore("corner")).toBeUndefined();
      expect(store.listStores()).toEqual([]);
      store.putStore(corner);
      store.putStore({ id: "builtin-target", name: "Target", nameStamp: "", removedStamp: "r1" });
      expect(store.getStore("corner")).toEqual(corner);
      store.putStore({ ...corner, name: "Corner Market", nameStamp: "s2" });
      expect(store.getStore("corner")).toEqual({
        ...corner,
        name: "Corner Market",
        nameStamp: "s2",
      });
      expect([...store.listStores()].sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual([
        { id: "builtin-target", name: "Target", nameStamp: "", removedStamp: "r1" },
        { ...corner, name: "Corner Market", nameStamp: "s2" },
      ]);
      expect(store.getStore("nobody")).toBeUndefined();
    });

    it("returns a store copy the caller cannot use to change the stored row", () => {
      const store = makeStore();
      store.putStore({ id: "corner", name: "Corner Shop", nameStamp: "s1", removedStamp: null });
      const copy = store.getStore("corner") as StoreRow;
      copy.name = "changed";
      expect(store.getStore("corner")?.name).toBe("Corner Shop");
    });

    it("keeps an item's optional store fields exactly as put, and absent when not put", () => {
      const store = makeStore();
      store.putItem(item("a", "milk"));
      store.putItem({ ...item("b", "eggs"), storeId: "corner", storeStamp: "s9" });
      expect("storeId" in (store.getItem("a") as ItemRow)).toBe(false);
      expect("storeStamp" in (store.getItem("a") as ItemRow)).toBe(false);
      expect(store.getItem("b")).toMatchObject({ storeId: "corner", storeStamp: "s9" });
    });
  });
}
