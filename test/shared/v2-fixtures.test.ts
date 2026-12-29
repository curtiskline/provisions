// These fixtures are frozen: never edit anything under test/fixtures/v2/ (and, as before, nothing
// under test/fixtures/v1/). They are what version 2 wrote, kept so that a later change cannot
// quietly make stored or wire data unreadable. A format change adds a v3 file beside them and
// either keeps v2 readable or refuses it on purpose (and then this test says so, instead of the
// fixture changing).
//
//   export.json      an export file as the tool writes it with stores: a custom store, a built-in
//                    store renamed, one removed, a custom store removed, an item that names that
//                    removed store, an item with no store, a pointer, adds with checks, a purchase
//   operations.json  one operation of every type, as a version 3 phone queues them, including the
//                    four store operations and an add that carries a storeId. Applied in order they
//                    give exactly the rows in export.json (apart from the purchase, which only an
//                    import writes)

import { describe, expect, it } from "vitest";
import {
  EXPORT_VERSION,
  parseExportText,
  splitIntoBatches,
  stableStringify,
} from "../../shared/export-format.ts";
import { NORMALIZE_VERSION } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { PROTOCOL_VERSION, parseSyncRequest, type SyncRequest } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import { status } from "../../shared/status.ts";
import { liveStores, storeIdOf } from "../../shared/stores.ts";
import exportText from "../fixtures/v2/export.json?raw";
import operationsText from "../fixtures/v2/operations.json?raw";
import { MemoryServerStore } from "./memory-server-store.ts";

const NOW = Date.UTC(2026, 11, 26, 9, 0, 0);

describe("version 2 export file", () => {
  const parsed = parseExportText(exportText, NOW);

  it("is a version 2 file that parses, passes restore validation and can be cut into batches", () => {
    expect(JSON.parse(exportText).version).toBe(2);
    // If the format moves on, this file must still read (or this test must say why it does not).
    expect(EXPORT_VERSION).toBeGreaterThanOrEqual(2);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.normalizeVersion).toBe(NORMALIZE_VERSION);
    expect(parsed.value.rekeyed).toBe(0);
    const split = splitIntoBatches(parsed.value.rows);
    expect(split.ok).toBe(true);
    if (split.ok) expect(split.value.map((batch) => Object.keys(batch)[0])[0]).toBe("stores");
  });

  it("reads back exactly the rows it holds, stores included", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const stored = (JSON.parse(exportText) as { rows: Record<string, unknown> }).rows;
    expect(parsed.value.rows.stores).toEqual(stored.stores);
    expect(parsed.value.rows.items).toEqual(stored.items);
    expect(stableStringify(parsed.value.rows)).toBe(stableStringify(stored));
  });

  it("holds the stores it shows: a custom one, a renamed and a removed built-in, a removed custom one", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const byId = Object.fromEntries(parsed.value.rows.stores.map((row) => [row.id, row]));
    expect(Object.keys(byId)).toEqual([
      "builtin-drugstore",
      "builtin-target",
      "store-bakery",
      "store-corner",
    ]);
    expect(byId["store-corner"]).toMatchObject({ name: "Corner Shop", removedStamp: null });
    expect(byId["builtin-target"]).toMatchObject({ name: "Costco", removedStamp: null });
    // A built-in removed with no rename has no name stamp.
    expect(byId["builtin-drugstore"]).toMatchObject({ name: "Drugstore", nameStamp: "" });
    expect(byId["builtin-drugstore"]?.removedStamp).not.toBeNull();
    expect(byId["store-bakery"]?.removedStamp).not.toBeNull();
    expect(liveStores(parsed.value.rows.stores).map((store) => store.name)).toEqual([
      "Grocery Store",
      "Corner Shop",
      "Costco",
    ]);
  });

  it("holds the items it shows: in stores, in a removed store (read as the default), and in none", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const { items, stores } = parsed.value.rows;
    const live = liveStores(stores);
    const where = Object.fromEntries(items.map((item) => [item.id, storeIdOf(item, live)]));
    expect(where).toEqual({
      "item-batteries": "builtin-target",
      "item-bread": "builtin-grocery",
      "item-flour": "builtin-grocery",
      "item-milk": "store-corner",
    });
    const bread = items.find((item) => item.id === "item-bread");
    expect(bread?.storeId).toBe("store-bakery");
    const flour = items.find((item) => item.id === "item-flour");
    expect(flour).not.toHaveProperty("storeId");
    expect(flour).not.toHaveProperty("storeStamp");
  });

  it("holds a combined item with a pointer, open, checked and removed adds, and a purchase", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const { pointers, adds, purchases } = parsed.value.rows;
    expect(pointers).toEqual([{ id: "item-skim", target: "item-milk" }]);
    expect(purchases).toHaveLength(1);
    const byId = Object.fromEntries(adds.map((add) => [add.id, status(add)]));
    expect(byId).toEqual({
      "add-batteries": "open",
      "add-bread": "open",
      "add-flour": "open",
      "add-milk": "checked",
      "add-milk-again": "open",
      "add-skim": "removed",
    });
  });
});

describe("version 2 operations", () => {
  const ops = JSON.parse(operationsText) as Op[];

  it("has one operation of every type, including the four store operations", () => {
    expect(new Set(ops.map((op) => op.type))).toEqual(
      new Set([
        "add",
        "edit",
        "check",
        "uncheck",
        "remove",
        "rename",
        "combine",
        "dont-suggest",
        "set-store",
        "store-add",
        "store-rename",
        "store-remove",
      ]),
    );
    expect(ops.every((op) => op.protocol === 3)).toBe(true);
    // The protocol the fixture was written under still reads; a later one must say so here.
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(3);
    expect(ops.some((op) => op.type === "add" && op.storeId !== undefined)).toBe(true);
  });

  it("every operation passes request validation and applies, in order, to exactly the rows of the export", () => {
    const store = new MemoryServerStore();
    const request: SyncRequest = {
      protocol: PROTOCOL_VERSION,
      epoch: store.getEpoch(),
      deviceId: "device-a",
      householdId: "household",
      operations: ops,
      cursor: 0,
    };
    const wire = parseSyncRequest(JSON.parse(JSON.stringify(request)));
    expect(wire).not.toBeNull();
    const response = applySync(store, wire as SyncRequest, { now: NOW });
    if (response.kind !== "ok") throw new Error(`expected ok, got ${response.kind}`);
    expect(response.outcomes.map((outcome) => outcome.status)).toEqual(ops.map(() => "applied"));

    const rows = store.snapshot();
    const file = (JSON.parse(exportText) as { rows: Record<string, unknown> }).rows;
    expect(stableStringify(rows.items)).toBe(stableStringify(file.items));
    expect(stableStringify(rows.pointers)).toBe(stableStringify(file.pointers));
    expect(stableStringify(rows.adds)).toBe(stableStringify(file.adds));
    expect(stableStringify(rows.stores)).toBe(stableStringify(file.stores));
  });
});
