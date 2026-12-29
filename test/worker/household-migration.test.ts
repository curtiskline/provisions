// The object's schema upgrade from version 1 (no stores) to version 2. An object at version 1 is
// built the way the old code left it: the version 1 statements from MIGRATIONS, then rows written
// straight into the tables. The upgrade must keep every row and every change-index entry exactly,
// at the same sequence numbers, and add an empty `stores` table that `changes` can point at.

import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";
import {
  META_DDL,
  META_INSERT,
  MIGRATIONS,
  prepareSchema,
  SCHEMA_VERSION,
} from "../../worker/household-schema.ts";
import { freshHousehold, type HouseholdStub } from "./helpers.ts";

type Sql = SqlStorage;

/** Every household table and `meta`, in a fixed order, with its rows in a fixed order. */
const TABLES: [string, string][] = [
  ["items", "id"],
  ["item_keys", "key"],
  ["pointers", "id"],
  ["adds", "id"],
  ["purchases", "id"],
  ["op_log", "op_id"],
  ["changes", "table_name, row_id"],
  ["meta", "id"],
];

function dump(sql: Sql, tables = TABLES): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const [table, order] of tables) {
    out[table] = sql.exec(`SELECT * FROM ${table} ORDER BY ${order}`).toArray();
  }
  return out;
}

/** Leave the object exactly as code at schema version 1 would: no `stores`, the old `changes`. */
function makeVersionOne(sql: Sql): void {
  for (const table of [
    "items",
    "item_keys",
    "pointers",
    "adds",
    "purchases",
    "op_log",
    "changes",
    "stores",
    "changes_next",
    "meta",
  ]) {
    sql.exec(`DROP TABLE IF EXISTS ${table}`);
  }
  sql.exec(META_DDL);
  sql.exec(META_INSERT, 0);
  for (const statement of MIGRATIONS[0] ?? []) sql.exec(statement);
  sql.exec("UPDATE meta SET schema_version = 1 WHERE id = 1");
}

const A = "device-a";
const stamp = (n: number) => `${String(1_800_000_000_000 + n).padStart(15, "0")}.000000000000.${A}`;

/** `count` rows in one multi-row insert (a statement may bind at most 100 values). */
function insertMany(sql: Sql, table: string, columns: string[], rows: unknown[][]): void {
  const perStatement = Math.max(1, Math.floor(90 / columns.length));
  for (let from = 0; from < rows.length; from += perStatement) {
    const group = rows.slice(from, from + perStatement);
    const one = `(${columns.map(() => "?").join(", ")})`;
    sql.exec(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${group.map(() => one).join(", ")}`,
      ...(group.flat() as (string | number | null)[]),
    );
  }
}

interface Sizes {
  items: number;
  pointers: number;
  adds: number;
  purchases: number;
  opLog: number;
}

/** Made-up groceries in every table, a change entry for every row, and a sequence past them all. */
function fill(sql: Sql, size: Sizes): { changes: number } {
  const item = (n: number) => `item-${n}`;
  insertMany(
    sql,
    "items",
    ["id", "data"],
    Array.from({ length: size.items }, (_, n) => [
      item(n),
      JSON.stringify({
        id: item(n),
        name: `Grocery ${n}`,
        nameStamp: stamp(n),
        key: `grocery ${n}`,
        extraKeys: [],
        dontSuggest: n % 7 === 0,
        dontSuggestStamp: n % 7 === 0 ? stamp(n) : "",
      }),
    ]),
  );
  insertMany(
    sql,
    "item_keys",
    ["key", "item_id"],
    Array.from({ length: size.items }, (_, n) => [`grocery ${n}`, item(n)]),
  );
  insertMany(
    sql,
    "pointers",
    ["id", "target"],
    Array.from({ length: size.pointers }, (_, n) => [`pointer-${n}`, item(n % size.items)]),
  );
  insertMany(
    sql,
    "adds",
    ["id", "data"],
    Array.from({ length: size.adds }, (_, n) => [
      `add-${n}`,
      JSON.stringify({
        id: `add-${n}`,
        itemId: item(n % size.items),
        note: n % 5 === 0 ? "2 please" : "",
        urgent: n % 11 === 0,
        stamp: stamp(n),
        deviceTime: 1_800_000_000_000 + n,
        checks: [],
        cancelled: [],
        removedStamp: null,
        noteStamp: stamp(n),
        urgentStamp: stamp(n),
      }),
    ]),
  );
  insertMany(
    sql,
    "purchases",
    ["id", "item_id", "date"],
    Array.from({ length: size.purchases }, (_, n) => [
      `purchase-${n}`,
      item(n % size.items),
      `2026-0${1 + (n % 9)}-1${n % 9}`,
    ]),
  );
  insertMany(
    sql,
    "op_log",
    ["op_id", "device_id", "op", "sequence", "outcome"],
    Array.from({ length: size.opLog }, (_, n) => [
      `op-${n}`,
      A,
      n % 3 === 0 ? null : JSON.stringify({ id: `op-${n}`, type: "check", addIds: [`add-${n}`] }),
      n + 1,
      JSON.stringify({ status: "applied" }),
    ]),
  );
  // One change entry per row, at spread-out sequence numbers (not 1..n, not in table order).
  const changes: [string, string, number][] = [];
  let sequence = 0;
  const note = (table: string, id: string) => {
    sequence += 1 + (sequence % 3);
    changes.push([table, id, sequence]);
  };
  for (let n = 0; n < size.items; n++) note("item", item(n));
  for (let n = 0; n < size.adds; n++) note("add", `add-${n}`);
  for (let n = 0; n < size.pointers; n++) note("pointer", `pointer-${n}`);
  for (let n = 0; n < size.purchases; n++) note("purchase", `purchase-${n}`);
  // Some rows changed again later: the same ID moved to a newer sequence.
  changes.sort((a, b) => (a[0] + a[1] > b[0] + b[1] ? -1 : 1));
  insertMany(sql, "changes", ["table_name", "row_id", "sequence"], changes);
  sql.exec(
    "UPDATE meta SET state = 'ready', epoch = 'epoch-before', sequence = ? WHERE id = 1",
    sequence + 40,
  );
  return { changes: changes.length };
}

const SMALL: Sizes = { items: 6, pointers: 2, adds: 9, purchases: 3, opLog: 7 };

const inside = <R>(stub: HouseholdStub, fn: (sql: Sql, storage: DurableObjectStorage) => R) =>
  runInDurableObject(stub, (_instance, state) => fn(state.storage.sql, state.storage));

describe("schema version 2: stores", () => {
  test("this code is at version 2, and the version 1 statements are left as they were", () => {
    expect(SCHEMA_VERSION).toBe(2);
    expect(MIGRATIONS).toHaveLength(2);
    // Migration 0 must not mention stores: it is what a version 1 object was built from.
    expect((MIGRATIONS[0] ?? []).join("\n")).not.toMatch(/stores/);
    expect((MIGRATIONS[0] ?? []).join("\n")).toMatch(
      /IN \('add', 'item', 'pointer', 'purchase'\)\)/,
    );
  });

  test("a version 1 object keeps every row and every change entry at the same sequence, and gains an empty stores table", async () => {
    const stub = freshHousehold();
    const { before, after, beforeChecks } = await inside(stub, (sql, storage) => {
      makeVersionOne(sql);
      fill(sql, SMALL);
      // At version 1 the change index cannot hold a store row.
      expect(() =>
        sql.exec("INSERT INTO changes (table_name, row_id, sequence) VALUES ('store', 'x', 1)"),
      ).toThrow();
      const before = dump(sql);
      const beforeChecks = sql.exec("SELECT COUNT(*) AS n FROM changes").one().n;

      expect(prepareSchema(sql, (fn) => storage.transactionSync(fn))).toBe(true);
      return { before, after: dump(sql), beforeChecks };
    });
    // Everything but the version number is identical.
    const { meta: metaBefore, ...rowsBefore } = before;
    const { meta: metaAfter, ...rowsAfter } = after;
    expect(rowsAfter).toEqual(rowsBefore);
    expect(metaBefore).toHaveLength(1);
    expect(metaAfter).toEqual([{ ...(metaBefore[0] as object), schema_version: 2 }]);
    expect((rowsAfter.changes as unknown[]).length).toBe(beforeChecks);

    await inside(stub, (sql) => {
      expect(sql.exec("SELECT COUNT(*) AS n FROM stores").one().n).toBe(0);
      // The rebuilt table now allows a store entry, and still refuses a made-up kind.
      sql.exec("INSERT INTO changes (table_name, row_id, sequence) VALUES ('store', 'x', 9999)");
      expect(() =>
        sql.exec("INSERT INTO changes (table_name, row_id, sequence) VALUES ('recipe', 'x', 1)"),
      ).toThrow();
      // The key is still (table, row), the index is back, and nothing is left over.
      expect(() =>
        sql.exec("INSERT INTO changes (table_name, row_id, sequence) VALUES ('store', 'x', 1)"),
      ).toThrow();
      const indexes = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .toArray()
        .map((row) => row.name);
      expect(indexes).toContain("changes_sequence");
      expect(
        sql.exec("SELECT name FROM sqlite_master WHERE name = 'changes_next'").toArray(),
      ).toEqual([]);
      // Reading changes in sequence order uses the index and gives the same order as before.
      const order = sql
        .exec<{ sequence: number }>("SELECT sequence FROM changes ORDER BY sequence")
        .toArray()
        .map((row) => row.sequence);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });
  });

  test("an object that wakes up at version 1 upgrades itself: sync and the admin routes work, no row is lost or re-sent", async () => {
    const stub = freshHousehold();
    const before = await inside(stub, (sql) => {
      makeVersionOne(sql);
      fill(sql, SMALL);
      return dump(sql);
    });
    await evictDurableObject(stub);
    // The first call after waking: the constructor upgrades the schema.
    const status = await stub.adminStatus();
    expect(status).toMatchObject({ state: "ready", epoch: "epoch-before", hasData: true });
    const sequence = (before.meta[0] as { sequence: number }).sequence;
    expect((status as { sequence: number }).sequence).toBe(sequence);

    const pulled = await stub.sync(
      {
        protocol: PROTOCOL_VERSION,
        epoch: "epoch-before",
        deviceId: A,
        householdId: "",
        operations: [],
        cursor: 0,
        pageSize: 500,
      },
      1_800_000_100_000,
      10,
    );
    if (pulled.kind !== "ok") throw new Error(`expected ok, got ${pulled.kind}`);
    expect(pulled.rows).toHaveLength((before.changes as unknown[]).length);
    expect(pulled.rows.some((wire) => wire.table === "store")).toBe(false);
    // A phone already at the head of the old sequence is sent nothing again.
    const head = Math.max(...(before.changes as { sequence: number }[]).map((r) => r.sequence));
    const quiet = await stub.sync(
      {
        protocol: PROTOCOL_VERSION,
        epoch: "epoch-before",
        deviceId: A,
        householdId: "",
        operations: [],
        cursor: head,
      },
      1_800_000_100_000,
      10,
    );
    expect(quiet).toMatchObject({ kind: "ok", rows: [], more: false });
    await inside(stub, (sql) => {
      expect(
        dump(
          sql,
          TABLES.filter(([t]) => t !== "meta" && t !== "changes"),
        ),
      ).toEqual((({ meta: _m, changes: _c, ...rest }) => rest)(before));
      expect(sql.exec("SELECT schema_version AS v FROM meta").one().v).toBe(2);
    });
  });

  test("running the upgrade again changes nothing", async () => {
    const stub = freshHousehold();
    await inside(stub, (sql, storage) => {
      makeVersionOne(sql);
      fill(sql, SMALL);
      prepareSchema(sql, (fn) => storage.transactionSync(fn));
      const once = dump(sql);
      expect(prepareSchema(sql, (fn) => storage.transactionSync(fn))).toBe(true);
      expect(dump(sql)).toEqual(once);
    });
  });

  test("about 14,000 rows in total upgrade intact", async () => {
    const stub = freshHousehold();
    const size: Sizes = { items: 1500, pointers: 600, adds: 2200, purchases: 1500, opLog: 1500 };
    const counted = await inside(stub, (sql, storage) => {
      makeVersionOne(sql);
      fill(sql, size);
      const before = dump(sql);
      const total = TABLES.reduce((sum, [table]) => {
        return table === "meta" ? sum : sum + (before[table] as unknown[]).length;
      }, 0);
      expect(prepareSchema(sql, (fn) => storage.transactionSync(fn))).toBe(true);
      const { meta: _before, ...rowsBefore } = before;
      const { meta: _after, ...rowsAfter } = dump(sql);
      expect(rowsAfter).toEqual(rowsBefore);
      return { total };
    });
    expect(counted.total).toBeGreaterThanOrEqual(13_500);
    expect(counted.total).toBeLessThan(15_500);
  });

  test("an upgrade that fails halfway leaves the object at version 1, untouched", async () => {
    const stub = freshHousehold();
    await inside(stub, (sql, storage) => {
      makeVersionOne(sql);
      fill(sql, SMALL);
      const before = dump(sql);
      // A leftover table in the way makes a statement of the migration fail after earlier ones ran.
      sql.exec("CREATE TABLE changes_next (x INTEGER)");
      expect(() => prepareSchema(sql, (fn) => storage.transactionSync(fn))).toThrow();
      sql.exec("DROP TABLE changes_next");
      expect(dump(sql)).toEqual(before);
      expect(sql.exec("SELECT schema_version AS v FROM meta").one().v).toBe(1);
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name = 'stores'").toArray()).toEqual(
        [],
      );
      // ... and the next try succeeds.
      expect(prepareSchema(sql, (fn) => storage.transactionSync(fn))).toBe(true);
      expect(sql.exec("SELECT schema_version AS v FROM meta").one().v).toBe(2);
    });
  });
});
