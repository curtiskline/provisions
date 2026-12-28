import { describe, expect, it } from "vitest";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import type { LogEntry, ServerStore } from "../../shared/server-apply.ts";

function item(id: string, key: string): ItemRow {
  return {
    id,
    name: key,
    nameStamp: "s",
    key,
    extraKeys: [],
    dontSuggest: false,
    dontSuggestStamp: "",
  };
}

function add(id: string, itemId: string): AddRow {
  return {
    id,
    itemId,
    note: "",
    urgent: false,
    stamp: "s",
    deviceTime: 0,
    checks: [],
    cancelled: [],
    removedStamp: null,
    noteStamp: "s",
    urgentStamp: "s",
  };
}

function entry(opId: string, sequence: number, op: LogEntry["op"] = null): LogEntry {
  return { opId, deviceId: "device-a", op, sequence, outcome: { status: "applied" } };
}

/** Write a row and record it at the next sequence, as the apply function does. */
function writeAdd(store: ServerStore, id: string): number {
  store.putAdd(add(id, "item-1"));
  const sequence = store.nextSequence();
  store.recordRowChange("add", id, sequence);
  return sequence;
}

/**
 * What every ServerStore must do (the Durable Object over SQLite, the in-memory
 * one). The Store methods themselves are covered by describeStoreContract.
 */
export function describeServerStoreContract(name: string, makeStore: () => ServerStore): void {
  describe(`${name} server store contract`, () => {
    it("hands out strictly increasing sequence numbers", () => {
      const store = makeStore();
      const first = store.nextSequence();
      const second = store.nextSequence();
      const third = store.nextSequence();
      expect(first).toBeGreaterThan(0);
      expect(second).toBeGreaterThan(first);
      expect(third).toBeGreaterThan(second);
    });

    it("reads recorded rows after a cursor, in sequence order, up to the limit", () => {
      const store = makeStore();
      const s1 = writeAdd(store, "a1");
      const s2 = writeAdd(store, "a2");
      const s3 = writeAdd(store, "a3");
      const all = store.readChanges(0, 10);
      expect(all.map((c) => c.sequence)).toEqual([s1, s2, s3]);
      expect(all.map((c) => (c.row.row as AddRow).id)).toEqual(["a1", "a2", "a3"]);
      expect(all.every((c) => c.row.table === "add")).toBe(true);
      expect(store.readChanges(s1, 10).map((c) => c.sequence)).toEqual([s2, s3]);
      expect(store.readChanges(0, 2).map((c) => c.sequence)).toEqual([s1, s2]);
      expect(store.readChanges(s3, 10)).toEqual([]);
    });

    it("a row has one entry: recording it again moves it to the later sequence", () => {
      const store = makeStore();
      const s1 = writeAdd(store, "a1");
      const s2 = writeAdd(store, "a2");
      const s3 = store.nextSequence();
      store.recordRowChange("add", "a1", s3);
      const changes = store.readChanges(0, 10);
      expect(changes.map((c) => c.sequence)).toEqual([s2, s3]);
      expect(changes.map((c) => (c.row.row as AddRow).id)).toEqual(["a2", "a1"]);
      expect(store.readChanges(s1, 10).map((c) => c.sequence)).toEqual([s2, s3]);
    });

    it("returns each row as it is stored now", () => {
      const store = makeStore();
      writeAdd(store, "a1");
      store.putAdd({ ...add("a1", "item-1"), note: "changed" });
      const [only] = store.readChanges(0, 10);
      expect(only?.row.row).toMatchObject({ note: "changed" });
    });

    it("a pointer change for an ID drops that ID's item entry: a combined-away item is not returned", () => {
      const store = makeStore();
      store.putItem(item("x", "oat milk"));
      store.recordRowChange("item", "x", store.nextSequence());
      store.putItem(item("y", "milk"));
      store.recordRowChange("item", "y", store.nextSequence());
      // x is combined into y: x stops being an item row and becomes a pointer row.
      store.removeItem("x");
      store.putPointer({ id: "x", target: "y" });
      store.recordRowChange("pointer", "x", store.nextSequence());
      const changes = store
        .readChanges(0, 10)
        .map((c) => [c.row.table, (c.row.row as { id: string }).id]);
      expect(changes).toEqual([
        ["item", "y"],
        ["pointer", "x"],
      ]);
    });

    it("carries imported purchases", () => {
      const store = makeStore();
      store.putPurchase({ id: "p1", itemId: "item-1", date: "2026-12-01" });
      store.recordRowChange("purchase", "p1", store.nextSequence());
      const [only] = store.readChanges(0, 10);
      expect(only?.row).toEqual({
        table: "purchase",
        row: { id: "p1", itemId: "item-1", date: "2026-12-01" },
      });
    });

    it("looks up a log entry by operation ID and refuses to overwrite one", () => {
      const store = makeStore();
      expect(store.getLogEntry("op-1")).toBeUndefined();
      store.appendLog(entry("op-1", 5));
      store.appendLog(entry("op-2", 6, null));
      expect(store.getLogEntry("op-1")).toEqual(entry("op-1", 5));
      expect(store.getLogEntry("op-2")?.op).toBeNull();
      expect(() => store.appendLog(entry("op-1", 9))).toThrow();
      expect(store.getLogEntry("op-1")?.sequence).toBe(5);
    });

    it("keeps what a transaction wrote when it finishes, and returns its value", () => {
      const store = makeStore();
      const value = store.transaction(() => {
        writeAdd(store, "a1");
        store.appendLog(entry("op-1", 1));
        return 42;
      });
      expect(value).toBe(42);
      expect(store.getAdd("a1")).toBeDefined();
      expect(store.getLogEntry("op-1")).toBeDefined();
      expect(store.readChanges(0, 10)).toHaveLength(1);
    });

    it("leaves nothing of a transaction that throws: rows, entries and log", () => {
      const store = makeStore();
      writeAdd(store, "keep");
      expect(() =>
        store.transaction(() => {
          writeAdd(store, "a1");
          store.putItem(item("i1", "milk"));
          store.appendLog(entry("op-1", 9));
          throw new Error("disk full");
        }),
      ).toThrow("disk full");
      expect(store.getAdd("a1")).toBeUndefined();
      expect(store.getItem("i1")).toBeUndefined();
      expect(store.getKeyOwner("milk")).toBeUndefined();
      expect(store.getLogEntry("op-1")).toBeUndefined();
      expect(store.readChanges(0, 10).map((c) => (c.row.row as AddRow).id)).toEqual(["keep"]);
    });

    it("records and pulls a store row like any other, and a rewrite moves it to the later sequence", () => {
      const store = makeStore();
      const corner = { id: "corner", name: "Corner Shop", nameStamp: "s1", removedStamp: null };
      store.putStore(corner);
      const first = store.nextSequence();
      store.recordRowChange("store", "corner", first);
      expect(store.readChanges(0, 10)).toEqual([
        { sequence: first, row: { table: "store", row: corner } },
      ]);
      const renamed = { ...corner, name: "Corner Market", nameStamp: "s2" };
      store.putStore(renamed);
      const second = store.nextSequence();
      store.recordRowChange("store", "corner", second);
      expect(store.readChanges(0, 10)).toEqual([
        { sequence: second, row: { table: "store", row: renamed } },
      ]);
    });
  });
}
