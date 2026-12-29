import { runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { freshHousehold, type HouseholdStub, makeReady } from "./helpers.ts";

const KEYS = ["adds", "bytes", "items", "purchases", "sequence", "stores"];

/** Rows written straight into the object, the way the tests of the store do. */
async function seed(stub: HouseholdStub) {
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    for (const [id, data] of [
      ["add-1", { note: "private note one" }],
      ["add-2", { note: "private note two", removed: "stamp" }],
      ["add-3", { note: "private note three", checks: ["c"] }],
    ] as const) {
      sql.exec("INSERT INTO adds (id, data) VALUES (?, ?)", id, JSON.stringify(data));
    }
    for (const id of ["item-1", "item-2"]) {
      sql.exec(
        "INSERT INTO items (id, data) VALUES (?, ?)",
        id,
        JSON.stringify({ name: "Secret" }),
      );
    }
    for (const id of ["store-1", "store-2"]) {
      sql.exec("INSERT INTO stores (id, data) VALUES (?, ?)", id, JSON.stringify({ name: "Shop" }));
    }
    sql.exec("INSERT INTO purchases (id, item_id, date) VALUES ('p1', 'item-1', '2026-01-01')");
    sql.exec("UPDATE meta SET sequence = 9");
  });
}

describe("adminCounts", () => {
  test("counts adds (removed and checked ones included), items, stores and purchases", async () => {
    const stub = freshHousehold();
    await makeReady(stub);
    await seed(stub);
    const counts = await stub.adminCounts();
    expect(counts).toMatchObject({ adds: 3, items: 2, stores: 2, purchases: 1, sequence: 9 });
    if ("error" in counts) throw new Error("unexpected error");
    expect(counts.bytes).toBeGreaterThan(0);
  });

  test("answers exactly six keys, all numbers", async () => {
    const stub = freshHousehold();
    await seed(stub);
    const counts = await stub.adminCounts();
    expect(Object.keys(counts).sort()).toEqual(KEYS);
    for (const value of Object.values(counts)) expect(typeof value).toBe("number");
  });

  test("a new object and an initialised empty one answer zeros (bytes aside)", async () => {
    for (const ready of [false, true]) {
      const stub = freshHousehold();
      if (ready) await makeReady(stub);
      const counts = await stub.adminCounts();
      expect(counts).toMatchObject({ adds: 0, items: 0, stores: 0, purchases: 0, sequence: 0 });
      expect(Object.keys(counts).sort()).toEqual(KEYS);
    }
  });
});
