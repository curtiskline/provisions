// ServerStore over the Durable Object's SQLite (ctx.storage.sql). Every method is an indexed lookup
// by primary key or a bounded range read; nothing loads a table. Statements are constant text with
// bound values, so a statement never carries household content and neither does an error message.
//
// No method here deletes household data. The only DELETEs are index upkeep: an item's own entries in
// the key index, the item row an item->pointer move replaces (removeItem), and the change-index
// entry that move replaces. A wipe is separate code.

import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "../shared/model.ts";
import type { WireRow, WireTable } from "../shared/protocol.ts";
import type { ChangedRow, LogEntry, ObjectState, ServerStore } from "../shared/server-apply.ts";

type Value = string | number | null;

/** What the store needs of `ctx.storage.sql`. */
export interface SqlLike {
  exec<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: Value[]
  ): SqlStorageCursor<T>;
}

/** One executed statement, for tests and measurement. `query` is the constant statement text. */
export interface StatementReport {
  query: string;
  rowsRead: number;
  rowsWritten: number;
}

/** A Durable Object allows at most 100 bound values in a statement. */
const MAX_BINDINGS = 90;
const KEYS_PER_INSERT = Math.floor(MAX_BINDINGS / 2);

const STATES: readonly ObjectState[] = ["empty", "importing", "ready"];

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const placeholders = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

/** A stored row that cannot be read. Names the kind of row (a fixed word), never the row. */
export class StoredRowError extends Error {
  readonly what: string;
  constructor(what: string, problem: string) {
    super(`stored ${what} ${problem}`);
    this.name = "StoredRowError";
    this.what = what;
  }
}

/** JSON.parse for a stored row. A bad row throws StoredRowError: JSON's own message would quote household text. */
export function parseJson<T>(text: unknown, what: string): T {
  if (typeof text !== "string") throw new StoredRowError(what, "is not text");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new StoredRowError(what, "is not valid JSON");
  }
}

export class HouseholdStore implements ServerStore {
  private readonly sql: SqlLike;
  private readonly runTransaction: <T>(fn: () => T) => T;
  /** Called after every statement. Unset in production. */
  onStatement: ((report: StatementReport) => void) | undefined;

  constructor(sql: SqlLike, transaction: <T>(fn: () => T) => T) {
    this.sql = sql;
    this.runTransaction = transaction;
  }

  private all<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: Value[]): T[] {
    const cursor = this.sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    this.onStatement?.({ query, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten });
    return rows;
  }

  private run(query: string, ...bindings: Value[]): void {
    this.all(query, ...bindings);
  }

  // ---- Store: adds, items, pointers, key index -------------------------------------------------

  getAdd(id: string): AddRow | undefined {
    const [row] = this.all<{ data: string }>("SELECT data FROM adds WHERE id = ?", id);
    return row === undefined ? undefined : parseJson<AddRow>(row.data, "add");
  }

  putAdd(row: AddRow): void {
    this.run(
      "INSERT INTO adds (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
      row.id,
      JSON.stringify(row),
    );
  }

  getItem(id: string): ItemRow | undefined {
    const [row] = this.all<{ data: string }>("SELECT data FROM items WHERE id = ?", id);
    return row === undefined ? undefined : parseJson<ItemRow>(row.data, "item");
  }

  putItem(row: ItemRow): void {
    const previous = this.getItem(row.id);
    this.run(
      "INSERT INTO items (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
      row.id,
      JSON.stringify(row),
    );
    const keep = new Set([row.key, ...row.extraKeys]);
    if (previous !== undefined) {
      this.releaseKeys(
        row.id,
        [previous.key, ...previous.extraKeys].filter((key) => !keep.has(key)),
      );
    }
    // This put wins every key it names, including one another item holds.
    for (const group of chunks([...keep], KEYS_PER_INSERT)) {
      this.run(
        `INSERT INTO item_keys (key, item_id) VALUES ${group.map(() => "(?, ?)").join(", ")}
         ON CONFLICT (key) DO UPDATE SET item_id = excluded.item_id`,
        ...group.flatMap((key) => [key, row.id]),
      );
    }
  }

  removeItem(id: string): void {
    const previous = this.getItem(id);
    if (previous === undefined) return;
    this.run("DELETE FROM items WHERE id = ?", id);
    this.releaseKeys(id, [previous.key, ...previous.extraKeys]);
  }

  /** Drop the key-index entries among `keys` that `itemId` still owns; entries owned by another item stay. */
  private releaseKeys(itemId: string, keys: string[]): void {
    for (const group of chunks(keys, MAX_BINDINGS - 1)) {
      this.run(
        `DELETE FROM item_keys WHERE item_id = ? AND key IN (${placeholders(group.length)})`,
        itemId,
        ...group,
      );
    }
  }

  getPointer(id: string): PointerRow | undefined {
    const [row] = this.all<{ target: string }>("SELECT target FROM pointers WHERE id = ?", id);
    return row === undefined ? undefined : { id, target: row.target };
  }

  putPointer(row: PointerRow): void {
    this.run(
      "INSERT INTO pointers (id, target) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET target = excluded.target",
      row.id,
      row.target,
    );
  }

  pointersTo(target: string): string[] {
    return this.all<{ id: string }>("SELECT id FROM pointers WHERE target = ?", target).map(
      (row) => row.id,
    );
  }

  getStore(id: string): StoreRow | undefined {
    const [row] = this.all<{ data: string }>("SELECT data FROM stores WHERE id = ?", id);
    return row === undefined ? undefined : parseJson<StoreRow>(row.data, "store");
  }

  putStore(row: StoreRow): void {
    this.run(
      "INSERT INTO stores (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
      row.id,
      JSON.stringify(row),
    );
  }

  /** Every store row. The reducer keeps the table at MAX_CUSTOM_STORE_ROWS plus the built-ins, so this is a small read. */
  listStores(): StoreRow[] {
    return this.all<{ data: string }>("SELECT data FROM stores ORDER BY id").map((row) =>
      parseJson<StoreRow>(row.data, "store"),
    );
  }

  getKeyOwner(key: string): string | undefined {
    const [row] = this.all<{ item_id: string }>("SELECT item_id FROM item_keys WHERE key = ?", key);
    return row?.item_id;
  }

  // ---- ServerStore: state, log, sequence, change index -----------------------------------------

  /** The stored schema version. Reads `meta` only. */
  schemaVersion(): number {
    const [row] = this.all<{ version: number }>(
      "SELECT schema_version AS version FROM meta WHERE id = 1",
    );
    if (row === undefined) throw new Error("household meta row is missing");
    return row.version;
  }

  getState(): ObjectState {
    const [row] = this.all<{ state: string }>("SELECT state FROM meta WHERE id = 1");
    const state = STATES.find((candidate) => candidate === row?.state);
    if (state === undefined) throw new Error("household state is missing or unknown");
    return state;
  }

  getEpoch(): string {
    const [row] = this.all<{ epoch: string }>("SELECT epoch FROM meta WHERE id = 1");
    if (row === undefined) throw new Error("household meta row is missing");
    return row.epoch;
  }

  /** Change the state and epoch together. The sequence is left alone, always. */
  setStateAndEpoch(state: ObjectState, epoch: string): void {
    this.run("UPDATE meta SET state = ?, epoch = ? WHERE id = 1", state, epoch);
  }

  /** True from the first deletion of a wipe until the call that finds nothing left (see household-schema). */
  isWiping(): boolean {
    const [row] = this.all<{ wiping: number }>("SELECT wiping FROM meta WHERE id = 1");
    if (row === undefined) throw new Error("household meta row is missing");
    return row.wiping === 1;
  }

  setWiping(wiping: boolean): void {
    this.run("UPDATE meta SET wiping = ? WHERE id = 1", wiping ? 1 : 0);
  }

  getLogEntry(opId: string): LogEntry | undefined {
    const [row] = this.all<{
      device_id: string;
      op: string | null;
      sequence: number;
      outcome: string;
    }>("SELECT device_id, op, sequence, outcome FROM op_log WHERE op_id = ?", opId);
    if (row === undefined) return undefined;
    return {
      opId,
      deviceId: row.device_id,
      op: row.op === null ? null : parseJson(row.op, "log entry"),
      sequence: row.sequence,
      outcome: parseJson(row.outcome, "log outcome"),
    };
  }

  appendLog(entry: LogEntry): void {
    // A plain INSERT: a second entry for the same operation ID fails on the primary key.
    this.run(
      "INSERT INTO op_log (op_id, device_id, op, sequence, outcome) VALUES (?, ?, ?, ?, ?)",
      entry.opId,
      entry.deviceId,
      entry.op === null ? null : JSON.stringify(entry.op),
      entry.sequence,
      JSON.stringify(entry.outcome),
    );
  }

  nextSequence(): number {
    const [row] = this.all<{ sequence: number }>(
      "UPDATE meta SET sequence = sequence + 1 WHERE id = 1 RETURNING sequence",
    );
    if (row === undefined) throw new Error("household meta row is missing");
    return row.sequence;
  }

  putPurchase(row: PurchaseRow): void {
    this.run(
      `INSERT INTO purchases (id, item_id, date) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET item_id = excluded.item_id, date = excluded.date`,
      row.id,
      row.itemId,
      row.date,
    );
  }

  recordRowChange(table: WireTable, id: string, sequence: number): void {
    if (table === "pointer") {
      // The ID stopped being an item: the index must never return an item row for it.
      this.run("DELETE FROM changes WHERE table_name = 'item' AND row_id = ?", id);
    }
    this.run(
      `INSERT INTO changes (table_name, row_id, sequence) VALUES (?, ?, ?)
       ON CONFLICT (table_name, row_id) DO UPDATE SET sequence = excluded.sequence`,
      table,
      id,
      sequence,
    );
  }

  /**
   * One statement: the first `limit` index entries after the cursor (an index range scan), each joined
   * to its row by primary key. Reads at most `limit` index entries and `limit` rows.
   */
  readChanges(afterSequence: number, limit: number): ChangedRow[] {
    if (!(limit > 0)) return [];
    const found = this.all<{
      sequence: number;
      table_name: WireTable;
      row_id: string;
      add_data: string | null;
      item_data: string | null;
      pointer_target: string | null;
      purchase_item: string | null;
      purchase_date: string | null;
      store_data: string | null;
    }>(
      `SELECT c.sequence AS sequence, c.table_name AS table_name, c.row_id AS row_id,
              a.data AS add_data, i.data AS item_data, p.target AS pointer_target,
              u.item_id AS purchase_item, u.date AS purchase_date, s.data AS store_data
       FROM (SELECT table_name, row_id, sequence FROM changes
             WHERE sequence > ? ORDER BY sequence LIMIT ?) AS c
       LEFT JOIN adds a ON c.table_name = 'add' AND a.id = c.row_id
       LEFT JOIN items i ON c.table_name = 'item' AND i.id = c.row_id
       LEFT JOIN pointers p ON c.table_name = 'pointer' AND p.id = c.row_id
       LEFT JOIN purchases u ON c.table_name = 'purchase' AND u.id = c.row_id
       LEFT JOIN stores s ON c.table_name = 'store' AND s.id = c.row_id
       ORDER BY c.sequence`,
      afterSequence,
      limit,
    );
    return found.map((entry): ChangedRow => ({ sequence: entry.sequence, row: wireRow(entry) }));
  }

  /** Atomic through the object's synchronous transaction: a throw rolls back rows, index, log and sequence. */
  transaction<T>(fn: () => T): T {
    return this.runTransaction(fn);
  }
}

function wireRow(entry: {
  table_name: WireTable;
  row_id: string;
  add_data: string | null;
  item_data: string | null;
  pointer_target: string | null;
  purchase_item: string | null;
  purchase_date: string | null;
  store_data: string | null;
}): WireRow {
  const missing = () => new Error(`no ${entry.table_name} row for a recorded change`);
  switch (entry.table_name) {
    case "add":
      if (entry.add_data === null) throw missing();
      return { table: "add", row: parseJson<AddRow>(entry.add_data, "add") };
    case "item":
      if (entry.item_data === null) throw missing();
      return { table: "item", row: parseJson<ItemRow>(entry.item_data, "item") };
    case "pointer":
      if (entry.pointer_target === null) throw missing();
      return { table: "pointer", row: { id: entry.row_id, target: entry.pointer_target } };
    case "purchase":
      if (entry.purchase_item === null || entry.purchase_date === null) throw missing();
      return {
        table: "purchase",
        row: { id: entry.row_id, itemId: entry.purchase_item, date: entry.purchase_date },
      };
    case "store":
      if (entry.store_data === null) throw missing();
      return { table: "store", row: parseJson<StoreRow>(entry.store_data, "store") };
  }
}
