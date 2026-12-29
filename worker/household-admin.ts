// The household object's admin work: applying an import batch, paging rows out for an
// export, the paged data check, and the wipe.
//
// The wipe in `wipeSome` is the ONLY code in the application that deletes household rows. It is
// reached only through begin-with-wipe (Household.adminImportBegin). Every other statement here
// reads, or writes through the same store the sync path uses.
//
// Every statement is constant text. The few that name a table or column take it from a fixed list
// and assert it again at the point of use, so no caller's value ever becomes SQL.
//
// Nothing here logs and no error message carries row content: failures are short codes.

import {
  CHECK_PAGE_ROWS,
  EXPORT_PAGE_ROWS,
  EXPORT_TABLES,
  type ExportRows,
  type ExportTable,
  type ImportBatch,
  stableStringify,
} from "../shared/export-format.ts";
import {
  addRowKinds,
  CHECK_PHASES,
  type CheckPhase,
  changeEntryKinds,
  type InvariantLookups,
  itemRowKinds,
  keyEntryKinds,
  pointerRowKinds,
  purchaseRowKinds,
  STORE_TABLE_ID,
  storeRowKinds,
  storeSetKinds,
  type ViolationKind,
  ViolationTally,
} from "../shared/invariants.ts";
import { resolveItem } from "../shared/items.ts";
import { MAX_CUSTOM_STORE_ROWS, operationLimitProblem } from "../shared/limits.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "../shared/model.ts";
import type { WireTable } from "../shared/protocol.ts";
import { applyOp, InvalidOperationError } from "../shared/reducer.ts";
import { rekeyItems } from "../shared/rekey.ts";
import { isBuiltinStoreId } from "../shared/stores.ts";
import { type HouseholdStore, parseJson, type SqlLike } from "./household-store.ts";

type Row = Record<string, SqlStorageValue>;

/** Rows deleted by one wipe call. Each deleted row costs a few row-writes; this keeps a call small. */
export const WIPE_ROWS_PER_CALL = 400;

/**
 * Tables a wipe empties, in the order it empties them. The order is chosen so that an interruption
 * (which the `wiping` flag also guards against) leaves the least harmful leftovers:
 *   op_log first     a dedupe record must never outlive the rows it vouches for: an import run again
 *                    would skip an operation whose add row is already gone and lose it silently;
 *   adds, purchases, then pointers, then item_keys, then items, then stores
 *                    dependents before what they depend on (an item's `storeId` names a store);
 *   changes LAST     the change index outlives the rows. A leftover entry with no row is LOUD (the
 *                    data check flags it, a pull of it fails); a leftover row with no entry is
 *                    SILENT (no phone would ever receive it), which is the bug this order rules out.
 */
const WIPE_TABLES = [
  "op_log",
  "adds",
  "purchases",
  "pointers",
  "item_keys",
  "items",
  "stores",
  "changes",
] as const;
type WipeTable = (typeof WIPE_TABLES)[number];

const COUNTED_TABLES: readonly WipeTable[] = [...WIPE_TABLES];

/** Wire-table name to the SQL table holding its rows. */
const ROW_TABLES: Record<WireTable, string> = {
  add: "adds",
  item: "items",
  pointer: "pointers",
  purchase: "purchases",
  store: "stores",
};
const WIRE_TABLES = Object.keys(ROW_TABLES) as WireTable[];

/** The ordering of change entries: by wire table name, then row ID. */
const CHANGE_CURSOR = /^(add|item|pointer|purchase|store)\|/;

function assertIn<T extends string>(list: readonly T[], value: string): T {
  if (!(list as readonly string[]).includes(value)) throw new Error("not a known table");
  return value as T;
}

// ---- raw reads ---------------------------------------------------------------------------------

export class AdminSql {
  private readonly sql: SqlLike;
  constructor(sql: SqlLike) {
    this.sql = sql;
  }

  private all<T extends Row>(query: string, ...bindings: (string | number | null)[]): T[] {
    return this.sql.exec<T>(query, ...bindings).toArray();
  }

  sequence(): number {
    const [row] = this.all<{ sequence: number }>("SELECT sequence FROM meta WHERE id = 1");
    if (row === undefined) throw new Error("household meta row is missing");
    return row.sequence;
  }

  getPurchase(id: string): PurchaseRow | undefined {
    const [row] = this.all<{ item_id: string; date: string }>(
      "SELECT item_id, date FROM purchases WHERE id = ?",
      id,
    );
    return row === undefined ? undefined : { id, itemId: row.item_id, date: row.date };
  }

  /** True when the change index has an entry for this row. */
  hasChange(table: WireTable, id: string): boolean {
    assertIn(WIRE_TABLES, table);
    return (
      this.all("SELECT 1 AS x FROM changes WHERE table_name = ? AND row_id = ?", table, id).length >
      0
    );
  }

  /** True when the row a change entry names exists. */
  rowExists(table: WireTable, id: string): boolean {
    const name = ROW_TABLES[assertIn(WIRE_TABLES, table)];
    return this.all(`SELECT 1 AS x FROM ${name} WHERE id = ?`, id).length > 0;
  }

  /** Row counts of the four tables the operator's pages report. Counts only: no row is read. */
  rowCounts(): { adds: number; items: number; stores: number; purchases: number } {
    const count = (query: string): number => this.all<{ n: number }>(query)[0]?.n ?? 0;
    return {
      adds: count("SELECT COUNT(*) AS n FROM adds"),
      items: count("SELECT COUNT(*) AS n FROM items"),
      stores: count("SELECT COUNT(*) AS n FROM stores"),
      purchases: count("SELECT COUNT(*) AS n FROM purchases"),
    };
  }

  /** True when any household table holds a row. Constant statements, one row read each at most. */
  hasData(): boolean {
    return COUNTED_TABLES.some(
      (table) => this.all(`SELECT 1 AS x FROM ${assertIn(WIPE_TABLES, table)} LIMIT 1`).length > 0,
    );
  }

  /** Up to `limit` rows after `after` (by primary key), and whether more follow. */
  page(
    table: ExportTable,
    after: string,
    limit: number,
  ): { rows: ExportRows[ExportTable]; more: boolean } {
    assertIn(EXPORT_TABLES, table);
    const fetch = limit + 1;
    if (table === "pointers") {
      const found = this.all<{ id: string; target: string }>(
        "SELECT id, target FROM pointers WHERE id > ? ORDER BY id LIMIT ?",
        after,
        fetch,
      );
      const rows: PointerRow[] = found.slice(0, limit).map((r) => ({ id: r.id, target: r.target }));
      return { rows, more: found.length > limit };
    }
    if (table === "stores") return this.storePage(after, limit);
    if (table === "purchases") {
      const found = this.all<{ id: string; item_id: string; date: string }>(
        "SELECT id, item_id, date FROM purchases WHERE id > ? ORDER BY id LIMIT ?",
        after,
        fetch,
      );
      const rows: PurchaseRow[] = found
        .slice(0, limit)
        .map((r) => ({ id: r.id, itemId: r.item_id, date: r.date }));
      return { rows, more: found.length > limit };
    }
    const found = this.all<{ id: string; data: string }>(
      `SELECT id, data FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`,
      after,
      fetch,
    );
    const what = table === "items" ? "item" : "add";
    const rows = found.slice(0, limit).map((r) => parseJson<ItemRow | AddRow>(r.data, what));
    return { rows: rows as ExportRows[ExportTable], more: found.length > limit };
  }

  /** Every row of a table, read a page at a time (the same pages the export uses). */
  private everyRow<R extends { id: string }>(
    table: "items" | "pointers" | "adds",
    pick: (rows: ExportRows[ExportTable]) => R[],
  ): R[] {
    const all: R[] = [];
    let after = "";
    for (;;) {
      const { rows, more } = this.page(table, after, EXPORT_PAGE_ROWS);
      all.push(...pick(rows));
      const last = all[all.length - 1];
      if (!more || last === undefined) return all;
      after = last.id;
    }
  }

  /** Every item. */
  allItems(): ItemRow[] {
    return this.everyRow("items", (rows) => rows as ItemRow[]);
  }

  /** Every pointer. */
  allPointers(): PointerRow[] {
    return this.everyRow("pointers", (rows) => rows as PointerRow[]);
  }

  /** Every add. */
  allAdds(): AddRow[] {
    return this.everyRow("adds", (rows) => rows as AddRow[]);
  }

  /** Store rows after `after`, by ID (an export page and a data-check page). */
  storePage(after: string, limit: number): { rows: StoreRow[]; more: boolean } {
    const found = this.all<{ id: string; data: string }>(
      "SELECT id, data FROM stores WHERE id > ? ORDER BY id LIMIT ?",
      after,
      limit + 1,
    );
    return {
      rows: found.slice(0, limit).map((r) => parseJson<StoreRow>(r.data, "store")),
      more: found.length > limit,
    };
  }

  /** Every store row (a household has few; they are read page by page all the same). */
  allStores(): StoreRow[] {
    const all: StoreRow[] = [];
    let after = "";
    for (;;) {
      const { rows, more } = this.storePage(after, EXPORT_PAGE_ROWS);
      all.push(...rows);
      const last = rows[rows.length - 1];
      if (!more || last === undefined) return all;
      after = last.id;
    }
  }

  /** Every imported purchase as (item, date), in one statement that reads only those two columns. */
  purchaseDays(): { itemId: string; date: string }[] {
    return this.all<{ item_id: string; date: string }>("SELECT item_id, date FROM purchases").map(
      (r) => ({ itemId: r.item_id, date: r.date }),
    );
  }

  /** Index entries after `after`, by key. */
  keyPage(
    after: string,
    limit: number,
  ): { entries: { key: string; itemId: string }[]; more: boolean } {
    const found = this.all<{ key: string; item_id: string }>(
      "SELECT key, item_id FROM item_keys WHERE key > ? ORDER BY key LIMIT ?",
      after,
      limit + 1,
    );
    return {
      entries: found.slice(0, limit).map((r) => ({ key: r.key, itemId: r.item_id })),
      more: found.length > limit,
    };
  }

  /**
   * Change-index entries after the cursor `after` (`"<table>|<row id>"` of the last one seen, or ""
   * for the start), in (table, row ID) order.
   */
  changePage(
    after: string,
    limit: number,
  ): { entries: { table: WireTable; id: string }[]; more: boolean; last: string } {
    let table = "";
    let id = "";
    if (after !== "") {
      if (!CHANGE_CURSOR.test(after)) throw new Error("not a change cursor");
      const bar = after.indexOf("|");
      table = after.slice(0, bar);
      id = after.slice(bar + 1);
    }
    const found = this.all<{ table_name: WireTable; row_id: string }>(
      `SELECT table_name, row_id FROM changes WHERE (table_name, row_id) > (?, ?)
       ORDER BY table_name, row_id LIMIT ?`,
      table,
      id,
      limit + 1,
    );
    const entries = found
      .slice(0, limit)
      .map((r) => ({ table: assertIn(WIRE_TABLES, r.table_name), id: r.row_id }));
    const last = entries[entries.length - 1];
    return {
      entries,
      more: found.length > limit,
      last: last === undefined ? "" : `${last.table}|${last.id}`,
    };
  }

  /**
   * Deletes up to `budget` rows across the household tables, in WIPE_TABLES order, and says whether
   * any remain. The only deletion of household rows in the application. The sequence counter and
   * the rest of `meta` are untouched.
   */
  wipeSome(budget: number): { deleted: number; more: boolean } {
    let left = budget;
    let deleted = 0;
    for (const table of WIPE_TABLES) {
      if (left <= 0) break;
      assertIn(WIPE_TABLES, table);
      const [held] = this.all<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${table} LIMIT ?)`,
        left,
      );
      const take = held?.n ?? 0;
      if (take === 0) continue;
      this.all(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} LIMIT ?)`, take);
      deleted += take;
      left -= take;
    }
    return { deleted, more: this.hasData() };
  }
}

// ---- import batch ------------------------------------------------------------------------------

export type BatchCounts = {
  items: number;
  pointers: number;
  purchases: number;
  adds: number;
  stores: number;
  ops: number;
  /** Rows already stored exactly as sent AND already in the change index. */
  unchanged: number;
  /** Rows already stored exactly as sent but missing from the change index: given an entry now. */
  repaired: number;
};

export type BatchResult =
  { ok: true; counts: BatchCounts } | { ok: false; error: "invalid_batch" | "conflict" };

class Refused extends Error {
  readonly code: "invalid_batch" | "conflict";
  constructor(code: "invalid_batch" | "conflict") {
    super(code);
    this.code = code;
  }
}

const same = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b);

/**
 * Writes one import batch in ONE transaction, in this order: stores, items, pointers, purchases,
 * adds, operations. A row identical to the stored one is not rewritten, but it must also have a change
 * entry: a stored row without one (what an interrupted wipe used to leave) is given one under a new
 * sequence number, so no path leaves a row a phone could never pull. Every changed row is recorded
 * with the next sequence number, exactly as sync does. An operation is applied through the reducer
 * and logged under its own ID; one already logged is skipped.
 *
 * The batch must already have passed `parseImportBatch`. Anything that would corrupt the data
 * refuses the whole batch and writes nothing: a match key another item owns, an ID that is both an
 * item and a pointer, a pointer whose target is not an item (which rules out a cycle and a dangling
 * pointer), an add or purchase naming an ID that is neither an item nor a pointer, an operation
 * that names an unknown item. Items and pointers are applied before the rows that name them, so
 * the tool sends them in earlier batches.
 */
export function applyImportBatch(
  store: HouseholdStore,
  admin: AdminSql,
  batch: ImportBatch,
): BatchResult {
  const counts: BatchCounts = {
    items: 0,
    pointers: 0,
    purchases: 0,
    adds: 0,
    stores: 0,
    ops: 0,
    unchanged: 0,
    repaired: 0,
  };
  const record = (table: WireTable, id: string) => {
    store.recordRowChange(table, id, store.nextSequence());
  };
  /** True when the stored row is the incoming one; heals a missing change entry on the way. */
  const alreadyStored = (
    table: WireTable,
    id: string,
    existing: unknown,
    row: unknown,
  ): boolean => {
    if (existing === undefined || !same(existing, row)) return false;
    if (admin.hasChange(table, id)) {
      counts.unchanged += 1;
    } else {
      record(table, id);
      counts.repaired += 1;
    }
    return true;
  };
  const names = (id: string) =>
    store.getItem(id) !== undefined || store.getPointer(id) !== undefined;
  try {
    store.transaction(() => {
      for (const row of batch.stores ?? []) {
        if (alreadyStored("store", row.id, store.getStore(row.id), row)) continue;
        store.putStore(row);
        record("store", row.id);
        counts.stores += 1;
      }
      // The row limit only ever grows as rows arrive, so it can be held at every batch; the rules
      // that a later batch can still satisfy (a live name that clashes, how many are live) are the
      // tool's whole-file check and the data check.
      if (
        (batch.stores?.length ?? 0) > 0 &&
        store.listStores().filter((row) => !isBuiltinStoreId(row.id)).length > MAX_CUSTOM_STORE_ROWS
      ) {
        throw new Refused("conflict");
      }
      for (const row of batch.items ?? []) {
        if (alreadyStored("item", row.id, store.getItem(row.id), row)) continue;
        if (store.getPointer(row.id) !== undefined) throw new Refused("conflict");
        for (const key of [row.key, ...row.extraKeys]) {
          const owner = store.getKeyOwner(key);
          if (owner !== undefined && owner !== row.id) throw new Refused("conflict");
        }
        store.putItem(row);
        record("item", row.id);
        counts.items += 1;
      }
      for (const row of batch.pointers ?? []) {
        if (alreadyStored("pointer", row.id, store.getPointer(row.id), row)) continue;
        if (store.getItem(row.id) !== undefined) throw new Refused("conflict");
        // A pointer leads straight to an item: no cycle, nothing dangling.
        if (store.getItem(row.target) === undefined) throw new Refused("conflict");
        store.putPointer(row);
        record("pointer", row.id);
        counts.pointers += 1;
      }
      for (const row of batch.purchases ?? []) {
        if (alreadyStored("purchase", row.id, admin.getPurchase(row.id), row)) continue;
        if (!names(row.itemId)) throw new Refused("conflict");
        store.putPurchase(row);
        record("purchase", row.id);
        counts.purchases += 1;
      }
      for (const row of batch.adds ?? []) {
        if (alreadyStored("add", row.id, store.getAdd(row.id), row)) continue;
        if (!names(row.itemId)) throw new Refused("conflict");
        store.putAdd(row);
        record("add", row.id);
        counts.adds += 1;
      }
      for (const op of batch.ops ?? []) {
        if (store.getLogEntry(op.id) !== undefined) {
          // Already applied. Its add row must also be pullable.
          if (store.getAdd(op.addId) !== undefined && !admin.hasChange("add", op.addId)) {
            record("add", op.addId);
            counts.repaired += 1;
          } else {
            counts.unchanged += 1;
          }
          continue;
        }
        if (operationLimitProblem(op) !== null) throw new Refused("invalid_batch");
        if (resolveItem(store, op.itemId) === undefined) throw new Refused("invalid_batch");
        let result: ReturnType<typeof applyOp>;
        try {
          result = applyOp(store, op);
        } catch (error) {
          if (error instanceof InvalidOperationError) throw new Refused("invalid_batch");
          throw error;
        }
        let last = 0;
        for (const ref of result.changed) {
          last = store.nextSequence();
          store.recordRowChange(ref.table, ref.id, last);
        }
        // An add that already existed changes nothing in the reducer; it still needs an entry.
        if (store.getAdd(op.addId) !== undefined && !admin.hasChange("add", op.addId)) {
          last = store.nextSequence();
          store.recordRowChange("add", op.addId, last);
          counts.repaired += 1;
        }
        store.appendLog({
          opId: op.id,
          deviceId: op.deviceId,
          op,
          sequence: last > 0 ? last : store.nextSequence(),
          outcome: { status: "applied" },
        });
        counts.ops += 1;
      }
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.code };
    throw error;
  }
  return { ok: true, counts };
}

// ---- re-key ------------------------------------------------------------------------------------

export type RekeyOutcome =
  | { ok: true; checked: number; changed: number }
  | { ok: false; error: "collision" | "empty_key"; items: string[] };

/**
 * Brings every item's key and extra keys up to the current matching rules. Call it inside ONE
 * transaction. Nothing is written unless the whole household re-keys cleanly (two items that would
 * share a key, or a name with no key, change nothing). Each changed item is written through the
 * same store call sync uses, so the key index follows, and is recorded again in the change index
 * under a new sequence number, so a phone that already holds the old form pulls the new one. A
 * second run finds nothing to change and takes no sequence number.
 */
export function rekeyAll(store: HouseholdStore, admin: AdminSql): RekeyOutcome {
  const result = rekeyItems(admin.allItems());
  if (!result.ok) {
    return {
      ok: false,
      error: result.error === "empty-key" ? "empty_key" : "collision",
      items: result.items,
    };
  }
  for (const row of result.changed) {
    store.putItem(row);
    store.recordRowChange("item", row.id, store.nextSequence());
  }
  return { ok: true, checked: result.checked, changed: result.changed.length };
}

// ---- export page -------------------------------------------------------------------------------

export interface ExportCursor {
  table: ExportTable;
  after: string;
}

export function isExportCursor(value: unknown): value is ExportCursor {
  if (typeof value !== "object" || value === null) return false;
  const { table, after } = value as Record<string, unknown>;
  return (
    typeof table === "string" &&
    (EXPORT_TABLES as readonly string[]).includes(table) &&
    typeof after === "string" &&
    after.length <= 400
  );
}

export interface ExportPage {
  table: ExportTable;
  rows: ExportRows[ExportTable];
  /** Where the next call starts, or null after the last page of the last table. */
  next: ExportCursor | null;
}

/** One bounded page of one table, then the cursor for the following page. */
export function exportPage(
  admin: AdminSql,
  cursor: ExportCursor,
  limit = EXPORT_PAGE_ROWS,
): ExportPage {
  const size = Math.max(1, Math.min(limit, EXPORT_PAGE_ROWS));
  const { rows, more } = admin.page(cursor.table, cursor.after, size);
  const last = rows[rows.length - 1] as { id: string } | undefined;
  if (more && last !== undefined) {
    return { table: cursor.table, rows, next: { table: cursor.table, after: last.id } };
  }
  const following = EXPORT_TABLES[EXPORT_TABLES.indexOf(cursor.table) + 1];
  return {
    table: cursor.table,
    rows,
    next: following === undefined ? null : { table: following, after: "" },
  };
}

// ---- data check --------------------------------------------------------------------------------

export interface CheckCursor {
  phase: CheckPhase;
  after: string;
}

export function isCheckCursor(value: unknown): value is CheckCursor {
  if (typeof value !== "object" || value === null) return false;
  const { phase, after } = value as Record<string, unknown>;
  if (
    typeof phase !== "string" ||
    !(CHECK_PHASES as readonly string[]).includes(phase) ||
    typeof after !== "string" ||
    after.length > 400
  ) {
    return false;
  }
  return phase !== "changes" || after === "" || CHANGE_CURSOR.test(after);
}

export type { ViolationKind };

export interface CheckPage {
  phase: CheckPhase;
  /** Rows looked at in this page. */
  checked: number;
  /** Violations in this page by kind. */
  counts: Partial<Record<ViolationKind, number>>;
  /** Row IDs (item, pointer, add or purchase IDs; for the key index the owning item ID), capped. */
  ids: Partial<Record<ViolationKind, string[]>>;
  next: CheckCursor | null;
}

const IDS_PER_KIND = 20;

/**
 * One page of the read-only data check. The per-row checks are the ones in shared/invariants.ts, the
 * same functions test/shared/item-invariants.ts runs over a whole in-memory state; here they run
 * over a bounded page of rows with lookups into SQL, because no call may loop over a whole table.
 * Reports counts and row IDs only, never names or keys.
 */
export function checkPage(
  store: HouseholdStore,
  admin: AdminSql,
  cursor: CheckCursor,
  limit = CHECK_PAGE_ROWS,
): CheckPage {
  assertIn(CHECK_PHASES, cursor.phase);
  const size = Math.max(1, Math.min(limit, CHECK_PAGE_ROWS));
  const tally = new ViolationTally(IDS_PER_KIND);
  const lookups: InvariantLookups = {
    item: (id) => store.getItem(id),
    pointerTarget: (id) => store.getPointer(id)?.target,
    keyOwner: (key) => store.getKeyOwner(key),
    stores: () => store.listStores(),
    hasChange: (table, id) => admin.hasChange(table, id),
    rowExists: (table, id) => admin.rowExists(table, id),
  };

  let checked = 0;
  let more = false;
  let last = "";

  if (cursor.phase === "items") {
    const page = admin.page("items", cursor.after, size);
    more = page.more;
    for (const item of page.rows as ItemRow[]) {
      checked += 1;
      last = item.id;
      tally.flagAll(itemRowKinds(item, lookups), item.id);
    }
  } else if (cursor.phase === "keys") {
    const page = admin.keyPage(cursor.after, size);
    more = page.more;
    for (const entry of page.entries) {
      checked += 1;
      last = entry.key;
      tally.flagAll(keyEntryKinds(entry, lookups), entry.itemId);
    }
  } else if (cursor.phase === "pointers") {
    const page = admin.page("pointers", cursor.after, size);
    more = page.more;
    for (const pointer of page.rows as PointerRow[]) {
      checked += 1;
      last = pointer.id;
      tally.flagAll(pointerRowKinds(pointer, lookups), pointer.id);
    }
  } else if (cursor.phase === "adds") {
    const page = admin.page("adds", cursor.after, size);
    more = page.more;
    for (const add of page.rows as AddRow[]) {
      checked += 1;
      last = add.id;
      tally.flagAll(addRowKinds(add, lookups), add.id);
    }
  } else if (cursor.phase === "purchases") {
    const page = admin.page("purchases", cursor.after, size);
    more = page.more;
    for (const purchase of page.rows as PurchaseRow[]) {
      checked += 1;
      last = purchase.id;
      tally.flagAll(purchaseRowKinds(purchase, lookups), purchase.id);
    }
  } else if (cursor.phase === "stores") {
    const page = admin.storePage(cursor.after, size);
    more = page.more;
    // The whole-table limits are checked once, on the first page, not once per row.
    if (cursor.after === "") tally.flagAll(storeSetKinds(lookups), STORE_TABLE_ID);
    for (const row of page.rows) {
      checked += 1;
      last = row.id;
      tally.flagAll(storeRowKinds(row, lookups), row.id);
    }
  } else {
    const page = admin.changePage(cursor.after, size);
    more = page.more;
    last = page.last;
    for (const entry of page.entries) {
      checked += 1;
      tally.flagAll(changeEntryKinds(entry, lookups), entry.id);
    }
  }

  let next: CheckCursor | null;
  if (more) {
    next = { phase: cursor.phase, after: last };
  } else {
    const following = CHECK_PHASES[CHECK_PHASES.indexOf(cursor.phase) + 1];
    next = following === undefined ? null : { phase: following, after: "" };
  }
  return { phase: cursor.phase, checked, counts: tally.counts, ids: tally.ids, next };
}
