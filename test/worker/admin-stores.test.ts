// Store rows through the admin routes: the export pages them last, an import batch writes them (with
// their change entries) and refuses a bad one whole, a wipe leaves only the built-in stores, and the
// data check flags a malformed store ID on an item but not one that names a removed store.

import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { formatStamp } from "../../shared/clock.ts";
import { MAX_BATCH_ROWS, parseExportText } from "../../shared/export-format.ts";
import { MAX_CUSTOM_STORE_ROWS } from "../../shared/limits.ts";
import type { ItemRow, StoreRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import { BUILTIN_STORES, liveStores } from "../../shared/stores.ts";
import V1_EXPORT from "../fixtures/v1/export.json?raw";
import V2_EXPORT from "../fixtures/v2/export.json?raw";
import {
  admin,
  adminJson,
  exportRows,
  inHousehold,
  pullEverything,
  runCheck,
  runCheckIds,
  sendImport,
  tableCount,
} from "./admin-helpers.ts";
import {
  installFakePlunk,
  resetDatabase,
  resetHousehold,
  signIn,
  theHousehold,
} from "./helpers.ts";

resetDatabase();
resetHousehold();
const plunk = installFakePlunk();
void env;

const stamp = (n = 0) => formatStamp(1_700_000_000_000 + n, 0, "device-x");

const itemOf = (id: string, name: string, extra: Partial<ItemRow> = {}): ItemRow => ({
  id,
  name,
  nameStamp: stamp(),
  key: matchKey(name),
  extraKeys: [],
  dontSuggest: false,
  dontSuggestStamp: "",
  ...extra,
});

const storeOf = (id: string, name: string, removed = false): StoreRow => ({
  id,
  name,
  nameStamp: stamp(),
  removedStamp: removed ? stamp(1) : null,
});

const storeRows = () =>
  inHousehold(theHousehold(), (sql) =>
    sql.exec<{ id: string }>("SELECT id FROM stores ORDER BY id").toArray(),
  );

describe("stores in the export", () => {
  test("the export ends with the stores table, in ID order, and a store cursor is accepted", async () => {
    const stores = [storeOf("s-b", "Bakery"), storeOf("s-a", "Corner Shop", true)];
    await sendImport({ items: [itemOf("i1", "milk")], stores });
    const first = await adminJson<{ table: string; next: { table: string } | null }>("/export", {});
    expect(first.table).toBe("items");
    let cursor: unknown = { table: "purchases", after: "" };
    const page = await adminJson<{ table: string; rows: StoreRow[]; next: unknown }>("/export", {
      cursor,
    });
    // purchases is empty, so the cursor moves on to stores, the last table.
    expect(page).toMatchObject({ table: "purchases", next: { table: "stores", after: "" } });
    cursor = page.next;
    const last = await adminJson<{ table: string; rows: StoreRow[]; next: unknown }>("/export", {
      cursor,
    });
    expect(last.table).toBe("stores");
    expect(last.rows.map((row) => row.id)).toEqual(["s-a", "s-b"]);
    expect(last.next).toBeNull();
    expect((await exportRows()).stores).toEqual([stores[1], stores[0]]);
  });

  test("a store page is cut at the page size, with a cursor that continues after the last ID", async () => {
    const stores = Array.from({ length: 205 }, (_, n) =>
      storeOf(`s-${String(n).padStart(3, "0")}`, `Shop ${n}`),
    );
    await sendImport({ stores });
    const page = await adminJson<{ rows: StoreRow[]; next: { table: string; after: string } }>(
      "/export",
      { cursor: { table: "stores", after: "" } },
    );
    expect(page.rows).toHaveLength(200);
    expect(page.next).toEqual({ table: "stores", after: "s-199" });
    expect((await exportRows()).stores).toHaveLength(205);
  });
});

describe("store rows in an import batch", () => {
  test("are written with their change entries, counted, and sent to a fresh phone", async () => {
    await adminJson("/import/begin");
    const stores = [storeOf("s-corner", "Corner Shop"), storeOf("builtin-target", "Costco")];
    const answer = await adminJson<{ counts: { stores: number; unchanged: number } }>(
      "/import/batch",
      { stores },
    );
    expect(answer.counts).toMatchObject({ stores: 2, unchanged: 0 });
    // The same batch again changes nothing and says so.
    const again = await adminJson<{ counts: { stores: number; unchanged: number } }>(
      "/import/batch",
      { stores },
    );
    expect(again.counts).toMatchObject({ stores: 0, unchanged: 2 });
    expect(await tableCount(theHousehold(), "changes")).toBe(2);
    await adminJson("/import/finish");
    expect(await runCheck()).toEqual({});
    const pulled = await pullEverything(await signIn(plunk));
    expect(pulled.rows.map((r) => `${r.table}:${(r.row as { id: string }).id}`).sort()).toEqual([
      "store:builtin-target",
      "store:s-corner",
    ]);
  });

  test("a batch with one bad store row is refused whole: nothing of it is written", async () => {
    await adminJson("/import/begin");
    const good = storeOf("s-good", "Corner Shop");
    const bad: unknown[] = [
      { ...storeOf("s-bad", "Bakery"), id: "has space" },
      { ...storeOf("s-bad", "Bakery"), name: " Bakery " },
      { ...storeOf("s-bad", "Bakery"), name: "\u200b\u200b" },
      { ...storeOf("s-bad", "Bakery"), nameStamp: "" },
      { ...storeOf("builtin-grocery", "Grocery Store"), removedStamp: stamp(1) },
      { ...storeOf("s-bad", "Bakery"), removedStamp: "junk" },
      { id: "s-bad", name: "Bakery", nameStamp: stamp() },
    ];
    for (const row of bad) {
      const res = await admin("/import/batch", {
        items: [itemOf("i1", "milk")],
        stores: [good, row],
      });
      expect(res.status, JSON.stringify(row)).toBe(400);
      expect(await storeRows()).toEqual([]);
      expect(await tableCount(theHousehold(), "items")).toBe(0);
    }
    // A repeated ID inside one batch is refused too.
    const twice = await admin("/import/batch", { stores: [good, good] });
    expect(twice.status).toBe(400);
    expect(await storeRows()).toEqual([]);
  });

  test("the row limit holds across batches: the batch that passes it is refused whole", async () => {
    await adminJson("/import/begin");
    const all = Array.from({ length: MAX_CUSTOM_STORE_ROWS + 1 }, (_, n) =>
      storeOf(`s-${String(n).padStart(4, "0")}`, `Shop ${n}`, true),
    );
    // A removed built-in's row never counts toward the limit.
    await adminJson("/import/batch", { stores: [storeOf("builtin-target", "Target", true)] });
    let sent = 0;
    for (; sent + MAX_BATCH_ROWS <= MAX_CUSTOM_STORE_ROWS; sent += MAX_BATCH_ROWS) {
      await adminJson("/import/batch", { stores: all.slice(sent, sent + MAX_BATCH_ROWS) });
    }
    const rest = all.slice(sent);
    expect(rest).toHaveLength(MAX_CUSTOM_STORE_ROWS + 1 - sent);
    const refused = await admin("/import/batch", { stores: rest });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "conflict" });
    expect(await tableCount(theHousehold(), "stores")).toBe(sent + 1);
    // Exactly the limit is fine.
    await adminJson("/import/batch", { stores: rest.slice(0, rest.length - 1) });
    expect(await tableCount(theHousehold(), "stores")).toBe(MAX_CUSTOM_STORE_ROWS + 1);
  });
});

describe("a wipe and the stores", () => {
  test("leaves no store rows, so the household has exactly the three built-in stores", async () => {
    await sendImport({
      items: [itemOf("i1", "milk", { storeId: "s-corner", storeStamp: stamp() })],
      stores: [storeOf("s-corner", "Corner Shop"), storeOf("builtin-drugstore", "Drugstore", true)],
    });
    expect(await tableCount(theHousehold(), "stores")).toBe(2);
    await sendImport({}, { wipe: true });
    expect(await tableCount(theHousehold(), "stores")).toBe(0);
    const { stores } = await exportRows();
    expect(stores).toEqual([]);
    expect(liveStores(stores)).toEqual(liveStores([]));
    expect(
      liveStores(stores)
        .map((store) => store.name)
        .sort(),
    ).toEqual(BUILTIN_STORES.map((store) => store.name).sort());
  });
});

describe("the data check and an item's store", () => {
  async function plantItems(items: unknown[]) {
    await inHousehold(theHousehold(), (sql) => {
      for (const t of ["items", "item_keys"]) sql.exec(`DELETE FROM ${t}`);
      sql.exec("DELETE FROM changes WHERE table_name = 'item'");
      (items as ItemRow[]).forEach((row, n) => {
        sql.exec("INSERT INTO items (id, data) VALUES (?, ?)", row.id, JSON.stringify(row));
        sql.exec("INSERT INTO item_keys (key, item_id) VALUES (?, ?)", row.key, row.id);
        // Sequence numbers above anything the store rows were given.
        sql.exec(
          "INSERT INTO changes (table_name, row_id, sequence) VALUES (?, ?, ?)",
          "item",
          row.id,
          1000 + n,
        );
      });
      sql.exec("UPDATE meta SET state = 'ready', epoch = 'e'");
    });
  }

  test("flags a store ID that is not a plain ID, and an item with only one of the pair; accepts a removed or unknown store", async () => {
    await inHousehold(theHousehold(), (sql) => sql.exec("DELETE FROM stores"));
    await sendImport({ stores: [storeOf("s-gone", "Bakery", true)] });
    await plantItems([
      itemOf("ok-removed", "milk", { storeId: "s-gone", storeStamp: stamp() }),
      itemOf("ok-unknown", "eggs", { storeId: "never-existed", storeStamp: stamp() }),
      itemOf("ok-none", "rice"),
      itemOf("bad-id", "oats", { storeId: "has space", storeStamp: stamp() }),
      itemOf("bad-empty", "kale", { storeId: "", storeStamp: stamp() }),
      itemOf("half-id", "tea", { storeId: "s-gone" }),
      itemOf("half-stamp", "jam", { storeStamp: stamp() }),
    ]);
    expect(await runCheckIds()).toEqual({
      "item-store-fields-mismatch": ["half-id", "half-stamp"],
      "item-store-malformed": ["bad-empty", "bad-id"],
    });
  });
});

describe("the frozen export fixtures restore through the real routes", () => {
  const NOW = Date.UTC(2026, 11, 26, 9, 0, 0);

  test("a version 1 file restores with no store rows; its items read as the default store", async () => {
    // A household that has stores now: the restore replaces everything, stores too.
    await sendImport({ stores: [storeOf("s-old", "Old Shop")] });
    const parsed = parseExportText(V1_EXPORT, NOW);
    if (!parsed.ok) throw new Error(parsed.error);
    await sendImport(parsed.value.rows, { wipe: true });
    const after = await exportRows();
    expect(after.stores).toEqual([]);
    expect(after.items.map((item) => item.name)).toEqual(["Plain flour", "Milk"]);
    expect(after.items.every((item) => item.storeId === undefined)).toBe(true);
    expect(await runCheck()).toEqual({});
  });

  test("a version 2 file restores its stores, and the check is clean though an item names a removed store", async () => {
    const parsed = parseExportText(V2_EXPORT, NOW);
    if (!parsed.ok) throw new Error(parsed.error);
    await sendImport(parsed.value.rows, { wipe: true });
    const after = await exportRows();
    expect(after.stores).toEqual(parsed.value.rows.stores);
    expect(after.items).toEqual(parsed.value.rows.items);
    expect(await runCheck()).toEqual({});
  });
});
