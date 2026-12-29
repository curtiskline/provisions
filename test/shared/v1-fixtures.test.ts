// These fixtures are frozen: never edit anything under test/fixtures/v1/. They are what version 1
// wrote, kept so that a later change cannot quietly make stored or wire data unreadable. A format
// change adds a v2 file beside them and either keeps v1 readable or refuses it on purpose (and
// then this test says so, instead of the fixture changing).
//
//   export.json      an export file as the tool wrote it before `normalizeVersion` existed
//   operations.json  one operation of every type, as a version-1 phone queues them

import { describe, expect, it } from "vitest";
import { parseExportText, splitIntoBatches } from "../../shared/export-format.ts";
import { NORMALIZE_VERSION } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { PROTOCOL_VERSION, parseSyncRequest, type SyncRequest } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import { status } from "../../shared/status.ts";
import { DEFAULT_STORE_ID, liveStores, storeIdOf } from "../../shared/stores.ts";
import exportText from "../fixtures/v1/export.json?raw";
import operationsText from "../fixtures/v1/operations.json?raw";
import { MemoryServerStore } from "./memory-server-store.ts";

const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
describe("version 1 export file", () => {
  const parsed = parseExportText(exportText, NOW);

  it("parses and passes restore validation, and can be cut into batches", () => {
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(splitIntoBatches(parsed.value.rows).ok).toBe(true);
  });

  it("is read as written under match-key rules version 1, and re-keyed to the current ones", () => {
    expect(JSON.parse(exportText).normalizeVersion).toBeUndefined();
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.normalizeVersion).toBe(NORMALIZE_VERSION);
    // The file's keys already agree with the current rules, so nothing needed to change.
    expect(parsed.value.rekeyed).toBe(0);
    const stored = (JSON.parse(exportText) as { rows: { items: unknown[] } }).rows.items;
    expect(parsed.value.rows.items).toEqual(stored);
  });

  it("holds what the file shows: a combined item, a pointer, open and checked adds, a purchase", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const { items, pointers, adds, purchases } = parsed.value.rows;
    expect(items.map((item) => item.name)).toEqual(["Plain flour", "Milk"]);
    expect(items[1]?.extraKeys).toEqual(["skim milk"]);
    expect(pointers).toEqual([{ id: "item-skim", target: "item-milk" }]);
    expect(purchases).toHaveLength(1);
    const byId = Object.fromEntries(adds.map((add) => [add.id, status(add)]));
    expect(byId).toEqual({
      "add-flour": "open",
      "add-milk": "checked",
      "add-milk-again": "open",
      "add-skim": "removed",
    });
  });
});

describe("version 1 export file, read by the tool that writes version 2", () => {
  it("has no stores key, reads as a file with none, and every item reads as in the default store", () => {
    expect(JSON.parse(exportText).version).toBe(1);
    expect(Object.hasOwn(JSON.parse(exportText).rows, "stores")).toBe(false);
    const parsed = parseExportText(exportText, NOW);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.version).toBe(2);
    expect(parsed.value.rows.stores).toEqual([]);
    const live = liveStores(parsed.value.rows.stores);
    expect(live.map((store) => store.name)).toEqual(["Grocery Store", "Drugstore", "Target"]);
    for (const item of parsed.value.rows.items) {
      expect(item).not.toHaveProperty("storeId");
      expect(storeIdOf(item, live)).toBe(DEFAULT_STORE_ID);
    }
    // And it can still be sent: the first batch is items, since there are no stores to send.
    const split = splitIntoBatches(parsed.value.rows);
    expect(split.ok && Object.keys(split.value[0] ?? {})[0]).toBe("items");
  });
});

describe("version 1 operations", () => {
  const ops = JSON.parse(operationsText) as Op[];

  it("has one operation of every type", () => {
    expect(new Set(ops.map((op) => op.type))).toEqual(
      new Set(["add", "edit", "check", "uncheck", "remove", "rename", "combine", "dont-suggest"]),
    );
    expect(ops.every((op) => op.protocol === 1)).toBe(true);
  });

  it("every operation passes request validation and applies, in order, through the server", () => {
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
    expect(rows.items.map((item) => item.name)).toEqual(["Plain flour", "Milk"]);
    expect(rows.pointers).toEqual([{ id: "item-skim", target: "item-milk" }]);
    const byId = Object.fromEntries(rows.adds.map((add) => [add.id, status(add)]));
    expect(byId).toEqual({
      "add-flour": "open",
      "add-milk": "checked",
      "add-milk-again": "open",
      "add-skim": "removed",
    });
  });
});
