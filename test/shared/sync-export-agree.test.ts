// What sync accepts, a backup must be able to hold. Each test sends operations through the real
// server code and then runs the export file's own row checks over the rows the server ended up
// with. One odd value that sync kept but the export refused would make every later backup fail.

import { describe, expect, it } from "vitest";
import { checkStore, validateRows } from "../../shared/export-format.ts";
import type { ItemRow, StoreRow } from "../../shared/model.ts";
import { MAX_NAME_LENGTH, MAX_NOTE_LENGTH } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { PROTOCOL_VERSION, type SyncOk } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import { MAX_STORE_NAME_LENGTH } from "../../shared/stores.ts";
import { MemoryServerStore } from "./memory-server-store.ts";
import { op } from "./op-helpers.ts";

const A = "device-a";
const NOW = 1_800_000_000_000;
const at = (seconds: number) => NOW + seconds * 1000;

function send(store: MemoryServerStore, ops: Op[]): SyncOk {
  const response = applySync(
    store,
    {
      protocol: PROTOCOL_VERSION,
      epoch: "epoch-1",
      deviceId: A,
      householdId: "",
      operations: ops,
      cursor: 0,
    },
    { now: NOW },
  );
  if (response.kind !== "ok") throw new Error(`expected ok, got ${response.kind}`);
  return response;
}

/** The export's verdict on what the server holds: null when the rows pass, else the error. */
function exportProblem(store: MemoryServerStore): string | null {
  const { items, pointers, adds, stores } = store.snapshot();
  const checked = validateRows({ items, pointers, adds, purchases: [], stores }, "rows", NOW);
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
    const { items, pointers, adds, stores } = store.snapshot();
    const checked = validateRows({ items, pointers, adds, purchases: [], stores }, "rows", NOW);
    if (!checked.ok) throw new Error(checked.error);
    expect(checked.value.items).toEqual(items);
    expect(JSON.stringify(checked.value.items)).toBe(JSON.stringify(items));
    // An item that never had a store gets no store keys from the checks.
    const plain = { ...(items[0] as ItemRow) };
    delete plain.storeId;
    delete plain.storeStamp;
    const again = validateRows(
      { items: [plain], pointers: [], adds: [], purchases: [], stores: [] },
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
        { items: [bad], pointers: [], adds: [], purchases: [], stores: [] },
        "rows",
        NOW,
      );
      expect(checked.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("store rows: what the reducer stores, a backup holds unchanged", () => {
  // Names that clean differently from how they were typed, and some that are only just allowed.
  const typed: [string, string][] = [
    ["plain", "Corner Shop"],
    ["padded and spaced", "  Alpha \t  Shop  "],
    ["a control character", "Bravo\u0085\u0007Shop"],
    ["a zero-width space", "Charlie\u200bShop"],
    ["a soft hyphen", "Delta\u00adShop"],
    ["a direction mark", "\u202eEcho Shop"],
    ["joiners kept (an emoji sequence)", "Family \ud83d\udc69\u200d\ud83d\udc67 Mart"],
    ["a non-joiner kept", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"],
    ["accents", "Caf\u00e9 d\u2019Or"],
    ["full-width letters", "\uff21\uff22\uff23 Market"],
    ["only digits", "7"],
    ["the longest name", "n".repeat(MAX_STORE_NAME_LENGTH)],
    ["longest after cleaning", `${"m".repeat(MAX_STORE_NAME_LENGTH)}\u200b\u200b   `],
  ];

  function checkAll(rows: StoreRow[]): void {
    for (const row of rows) {
      const checked = checkStore(row, "stores", { now: NOW, stamps: "reject" });
      expect(checked, row.id).toEqual(row);
      expect(JSON.stringify(checked), row.id).toBe(JSON.stringify(row));
    }
  }

  it("every kind of name, added and renamed, passes the store checks unchanged", () => {
    const store = new MemoryServerStore();
    const ops: Op[] = [];
    typed.forEach(([, name], n) => {
      const id = `store-${n}`;
      ops.push(op.storeAdd(A, at(n + 1), id, name));
    });
    const response = send(store, ops);
    for (const outcome of response.outcomes) expect(outcome.status).toBe("applied");
    const rows = store.snapshot().stores;
    expect(rows).toHaveLength(typed.length);
    checkAll(rows);
    expect(exportProblem(store)).toBeNull();
    // Renaming every one of them keeps them exportable too.
    const renames = typed.map(([, name], n) => op.storeRename(A, at(100 + n), `store-${n}`, name));
    send(store, renames);
    checkAll(store.snapshot().stores);
    expect(exportProblem(store)).toBeNull();
  });

  it("built-in stores renamed or removed, a removed custom store, and the order of arrival, all pass", () => {
    const store = new MemoryServerStore();
    send(store, [
      op.storeRename(A, at(1), "builtin-target", "  Costco  "),
      op.storeRemove(A, at(2), "builtin-drugstore"),
      op.storeRename(A, at(3), "builtin-grocery", "Groceries"),
      op.storeAdd(A, at(4), "store-corner", "Corner Shop"),
      op.storeRemove(A, at(5), "store-corner"),
      // A removed custom store may still be renamed (it is stored without a name-taken check).
      op.storeRename(A, at(6), "store-corner", "Costco"),
      // Removed before it was renamed, and the removal row of a built-in with no name stamp.
      op.storeRemove(A, at(7), "builtin-target"),
    ]);
    const rows = store.snapshot().stores;
    expect(rows.map((row) => row.id)).toEqual([
      "builtin-drugstore",
      "builtin-grocery",
      "builtin-target",
      "store-corner",
    ]);
    // The removal row of a built-in with no other write has no name stamp: the file allows it.
    expect(rows.find((row) => row.id === "builtin-drugstore")?.nameStamp).toBe("");
    checkAll(rows);
    expect(exportProblem(store)).toBeNull();
  });

  it("a stamp the server pulled back from the future is a stamp the file accepts", () => {
    const store = new MemoryServerStore();
    const far = op.storeAdd(A, at(60 * 60 * 24), "store-late", "Late Shop");
    send(store, [far]);
    checkAll(store.snapshot().stores);
    expect(exportProblem(store)).toBeNull();
  });

  it("the limits the reducer enforces are the limits the file enforces", () => {
    const store = new MemoryServerStore();
    const adds: Op[] = Array.from({ length: 60 }, (_, n) =>
      op.storeAdd(A, at(n + 1), `store-${n}`, `Shop ${n}`),
    );
    const response = send(store, adds);
    const applied = response.outcomes.filter((o) => o.status === "applied").length;
    // 3 built-ins live, so 27 more fit; the rest are set aside by the live limit.
    expect(applied).toBe(27);
    expect(exportProblem(store)).toBeNull();
  });
});
