// What sync accepts, a backup must be able to hold. Each test sends operations through the real
// server code and then runs the export file's own row checks over the rows the server ended up
// with. One odd value that sync kept but the export refused would make every later backup fail.

import { describe, expect, it } from "vitest";
import { validateRows } from "../../shared/export-format.ts";
import type { ItemRow } from "../../shared/model.ts";
import { MAX_NAME_LENGTH, MAX_NOTE_LENGTH } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { PROTOCOL_VERSION, type SyncOk } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import { MemoryServerStore } from "./memory-server-store.ts";
import { op } from "./op-helpers.ts";

const A = "device-a";
const NOW = 1_800_000_000_000;
const at = (seconds: number) => NOW + seconds * 1000;

function send(store: MemoryServerStore, ops: Op[]): SyncOk {
  const response = applySync(
    store,
    { protocol: PROTOCOL_VERSION, epoch: "epoch-1", deviceId: A, operations: ops, cursor: 0 },
    { now: NOW },
  );
  if (response.kind !== "ok") throw new Error(`expected ok, got ${response.kind}`);
  return response;
}

/** The export's verdict on what the server holds: null when the rows pass, else the error. */
function exportProblem(store: MemoryServerStore): string | null {
  const { items, pointers, adds } = store.snapshot();
  const checked = validateRows({ items, pointers, adds, purchases: [] }, "rows", NOW);
  return checked.ok ? null : checked.error;
}

function milk(): Op {
  return op.addTyped(A, at(1), "a1", "item-milk", "Milk");
}

function seeded(): MemoryServerStore {
  const store = new MemoryServerStore();
  send(store, [milk()]);
  expect(exportProblem(store)).toBeNull();
  return store;
}

const statuses = (response: SyncOk) => response.outcomes.map((o) => o.status);

describe("a value sync cannot keep because a backup cannot hold it (refused)", () => {
  it("a check date that is not a real calendar date", () => {
    for (const date of ["2026-02-31", "2026-13-01", "0000-00-00", "2026-00-10"]) {
      const store = seeded();
      const response = send(store, [op.check(A, at(2), ["a1"], date)]);
      expect(statuses(response), date).toEqual(["quarantined"]);
      expect(exportProblem(store), date).toBeNull();
    }
  });

  it("an ID outside the alphabet or over 64 characters", () => {
    const bad = ["has space", "caf\u00e9", "a/b", "x".repeat(65)];
    for (const id of bad) {
      const store = seeded();
      const response = send(store, [
        op.addTyped(A, at(2), id, "item-eggs", "Eggs"),
        op.addTyped(A, at(3), "a3", id, "Rice"),
        op.check(A, at(4), ["a1"]),
      ]);
      expect(statuses(response), id).toEqual(["quarantined", "quarantined", "applied"]);
      expect(exportProblem(store), id).toBeNull();
    }
  });

  it("an operation ID that becomes a check ID, and a cancelled check ID", () => {
    const store = seeded();
    const badCheck = { ...op.check(A, at(2), ["a1"]), id: "not valid!" };
    const badUncheck = op.uncheck(A, at(3), [{ addId: "a1", checks: ["not valid!"] }]);
    expect(statuses(send(store, [badCheck, badUncheck]))).toEqual(["quarantined", "quarantined"]);
    expect(exportProblem(store)).toBeNull();
  });

  it("a device ID outside the alphabet inside a stamp", () => {
    const store = seeded();
    const odd = op.edit("device with space", at(2), ["a1"], { note: "2" });
    expect(statuses(send(store, [odd]))).toEqual(["quarantined"]);
    expect(exportProblem(store)).toBeNull();
  });

  it("a control character in an item name is stored as a space, on add and on rename", () => {
    for (const bad of ["\u0085", "\u001f", "\u0000", "\u007f"]) {
      const store = seeded();
      const response = send(store, [
        op.addTyped(A, at(2), "a2", "item-x", `Brown${bad}${bad}rice`),
        op.rename(A, at(3), "item-milk", `Whole${bad}milk`),
      ]);
      expect(statuses(response), JSON.stringify(bad)).toEqual(["applied", "applied"]);
      expect(store.getItem("item-x")?.name).toBe("Brown rice");
      expect(store.getItem("item-milk")?.name).toBe("Whole milk");
      expect(exportProblem(store), JSON.stringify(bad)).toBeNull();
    }
  });

  it("a control character in a note is stored as a space, on add and on edit", () => {
    for (const bad of ["\u0085", "\u001f", "\u0000", "\r"]) {
      const store = seeded();
      const response = send(store, [
        op.addTyped(A, at(2), "a2", "item-eggs", "Eggs", { note: `2${bad}dozen` }),
        op.edit(A, at(3), ["a1"], { note: `1${bad}litre\nfresh` }),
      ]);
      expect(statuses(response), JSON.stringify(bad)).toEqual(["applied", "applied"]);
      expect(store.getAdd("a2")?.note).toBe("2 dozen");
      expect(store.getAdd("a1")?.note).toBe("1 litre\nfresh");
      expect(exportProblem(store), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("what sync accepts, a backup holds (every operation type, awkward but valid values)", () => {
  it("rows built from a varied set of valid operations all pass the export checks", () => {
    const store = new MemoryServerStore();
    const longName = "n".repeat(MAX_NAME_LENGTH);
    const longNote = `${"l".repeat(MAX_NOTE_LENGTH - 9)}\n\tend 2/3`;
    const longId = "i".repeat(64);
    const check = op.check(A, at(10), ["a1", "a2"], "2024-02-29");
    const check2 = op.check(A, at(11), ["a3"], "2026-12-31");
    const ops: Op[] = [
      op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(A, at(2), "a2", "item-cafe", "Caf\u00e9 cr\u00e8me br\u00fbl\u00e9e", {
        note: "2 \u00bd cups",
      }),
      op.addTyped(A, at(3), "a3", "item-emoji", "Mangoes \ud83e\udd6d\ud83c\udf4b", {
        urgent: true,
      }),
      op.addTyped(A, at(4), "a4", "item-long", longName, { note: longNote }),
      op.addTyped(A, at(5), longId, longId.replace(/i/g, "j"), "Hummus"),
      op.addTyped(A, at(6), "a6", "item-milk-dup", "milk"),
      op.addTyped(A, at(7), "a7", "item-ws", "  Flour \t  plain  "),
      op.addTyped(A, at(8), "a8", "item-quote", "Baker\u2019s yeast!"),
      op.add(A, at(9), "a9", "item-milk", { note: "Z\u00fcrich\u2014" }),
      check,
      check2,
      op.edit(A, at(12), ["a1", "a2"], { note: longNote, urgent: true }),
      op.edit(A, at(13), ["a9"], { urgent: false }),
      op.rename(A, at(14), "item-cafe", "Caf\u00e9 au lait \ud83d\ude00"),
      op.dontSuggest(A, at(15), "item-emoji", true),
      op.combine(A, at(16), "item-quote", "item-ws"),
      op.uncheck(A, at(17), [{ addId: "a1", checks: [check.id] }]),
      op.remove(A, at(18), ["a6", "a7"]),
      // Stores: an item's store (an unknown ID is fine), a typed add that carries one, and the four
      // store operations. The rows that carry a store are the items; store rows are not exported yet.
      op.addTyped(A, at(19), "a19", "item-bandages", "Bandages", { storeId: "builtin-drugstore" }),
      op.setStore(A, at(20), "item-milk", "store-that-never-was"),
      op.storeAdd(A, at(21), "store-corner", "Corner Shop"),
      op.storeRename(A, at(22), "store-corner", "Corner Market"),
      op.storeRename(A, at(23), "builtin-target", "Costco"),
      op.storeRemove(A, at(24), "builtin-drugstore"),
      op.storeRemove(A, at(25), "store-corner"),
    ];
    const response = send(store, ops);
    expect(statuses(response)).toEqual(ops.map(() => "applied"));
    expect(exportProblem(store)).toBeNull();
  });

  it("an item's store survives the export checks exactly (both fields, or neither key at all)", () => {
    const store = new MemoryServerStore();
    send(store, [
      op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(A, at(2), "a2", "item-bandages", "Bandages", { storeId: "builtin-drugstore" }),
      op.setStore(A, at(3), "item-milk", "builtin-target"),
    ]);
    const { items, pointers, adds } = store.snapshot();
    const checked = validateRows({ items, pointers, adds, purchases: [] }, "rows", NOW);
    if (!checked.ok) throw new Error(checked.error);
    expect(checked.value.items).toEqual(items);
    expect(JSON.stringify(checked.value.items)).toBe(JSON.stringify(items));
    // An item that never had a store gets no store keys from the checks.
    const plain = { ...(items[0] as ItemRow) };
    delete plain.storeId;
    delete plain.storeStamp;
    const again = validateRows(
      { items: [plain], pointers: [], adds: [], purchases: [] },
      "rows",
      NOW,
    );
    if (!again.ok) throw new Error(again.error);
    expect(Object.keys(again.value.items[0] as ItemRow)).not.toContain("storeId");
    expect(Object.keys(again.value.items[0] as ItemRow)).not.toContain("storeStamp");
  });

  it("an item row with only one of its two store fields, or a bad store ID or stamp, is refused", () => {
    const store = new MemoryServerStore();
    send(store, [op.addTyped(A, at(1), "a1", "item-milk", "Milk", { storeId: "builtin-target" })]);
    const [item] = store.snapshot().items as [ItemRow];
    for (const bad of [
      { ...item, storeStamp: undefined },
      { ...item, storeId: undefined },
      { ...item, storeId: "has space" },
      { ...item, storeId: 7 },
      { ...item, storeStamp: "junk" },
      { ...item, storeStamp: "" },
    ]) {
      const checked = validateRows(
        { items: [bad], pointers: [], adds: [], purchases: [] },
        "rows",
        NOW,
      );
      expect(checked.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});
