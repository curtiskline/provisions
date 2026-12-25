import { describe, expect, it } from "vitest";
import { clampStamp } from "../../shared/clock.ts";
import type { AddRow } from "../../shared/model.ts";
import { MAX_IDS_PER_OP, type Op } from "../../shared/ops.ts";
import { applyOp, InvalidOperationError } from "../../shared/reducer.ts";
import { purchase, status } from "../../shared/status.ts";
import { MemoryStore } from "./memory-store.ts";
import {
  addOf,
  applyAll as applyAllTo,
  convergeOnSetup as convergeOn,
  op,
  stockedStore,
} from "./op-helpers.ts";

// These tests are about adds, so the items the adds name already exist.
const applyAll = (ops: Op[], store = stockedStore()) => applyAllTo(ops, store);
const convergeOnSetup = (setup: Op[], sequences: Op[][]) =>
  convergeOn(setup, sequences, stockedStore);

const A = "device-a";
const B = "device-b";
const H = 3_600_000;
// 2026-12-24 08:00 UTC as a base for readable times.
const T0 = Date.UTC(2026, 11, 24, 8, 0, 0);
const at = (hours: number) => T0 + hours * H;

describe("add rules", () => {
  it("an add creates one open add", () => {
    const store = applyAll([op.add(A, at(0), "a1", "item-milk", { note: "2", urgent: true })]);
    const { adds } = store.snapshot();
    expect(adds).toHaveLength(1);
    const row = adds[0] as AddRow;
    expect(row).toMatchObject({ id: "a1", itemId: "item-milk", note: "2", urgent: true });
    expect(row.checks).toEqual([]);
    expect(row.removedStamp).toBeNull();
    expect(status(row)).toBe("open");
    expect(purchase(row)).toBeNull();
  });

  it("checking the adds seen marks them checked and yields one purchase for the item and date", () => {
    const store = applyAll([
      op.add(A, at(0), "a1"),
      op.add(A, at(0.1), "a2"),
      op.check(A, at(1), ["a1", "a2"], "2026-12-24"),
    ]);
    const { adds } = store.snapshot();
    for (const row of adds) {
      expect(status(row)).toBe("checked");
      expect(purchase(row)).toEqual({
        itemId: "item-milk",
        date: "2026-12-24",
        deviceTime: at(1),
      });
    }
  });

  it("both devices check the same add on the same day: one purchase", () => {
    const { state } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [[op.check(A, at(1), ["a1"])], [op.check(B, at(1.5), ["a1"])]],
    );
    const row = addOf(state, "a1");
    expect(row.checks).toHaveLength(2);
    expect(status(row)).toBe("checked");
    expect(purchase(row)).toEqual({ itemId: "item-milk", date: "2026-12-24", deviceTime: at(1) });
  });

  it("un-checking the check seen returns the add to open and the purchase disappears", () => {
    const check = op.check(A, at(1), ["a1"]);
    const store = applyAll([
      op.add(A, at(0), "a1"),
      check,
      op.uncheck(A, at(2), [{ addId: "a1", checks: [check.id] }]),
    ]);
    const row = addOf(store.snapshot(), "a1");
    expect(status(row)).toBe("open");
    expect(purchase(row)).toBeNull();
  });

  it("remove and check on the same add leave it checked, in every arrival order", () => {
    const { state, orders } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [[op.remove(A, at(1), ["a1"])], [op.check(B, at(1), ["a1"])]],
    );
    expect(orders).toBe(2);
    expect(status(addOf(state, "a1"))).toBe("checked");
  });

  it("remove, then a check by the other device, then that device's un-check leave the add removed, in every arrival order", () => {
    const check = op.check(B, at(2), ["a1"]);
    const { state, orders } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [
        [op.remove(A, at(1), ["a1"])],
        [check, op.uncheck(B, at(3), [{ addId: "a1", checks: [check.id] }])],
      ],
    );
    expect(orders).toBe(3);
    expect(status(addOf(state, "a1"))).toBe("removed");
  });

  it("check, un-check, then remove leave the add removed in every arrival order", () => {
    const check = op.check(A, at(1), ["a1"]);
    const { state, orders } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [
        [check, op.uncheck(A, at(2), [{ addId: "a1", checks: [check.id] }])],
        [op.remove(B, at(3), ["a1"])],
      ],
    );
    expect(orders).toBe(3);
    expect(status(addOf(state, "a1"))).toBe("removed");
  });

  it("B checks offline at 09:59, A checks at 10:00 and un-checks at 10:01 seeing only its own check: still checked, B's purchase counted, in every arrival order", () => {
    const bCheck = op.check(B, at(1.983), ["a1"], "2026-12-24"); // 09:59
    const aCheck = op.check(A, at(2), ["a1"], "2026-12-24"); // 10:00
    const aUncheck = op.uncheck(A, at(2.0167), [{ addId: "a1", checks: [aCheck.id] }]); // 10:01
    const { state, orders } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [[bCheck], [aCheck, aUncheck]],
    );
    expect(orders).toBe(3);
    const row = addOf(state, "a1");
    expect(status(row)).toBe("checked");
    expect(purchase(row)?.deviceTime).toBe(at(1.983));
  });

  it("A removes an add; B, not having seen that, checks and un-checks it: the add stays removed, in every arrival order", () => {
    const check = op.check(B, at(2), ["a1"]);
    const { state } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [
        [op.remove(A, at(1), ["a1"])],
        [check, op.uncheck(B, at(3), [{ addId: "a1", checks: [check.id] }])],
      ],
    );
    expect(status(addOf(state, "a1"))).toBe("removed");
  });

  it("a stale device checking on Thursday an add checked on Monday: the purchase is dated Monday, in every arrival order", () => {
    const monday = op.check(A, Date.UTC(2026, 11, 21, 12), ["a1"], "2026-12-21");
    const thursday = op.check(B, Date.UTC(2026, 11, 24, 12), ["a1"], "2026-12-24");
    const { state } = convergeOnSetup([op.add(A, at(-100), "a1")], [[monday], [thursday]]);
    const row = addOf(state, "a1");
    expect(status(row)).toBe("checked");
    expect(purchase(row)?.date).toBe("2026-12-21");
  });

  it("an edit stamped while the add is checked is kept and shows after the un-check, in every arrival order", () => {
    const check = op.check(A, at(1), ["a1"]);
    const { state, orders } = convergeOnSetup(
      [op.add(A, at(0), "a1", "item-milk", { note: "1" })],
      [
        [check, op.uncheck(A, at(3), [{ addId: "a1", checks: [check.id] }])],
        [op.edit(B, at(2), ["a1"], { note: "2", urgent: true })],
      ],
    );
    expect(orders).toBe(3);
    const row = addOf(state, "a1");
    expect(status(row)).toBe("open");
    expect(row.note).toBe("2");
    expect(row.urgent).toBe(true);
  });

  it("remove and edit on the same add leave it removed, with the edit stored, in every arrival order", () => {
    const { state } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [[op.remove(A, at(1), ["a1"])], [op.edit(B, at(1.5), ["a1"], { note: "organic" })]],
    );
    const row = addOf(state, "a1");
    expect(status(row)).toBe("removed");
    expect(row.note).toBe("organic");
  });

  it("a note edit on one device and an urgent edit on the other both apply", () => {
    const { state } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [
        [op.edit(A, at(1), ["a1"], { note: "skim" })],
        [op.edit(B, at(1), ["a1"], { urgent: true })],
      ],
    );
    const row = addOf(state, "a1");
    expect(row.note).toBe("skim");
    expect(row.urgent).toBe(true);
  });

  it("last writer wins per field per add, by stamp, in every arrival order", () => {
    const { state } = convergeOnSetup(
      [op.add(A, at(0), "a1")],
      [
        [op.edit(A, at(1), ["a1"], { note: "first" })],
        [op.edit(B, at(2), ["a1"], { note: "second" })],
      ],
    );
    expect(addOf(state, "a1").note).toBe("second");
  });

  it("B adds b1 at 09:00; A adds a1 at 12:00 and checks only a1 at 13:00: b1 stays open in either arrival order", () => {
    const { state, orders } = convergeOnSetup(
      [],
      [[op.add(B, at(1), "b1")], [op.add(A, at(4), "a1"), op.check(A, at(5), ["a1"])]],
    );
    expect(orders).toBe(3);
    expect(status(addOf(state, "a1"))).toBe("checked");
    expect(status(addOf(state, "b1"))).toBe("open");
  });

  it("B adds b1 and removes it; A's unseen add a1 for the same item stays open, in every arrival order", () => {
    const { state } = convergeOnSetup(
      [],
      [[op.add(B, at(1), "b1"), op.remove(B, at(2), ["b1"])], [op.add(A, at(1.5), "a1")]],
    );
    expect(status(addOf(state, "b1"))).toBe("removed");
    expect(status(addOf(state, "a1"))).toBe("open");
  });

  it("B edits the note on a1 and b1; A, having seen only a1, checks it: b1 stays open and carries the note", () => {
    const { state } = convergeOnSetup(
      [op.add(A, at(0), "a1"), op.add(B, at(0.5), "b1")],
      [
        [op.check(A, at(2), ["a1"])],
        [op.edit(B, at(1), ["a1", "b1"], { note: "2, lactose-free" })],
      ],
    );
    expect(status(addOf(state, "a1"))).toBe("checked");
    const b1 = addOf(state, "b1");
    expect(status(b1)).toBe("open");
    expect(b1.note).toBe("2, lactose-free");
  });

  it("an operation naming an unknown add leaves state unchanged and is not an error", () => {
    const store = applyAll([op.add(A, at(0), "a1")]);
    const before = store.snapshot();
    const results = [
      applyOp(store, op.check(A, at(1), ["nope"])),
      applyOp(store, op.edit(A, at(1), ["nope"], { note: "x" })),
      applyOp(store, op.remove(A, at(1), ["nope"])),
      applyOp(store, op.uncheck(A, at(1), [{ addId: "nope", checks: ["check-x"] }])),
    ];
    expect(store.snapshot()).toEqual(before);
    for (const result of results) expect(result).toEqual({ outcome: "no-effect", changed: [] });
  });

  it("an operation naming known and unknown adds applies to the known ones", () => {
    const store = applyAll([op.add(A, at(0), "a1")]);
    const result = applyOp(store, op.check(A, at(1), ["nope", "a1"]));
    expect(result.outcome).toBe("applied");
    expect(result.changed).toEqual([{ table: "add", id: "a1" }]);
  });

  it("applying the same operation twice leaves state unchanged", () => {
    const check = op.check(A, at(1), ["a1"]);
    const ops = [
      op.add(A, at(0), "a1"),
      check,
      op.edit(B, at(1), ["a1"], { note: "x", urgent: true }),
      op.uncheck(A, at(2), [{ addId: "a1", checks: [check.id] }]),
      op.remove(B, at(3), ["a1"]),
    ];
    for (const next of ops) {
      const store = stockedStore();
      applyAll(ops.slice(0, ops.indexOf(next) + 1), store);
      const before = store.snapshot();
      const again = applyOp(store, next);
      expect(store.snapshot()).toEqual(before);
      expect(again).toEqual({ outcome: "no-effect", changed: [] });
    }
  });

  it("an add whose add ID already exists changes nothing, even with a different payload", () => {
    const store = applyAll([op.add(A, at(0), "a1", "item-milk", { note: "one" })]);
    const before = store.snapshot();
    const result = applyOp(
      store,
      op.add(B, at(1), "a1", "item-eggs", { note: "two", urgent: true }),
    );
    expect(result).toEqual({ outcome: "no-effect", changed: [] });
    expect(store.snapshot()).toEqual(before);
  });

  it("an edit older than the stored field stamp does not replace it", () => {
    const store = applyAll([
      op.add(A, at(0), "a1"),
      op.edit(A, at(5), ["a1"], { note: "late" }),
      op.edit(B, at(2), ["a1"], { note: "early" }),
    ]);
    expect(addOf(store.snapshot(), "a1").note).toBe("late");
  });

  it("an un-check naming a check that has not arrived yet still cancels it when it arrives", () => {
    const check = op.check(B, at(1), ["a1"]);
    const store = applyAll([
      op.add(A, at(0), "a1"),
      op.uncheck(A, at(2), [{ addId: "a1", checks: [check.id] }]),
      check,
    ]);
    expect(status(addOf(store.snapshot(), "a1"))).toBe("open");
  });

  it("a check it did not name still stands after an un-check", () => {
    const c1 = op.check(A, at(1), ["a1"]);
    const c2 = op.check(B, at(1.5), ["a1"]);
    const store = applyAll([
      op.add(A, at(0), "a1"),
      c1,
      c2,
      op.uncheck(A, at(2), [{ addId: "a1", checks: [c1.id] }]),
    ]);
    expect(status(addOf(store.snapshot(), "a1"))).toBe("checked");
  });

  it("re-applying a check whose ID is stored changes nothing, even with a different stamp", () => {
    const original = op.check(A, at(1), ["a1"]);
    const clamped = { ...original, stamp: clampStamp(original.stamp, at(0), 60_000) };
    const store = applyAll([op.add(A, at(0), "a1"), clamped]);
    const before = store.snapshot();
    const result = applyOp(store, original);
    expect(result).toEqual({ outcome: "no-effect", changed: [] });
    expect(store.snapshot()).toEqual(before);
    expect(addOf(before, "a1").checks[0]?.stamp).toBe(clamped.stamp);
  });

  it("an un-check still cancels a check whose stamp the server clamped", () => {
    const add = op.add(A, at(0), "a1");
    const farFuture = at(24 * 30);
    const check = op.check(A, farFuture, ["a1"]);
    const uncheck = op.uncheck(A, farFuture + 1, [{ addId: "a1", checks: [check.id] }]);
    const server = stockedStore();
    const serverSees = (next: typeof check) =>
      applyOp(server, { ...next, stamp: clampStamp(next.stamp, at(0), 300_000) });
    serverSees(add);
    serverSees(check);
    expect(status(addOf(server.snapshot(), "a1"))).toBe("checked");
    serverSees(uncheck);
    expect(status(addOf(server.snapshot(), "a1"))).toBe("open");
  });

  it("serialises to JSON and back unchanged", () => {
    const store = applyAll([op.add(A, at(0), "a1"), op.check(A, at(1), ["a1"])]);
    const snap = store.snapshot();
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
  });
});

describe("operation validation", () => {
  const store = () => applyAll([op.add(A, at(0), "a1")]);

  it("rejects an add without a name that names no item, and writes nothing", () => {
    const empty = new MemoryStore();
    expect(() => applyOp(empty, op.add(A, at(1), "a2", "item-gone"))).toThrow(
      InvalidOperationError,
    );
    expect(empty.snapshot().adds).toEqual([]);
  });

  it("accepts an add without a name for an item reached through a pointer", () => {
    const pointed = stockedStore(["item-milk"]);
    pointed.putPointer({ id: "item-old", target: "item-milk" });
    applyOp(pointed, op.add(A, at(1), "a2", "item-old"));
    expect(pointed.snapshot().adds).toHaveLength(1);
  });

  it("rejects an empty add-ID list", () => {
    expect(() => applyOp(store(), op.check(A, at(1), []))).toThrow(InvalidOperationError);
    expect(() => applyOp(store(), op.remove(A, at(1), []))).toThrow(InvalidOperationError);
    expect(() => applyOp(store(), op.edit(A, at(1), [], { note: "x" }))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), op.uncheck(A, at(1), []))).toThrow(InvalidOperationError);
  });

  it("rejects too many IDs", () => {
    const ids = Array.from({ length: MAX_IDS_PER_OP + 1 }, (_, i) => `x${i}`);
    expect(() => applyOp(store(), op.remove(A, at(1), ids))).toThrow(InvalidOperationError);
  });

  it("rejects an over-long note on add and edit", () => {
    const long = "n".repeat(501);
    expect(() => applyOp(store(), op.add(A, at(1), "a2", "item-milk", { note: long }))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), op.edit(A, at(1), ["a1"], { note: long }))).toThrow(
      InvalidOperationError,
    );
  });

  it("rejects an edit that changes nothing, a bad date and a malformed stamp", () => {
    expect(() => applyOp(store(), op.edit(A, at(1), ["a1"], {}))).toThrow(InvalidOperationError);
    expect(() => applyOp(store(), op.check(A, at(1), ["a1"], "24/12/2026"))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), { ...op.remove(A, at(1), ["a1"]), stamp: "garbage" })).toThrow(
      InvalidOperationError,
    );
  });

  it("rejects an unknown operation type and a malformed shape", () => {
    expect(() =>
      applyOp(store(), { ...op.remove(A, at(1), ["a1"]), type: "explode" } as never),
    ).toThrow(InvalidOperationError);
    expect(() => applyOp(store(), null as never)).toThrow(InvalidOperationError);
    expect(() =>
      applyOp(store(), { ...op.remove(A, at(1), ["a1"]), addIds: "a1" } as never),
    ).toThrow(InvalidOperationError);
  });

  it("an invalid operation changes nothing", () => {
    const s = store();
    const before = s.snapshot();
    expect(() => applyOp(s, op.check(A, at(1), ["a1"], "bad"))).toThrow(InvalidOperationError);
    expect(s.snapshot()).toEqual(before);
  });
});
