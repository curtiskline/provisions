// The export file format and the import batch shape. Pure: no file, network or clock access (the
// time is passed in), so the admin tool, the Worker and the tests all use the same checks.
//
// ONE batch shape serves both the CSV import and a restore:
//
//   ImportBatch = { stores?, items?, pointers?, adds?, purchases?, ops? }
//
// `stores`, `items`, `pointers`, `adds` and `purchases` are full stored rows (what an export holds), written
// as they are. `ops` are `add` operations applied through the reducer and logged (what a CSV import
// uses for tasks that are still open). A batch carries at most MAX_BATCH_ROWS rows in all.
//
// The same row checks run in three places, with different jobs:
//   - the Worker, for every batch (`parseImportBatch`, stamps "clamp"): the server is the wall, the
//     tool cannot bypass it;
//   - the tool, before it sends anything, over the WHOLE file or plan (`validateRows`, stamps
//     "reject"): it must find every refusal the server would make, so a wipe never starts for a
//     restore the server would then turn away;
//   - the tests.
//
// What a row must be (stricter than what sync happens to accept, never looser, and both use the predicates in value-rules.ts):
//   IDs         ^[A-Za-z0-9_-]{1,64}$ (what the app generates: UUIDs and i_/p_/a_/o_ digests)
//   stamps      parse (`parseStamp`) with a device part in that alphabet; the Worker pulls one more than
//               MAX_CLOCK_AHEAD_MS past "now" back with `clampStamp`, exactly as sync does; the tool
//               rejects such a stamp instead
//   dates       purchases: a real calendar date between 2000-01-01 and tomorrow (UTC date of "now" + 1);
//               check dates: a real calendar date
//   item        key === matchKey(name): create, rename and route-a-proposal all set it that way, and a
//               combine keeps the survivor's key. A looser "any well-formed key" would let a file
//               claim a key its name does not produce. extraKeys (the keys of combined-away items)
//               are well-formed match keys: sorted, unique, not the item's key. A file written under
//               OLDER matching rules is re-keyed (shared/rekey.ts) on the way in, before these
//               checks run, so it meets the rule above
//   text        names: no control characters; notes: none except newline and tab
//   store       a plain ID; a name that is already clean (cleanStoreName leaves it as it is); a name stamp,
//               or "" on the row of a built-in store that only records its removal; a removal stamp or
//               null; the default store never removed. These are `storeRowKinds` in invariants.ts, the
//               same function the data check runs, so the file and the check cannot disagree. Across
//               the whole file (`validateRows`): no two live stores share a name key, at most
//               MAX_CUSTOM_STORE_ROWS rows of custom stores and MAX_LIVE_STORES live stores
//               (`storeSetKinds`). A store row counts no match keys toward a batch's key budget.
//               An item may name a store that is removed or not in the file: it reads as the default
//               store, so that is not an error here
//   references  a pointer leads straight to an item; adds, purchases and operations name an item or a
//               pointer; every key belongs to exactly one item; an ID is an item or a pointer
//
// Validation here never puts row content in an error message: it names the table, the position and
// the field only.

import { clampStamp, parseStamp } from "./clock.ts";
import { storeRowKinds, storeSetKinds } from "./invariants.ts";
import { cleanName } from "./items.ts";
import { jsonBytes, MAX_CLOCK_AHEAD_MS, MAX_REQUEST_BYTES } from "./limits.ts";
import type { AddRow, Check, ItemRow, PointerRow, PurchaseRow, StoreRow } from "./model.ts";
import { MAX_NAME_LENGTH, matchKey, NORMALIZE_VERSION } from "./normalize.ts";
import type { AddOp } from "./ops.ts";
import { rekeyItems } from "./rekey.ts";
import {
  CONTROL,
  ID_PATTERN,
  isNoteText,
  isRealDate,
  isValidId,
  isValidStamp,
} from "./value-rules.ts";

export { ID_PATTERN, isRealDate, isValidId };

export const EXPORT_FORMAT = "provisions-export";
/**
 * Version 2 added the `stores` table. Version 1 files (no `stores`) are still read, as a household
 * with no store rows. A file of any other version is refused.
 */
export const EXPORT_VERSION = 2;
/** The oldest version `parseExportFile` still reads. */
export const OLDEST_EXPORT_VERSION = 1;

/** Rows in one import batch. Sized so one batch is a few hundred SQL statements at most. */
export const MAX_BATCH_ROWS = 40;
/**
 * Match keys (an item's `key` plus its extra keys) in one import batch. Each key is an index write
 * and an ownership read, so this bounds the statements one batch can cost. It equals
 * MAX_EXTRA_KEYS_PER_ITEM: an item at the per-item cap travels in a batch of its own, so no item an
 * export can hold is too big to restore.
 */
export const MAX_BATCH_KEYS = 5000;
/** Extra keys one item may carry (see MAX_BATCH_KEYS). Far above what combining ever produces. */
export const MAX_EXTRA_KEYS_PER_ITEM = MAX_BATCH_KEYS - 1;
/** Rows in one export page and in one data-check page. */
export const EXPORT_PAGE_ROWS = 200;
export const CHECK_PAGE_ROWS = 100;
/** Rows in a whole export file or CSV plan. Far above a household's history. */
export const MAX_FILE_ROWS = 500_000;

export const EXPORT_TABLES = ["items", "pointers", "adds", "purchases", "stores"] as const;
export type ExportTable = (typeof EXPORT_TABLES)[number];

export interface ImportBatch {
  stores?: StoreRow[];
  items?: ItemRow[];
  pointers?: PointerRow[];
  adds?: AddRow[];
  purchases?: PurchaseRow[];
  ops?: AddOp[];
}

export interface ExportRows {
  items: ItemRow[];
  pointers: PointerRow[];
  adds: AddRow[];
  purchases: PurchaseRow[];
  stores: StoreRow[];
}

/** Everything a restore or an import sends, before it is cut into batches. */
export type ImportRows = ExportRows & { ops?: AddOp[] };

export interface ExportFile {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  /**
   * The match-key rules (NORMALIZE_VERSION) the item keys were made under. A file without the
   * field was written before it existed, under rules version 1. A file read by `parseExportFile`
   * always says the current version: older keys were brought up to date as it was read.
   */
  normalizeVersion: number;
  /** ISO time the tool wrote the file. */
  exportedAt: string;
  epoch: string;
  state: "empty" | "importing" | "ready";
  /** The row sequence when reading started and when it ended (equal in a consistent export). */
  sequenceStart: number;
  sequenceEnd: number;
  rows: ExportRows;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** What the row checks need to know about the moment and about stamps in the future. */
export interface CheckContext {
  /** Server wall time, ms. The Worker takes it from the clock and passes it in, as sync does. */
  now: number;
  /** "clamp": pull a stamp too far ahead back (the Worker). "reject": refuse it (the tool). */
  stamps: "clamp" | "reject";
}

// ---- small helpers -----------------------------------------------------------------------------

const MAX_KEY = 400;
const MAX_LIST = 5000;
/** The earliest purchase date the server accepts. */
export const EARLIEST_PURCHASE = "2000-01-01";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted, so equal rows compare equal whatever order they were built in. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

class Invalid extends Error {}

const need = (condition: boolean, where: string): void => {
  if (!condition) throw new Invalid(where);
};

const isSortedUnique = (list: string[]): boolean =>
  list.every((entry, i) => i === 0 || (list[i - 1] as string) < entry);

/** The latest purchase date accepted at `now`: the UTC date after today's (a zone ahead of UTC). */
export function latestPurchaseDate(now: number): string {
  return new Date(now + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isPurchaseDate(text: unknown, ctx: CheckContext): text is string {
  return (
    typeof text === "string" &&
    isRealDate(text) &&
    text >= EARLIEST_PURCHASE &&
    text <= latestPurchaseDate(ctx.now)
  );
}

/** A stamp that parses, ready to store: pulled back (or refused) when it is too far ahead of now. */
function stampOf(value: unknown, where: string, ctx: CheckContext): string {
  need(typeof value === "string", where);
  const text = value as string;
  need(isValidStamp(text), where);
  if (ctx.stamps === "reject") {
    need((parseStamp(text)?.ms ?? 0) <= ctx.now + MAX_CLOCK_AHEAD_MS, where);
    return text;
  }
  return clampStamp(text, ctx.now, MAX_CLOCK_AHEAD_MS);
}

const optionalStamp = (value: unknown, where: string, ctx: CheckContext): string =>
  value === "" ? "" : stampOf(value, where, ctx);

function idList(value: unknown, where: string, max = MAX_LIST): string[] {
  need(Array.isArray(value) && value.length <= max, where);
  const list = value as unknown[];
  need(list.every(isValidId), where);
  return list as string[];
}

function keyList(value: unknown, where: string): string[] {
  need(Array.isArray(value) && value.length <= MAX_EXTRA_KEYS_PER_ITEM, where);
  const list = value as unknown[];
  need(list.every(isKeyShape), where);
  return list as string[];
}

/** What a match key looks like: lowercase, single spaces, no edges, no control characters. */
function isKeyShape(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_KEY &&
    !CONTROL.test(value) &&
    value === value.replace(/\s+/g, " ").trim() &&
    value === value.toLowerCase()
  );
}

// ---- rows (each returns a fresh object with keys in one fixed order) ----------------------------

export function checkItem(value: unknown, where: string, ctx: CheckContext): ItemRow {
  need(isRecord(value), where);
  const row = value as Record<string, unknown>;
  need(isValidId(row.id), `${where}.id`);
  need(
    typeof row.name === "string" &&
      row.name.trim() !== "" &&
      row.name.length <= MAX_NAME_LENGTH &&
      !CONTROL.test(row.name) &&
      row.name === cleanName(row.name),
    `${where}.name`,
  );
  const name = row.name as string;
  const nameStamp = stampOf(row.nameStamp, `${where}.nameStamp`, ctx);
  need(typeof row.key === "string" && row.key !== "" && row.key === matchKey(name), `${where}.key`);
  const key = row.key as string;
  const extraKeys = keyList(row.extraKeys, `${where}.extraKeys`);
  need(isSortedUnique(extraKeys) && !extraKeys.includes(key), `${where}.extraKeys`);
  need(typeof row.dontSuggest === "boolean", `${where}.dontSuggest`);
  const dontSuggestStamp = optionalStamp(row.dontSuggestStamp, `${where}.dontSuggestStamp`, ctx);
  // The item's store is optional and travels as a pair; an item that never had one has neither key.
  need((row.storeId === undefined) === (row.storeStamp === undefined), `${where}.storeId`);
  let store: { storeId: string; storeStamp: string } | undefined;
  if (row.storeId !== undefined) {
    need(isValidId(row.storeId), `${where}.storeId`);
    store = {
      storeId: row.storeId as string,
      storeStamp: stampOf(row.storeStamp, `${where}.storeStamp`, ctx),
    };
  }
  return {
    id: row.id as string,
    name,
    nameStamp,
    key,
    extraKeys: [...extraKeys],
    dontSuggest: row.dontSuggest as boolean,
    dontSuggestStamp,
    ...store,
  };
}

/** Lookups for `storeRowKinds` that see no other rows: the checks that need them are skipped. */
const NO_OTHER_ROWS = {
  item: () => undefined,
  pointerTarget: () => undefined,
  keyOwner: () => undefined,
};

/**
 * One store row. The field types and stamps are read here (so a stamp too far ahead is clamped or
 * refused like any other); whether the row is well formed is `storeRowKinds`, the function the data
 * check also runs. The rules that need other rows are checked over the whole file in `validateRows`.
 */
export function checkStore(value: unknown, where: string, ctx: CheckContext): StoreRow {
  need(isRecord(value), where);
  const row = value as Record<string, unknown>;
  need(isValidId(row.id), `${where}.id`);
  need(typeof row.name === "string", `${where}.name`);
  need(typeof row.nameStamp === "string", `${where}.nameStamp`);
  const nameStamp = optionalStamp(row.nameStamp, `${where}.nameStamp`, ctx);
  need(row.removedStamp === null || typeof row.removedStamp === "string", `${where}.removedStamp`);
  const removedStamp =
    row.removedStamp === null ? null : stampOf(row.removedStamp, `${where}.removedStamp`, ctx);
  const checked: StoreRow = {
    id: row.id as string,
    name: row.name as string,
    nameStamp,
    removedStamp,
  };
  const kinds = storeRowKinds(checked, NO_OTHER_ROWS);
  need(!kinds.includes("store-malformed"), `${where}.name`);
  need(!kinds.includes("store-default-removed"), `${where}.removedStamp`);
  return checked;
}

export function checkPointer(value: unknown, where: string): PointerRow {
  need(isRecord(value), where);
  const row = value as Record<string, unknown>;
  need(isValidId(row.id), `${where}.id`);
  need(isValidId(row.target), `${where}.target`);
  need(row.id !== row.target, `${where}.target`);
  return { id: row.id as string, target: row.target as string };
}

export function checkPurchase(value: unknown, where: string, ctx: CheckContext): PurchaseRow {
  need(isRecord(value), where);
  const row = value as Record<string, unknown>;
  need(isValidId(row.id), `${where}.id`);
  need(isValidId(row.itemId), `${where}.itemId`);
  need(isPurchaseDate(row.date, ctx), `${where}.date`);
  return { id: row.id as string, itemId: row.itemId as string, date: row.date as string };
}

function checkCheck(value: unknown, where: string, ctx: CheckContext): Check {
  need(isRecord(value), where);
  const row = value as Record<string, unknown>;
  need(isValidId(row.id), `${where}.id`);
  const stamp = stampOf(row.stamp, `${where}.stamp`, ctx);
  need(
    typeof row.deviceTime === "number" && Number.isFinite(row.deviceTime),
    `${where}.deviceTime`,
  );
  need(typeof row.date === "string" && isRealDate(row.date), `${where}.date`);
  return {
    id: row.id as string,
    stamp,
    deviceTime: row.deviceTime as number,
    date: row.date as string,
  };
}

export function checkAdd(value: unknown, where: string, ctx: CheckContext): AddRow {
  need(isRecord(value), where);
  const row = value as Record<string, unknown>;
  need(isValidId(row.id), `${where}.id`);
  need(isValidId(row.itemId), `${where}.itemId`);
  need(isNoteText(row.note), `${where}.note`);
  need(typeof row.urgent === "boolean", `${where}.urgent`);
  const stamp = stampOf(row.stamp, `${where}.stamp`, ctx);
  need(
    typeof row.deviceTime === "number" && Number.isFinite(row.deviceTime),
    `${where}.deviceTime`,
  );
  need(Array.isArray(row.checks) && row.checks.length <= MAX_LIST, `${where}.checks`);
  const checks = (row.checks as unknown[]).map((entry, i) =>
    checkCheck(entry, `${where}.checks[${i}]`, ctx),
  );
  need(new Set(checks.map((check) => check.id)).size === checks.length, `${where}.checks`);
  // Clamping can move stamps; the stored order is (stamp, id).
  checks.sort((a, b) =>
    a.stamp !== b.stamp ? (a.stamp < b.stamp ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const cancelled = idList(row.cancelled, `${where}.cancelled`);
  need(isSortedUnique(cancelled), `${where}.cancelled`);
  need(row.removedStamp === null || typeof row.removedStamp === "string", `${where}.removedStamp`);
  const removedStamp =
    row.removedStamp === null ? null : stampOf(row.removedStamp, `${where}.removedStamp`, ctx);
  return {
    id: row.id as string,
    itemId: row.itemId as string,
    note: row.note as string,
    urgent: row.urgent as boolean,
    stamp,
    deviceTime: row.deviceTime as number,
    checks,
    cancelled: [...cancelled],
    removedStamp,
    noteStamp: stampOf(row.noteStamp, `${where}.noteStamp`, ctx),
    urgentStamp: stampOf(row.urgentStamp, `${where}.urgentStamp`, ctx),
  };
}

/** An `add` operation naming an existing item by ID (no typed name). The reducer checks the rest. */
export function checkAddOp(value: unknown, where: string, ctx: CheckContext): AddOp {
  need(isRecord(value), where);
  const row = value as Record<string, unknown>;
  need(row.type === "add", `${where}.type`);
  need(isValidId(row.id), `${where}.id`);
  need(isValidId(row.deviceId), `${where}.deviceId`);
  const stamp = stampOf(row.stamp, `${where}.stamp`, ctx);
  need(
    typeof row.deviceTime === "number" && Number.isFinite(row.deviceTime),
    `${where}.deviceTime`,
  );
  need(Number.isInteger(row.protocol), `${where}.protocol`);
  need(isValidId(row.addId), `${where}.addId`);
  need(isValidId(row.itemId), `${where}.itemId`);
  need(row.name === undefined, `${where}.name`);
  need(isNoteText(row.note), `${where}.note`);
  need(typeof row.urgent === "boolean", `${where}.urgent`);
  return {
    id: row.id as string,
    deviceId: row.deviceId as string,
    stamp,
    deviceTime: row.deviceTime as number,
    protocol: row.protocol as number,
    type: "add",
    addId: row.addId as string,
    itemId: row.itemId as string,
    note: row.note as string,
    urgent: row.urgent as boolean,
  };
}

function checkList<T>(
  value: unknown,
  where: string,
  check: (entry: unknown, where: string) => T,
  max: number,
): T[] {
  need(Array.isArray(value) && value.length <= max, where);
  return (value as unknown[]).map((entry, i) => check(entry, `${where}[${i}]`));
}

function uniqueIds(rows: { id: string }[], where: string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    need(!seen.has(row.id), `${where} has a repeated id`);
    seen.add(row.id);
  }
}

/** The checks that need no stored data: they hold between rows of one batch or one file. */
function checkLocal(rows: Partial<ImportRows>, where: string): void {
  const items = rows.items ?? [];
  const pointers = rows.pointers ?? [];
  uniqueIds(rows.stores ?? [], `${where}.stores`);
  uniqueIds(items, `${where}.items`);
  uniqueIds(pointers, `${where}.pointers`);
  uniqueIds(rows.adds ?? [], `${where}.adds`);
  uniqueIds(rows.purchases ?? [], `${where}.purchases`);
  uniqueIds(rows.ops ?? [], `${where}.ops`);
  const itemIds = new Set(items.map((row) => row.id));
  pointers.forEach((row, i) => {
    need(!itemIds.has(row.id), `${where}.pointers[${i}].id`);
  });
  // Every key belongs to exactly one item.
  const owners = new Map<string, string>();
  items.forEach((row, i) => {
    need(!owners.has(row.key), `${where}.items[${i}].key`);
    owners.set(row.key, row.id);
    for (const key of row.extraKeys) {
      need(!owners.has(key), `${where}.items[${i}].extraKeys`);
      owners.set(key, row.id);
    }
  });
}

/** The checks across a whole file or plan: everything named must be there. */
function checkReferences(rows: ImportRows, where: string): void {
  const itemIds = new Set(rows.items.map((row) => row.id));
  const known = new Set([...itemIds, ...rows.pointers.map((row) => row.id)]);
  // A pointer leads straight to an item. That also rules out a cycle and a dangling target.
  rows.pointers.forEach((row, i) => {
    need(itemIds.has(row.target), `${where}.pointers[${i}].target`);
  });
  rows.adds.forEach((row, i) => {
    need(known.has(row.itemId), `${where}.adds[${i}].itemId`);
  });
  rows.purchases.forEach((row, i) => {
    need(known.has(row.itemId), `${where}.purchases[${i}].itemId`);
  });
  (rows.ops ?? []).forEach((row, i) => {
    need(known.has(row.itemId), `${where}.ops[${i}].itemId`);
  });
}

// ---- batches -----------------------------------------------------------------------------------

export function batchSize(batch: ImportBatch): number {
  return (
    (batch.stores?.length ?? 0) +
    (batch.items?.length ?? 0) +
    (batch.pointers?.length ?? 0) +
    (batch.adds?.length ?? 0) +
    (batch.purchases?.length ?? 0) +
    (batch.ops?.length ?? 0)
  );
}

/** Match keys the batch writes: each item's key and extra keys. (A store row writes no key.) */
export function batchKeys(batch: ImportBatch): number {
  return (batch.items ?? []).reduce((total, item) => total + 1 + item.extraKeys.length, 0);
}

/**
 * Validates an untrusted batch and returns it rebuilt in canonical form. Checks each row and what
 * holds between the rows of THIS batch; what depends on stored rows (a key another item owns, a
 * pointer target that must exist) is checked where the batch is applied.
 */
export function parseImportBatch(value: unknown, ctx: CheckContext): Parsed<ImportBatch> {
  try {
    need(isRecord(value), "batch");
    const input = value as Record<string, unknown>;
    for (const name of Object.keys(input)) {
      need(
        ["stores", "items", "pointers", "adds", "purchases", "ops"].includes(name),
        `batch.${name}`,
      );
    }
    const batch: ImportBatch = {};
    if (input.stores !== undefined) {
      batch.stores = checkList(
        input.stores,
        "stores",
        (entry, where) => checkStore(entry, where, ctx),
        MAX_BATCH_ROWS,
      );
    }
    if (input.items !== undefined) {
      batch.items = checkList(
        input.items,
        "items",
        (entry, where) => checkItem(entry, where, ctx),
        MAX_BATCH_ROWS,
      );
    }
    if (input.pointers !== undefined) {
      batch.pointers = checkList(input.pointers, "pointers", checkPointer, MAX_BATCH_ROWS);
    }
    if (input.adds !== undefined) {
      batch.adds = checkList(
        input.adds,
        "adds",
        (entry, where) => checkAdd(entry, where, ctx),
        MAX_BATCH_ROWS,
      );
    }
    if (input.purchases !== undefined) {
      batch.purchases = checkList(
        input.purchases,
        "purchases",
        (entry, where) => checkPurchase(entry, where, ctx),
        MAX_BATCH_ROWS,
      );
    }
    if (input.ops !== undefined) {
      batch.ops = checkList(
        input.ops,
        "ops",
        (entry, where) => checkAddOp(entry, where, ctx),
        MAX_BATCH_ROWS,
      );
    }
    need(batchSize(batch) <= MAX_BATCH_ROWS, "batch is over the row limit");
    need(batchKeys(batch) <= MAX_BATCH_KEYS, "batch is over the key limit");
    checkLocal(batch, "batch");
    return { ok: true, value: batch };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message };
    throw error;
  }
}

export interface BatchLimits {
  maxRows?: number;
  maxKeys?: number;
  maxBytes?: number;
}

const ORDER = ["stores", "items", "pointers", "purchases", "adds", "ops"] as const;

/**
 * Cuts rows into batches in the order they must be applied: stores, items, then pointers, purchases
 * and adds, then operations (everything a later row names comes before it). A batch holds one kind of
 * row and stays within the row, key and byte limits (the bytes are the request body's, so every
 * batch is accepted by the server's body cap). A single row that cannot fit alone is an error naming
 * its table and ID.
 */
export function splitIntoBatches(
  rows: Partial<ImportRows>,
  limits: BatchLimits = {},
): Parsed<ImportBatch[]> {
  const maxRows = limits.maxRows ?? MAX_BATCH_ROWS;
  const maxKeys = limits.maxKeys ?? MAX_BATCH_KEYS;
  const maxBytes = limits.maxBytes ?? MAX_REQUEST_BYTES;
  const batches: ImportBatch[] = [];
  for (const name of ORDER) {
    const list = (rows[name] ?? []) as { id: string; extraKeys?: string[] }[];
    // `{"name":[` and `]}` around the rows, and a comma between rows.
    const wrapper = name.length + 7;
    let current: unknown[] = [];
    let bytes = wrapper;
    let keys = 0;
    const flush = () => {
      if (current.length > 0) batches.push({ [name]: current } as ImportBatch);
      current = [];
      bytes = wrapper;
      keys = 0;
    };
    for (const row of list) {
      const size = jsonBytes(row);
      const rowKeys = name === "items" ? 1 + (row.extraKeys?.length ?? 0) : 0;
      if (wrapper + size > maxBytes || rowKeys > maxKeys) {
        const id = isValidId(row.id) ? row.id : "<invalid id>";
        return { ok: false, error: `a row in ${name} (id ${id}) is too large for one request` };
      }
      const added = size + (current.length > 0 ? 1 : 0);
      if (current.length >= maxRows || bytes + added > maxBytes || keys + rowKeys > maxKeys)
        flush();
      bytes += size + (current.length > 0 ? 1 : 0);
      keys += rowKeys;
      current.push(row);
    }
    flush();
  }
  return { ok: true, value: batches };
}

// ---- whole files and plans ---------------------------------------------------------------------

/**
 * The store rules that hold between rows, from the same functions the data check uses: at most
 * MAX_CUSTOM_STORE_ROWS custom rows and MAX_LIVE_STORES live stores, and no two live stores with
 * one name key. The error names the table, and the position of the second store of a clash.
 */
function checkStoreSet(stores: StoreRow[], where: string): void {
  const lookups = { ...NO_OTHER_ROWS, stores: () => stores };
  const set = storeSetKinds(lookups);
  need(!set.includes("store-row-limit"), `${where}.stores has too many rows`);
  need(!set.includes("store-live-limit"), `${where}.stores has too many live stores`);
  stores.forEach((row, i) => {
    need(
      !storeRowKinds(row, lookups).includes("store-name-duplicate"),
      `${where}.stores[${i}].name`,
    );
  });
}

/**
 * Validates every row of a whole file or plan the way the server will, in "reject" mode, and every
 * relation between rows. `where` names the root in error positions ("rows" for a file).
 */
export function validateRows(
  value: Record<string, unknown>,
  where: string,
  now: number,
): Parsed<ImportRows> {
  try {
    const ctx: CheckContext = { now, stamps: "reject" };
    const huge = MAX_FILE_ROWS;
    const stores = checkList(
      value.stores,
      `${where}.stores`,
      (e, w) => checkStore(e, w, ctx),
      huge,
    );
    checkStoreSet(stores, where);
    const items = checkList(value.items, `${where}.items`, (e, w) => checkItem(e, w, ctx), huge);
    const pointers = checkList(value.pointers, `${where}.pointers`, checkPointer, huge);
    const adds = checkList(value.adds, `${where}.adds`, (e, w) => checkAdd(e, w, ctx), huge);
    const purchases = checkList(
      value.purchases,
      `${where}.purchases`,
      (e, w) => checkPurchase(e, w, ctx),
      huge,
    );
    const ops =
      value.ops === undefined
        ? []
        : checkList(value.ops, `${where}.ops`, (e, w) => checkAddOp(e, w, ctx), huge);
    need(
      stores.length +
        items.length +
        pointers.length +
        adds.length +
        purchases.length +
        ops.length <=
        MAX_FILE_ROWS,
      `${where} is over the row limit`,
    );
    const rows: ImportRows = { items, pointers, adds, purchases, stores, ops };
    checkLocal(rows, where);
    checkReferences(rows, where);
    return { ok: true, value: rows };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message };
    throw error;
  }
}

/** What a file the reader accepted says about itself, and how many items it had to re-key. */
export type ReadExport = ExportFile & { rekeyed: number };

/** An item row whose name and keys can be re-keyed. Anything else is left for the row checks to refuse. */
function isRekeyable(value: unknown): value is ItemRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    Array.isArray(value.extraKeys) &&
    value.extraKeys.every((key) => typeof key === "string")
  );
}

/**
 * Brings the items of a file written under older matching rules up to the current ones. A file with
 * a malformed or repeated item is returned as it is: validateRows names the position. A clash
 * between two items, or a name with no key left, refuses the file with a count and nothing else.
 */
function rekeyOldItems(rows: Record<string, unknown>): {
  rows: Record<string, unknown>;
  count: number;
} {
  const items = rows.items;
  if (!Array.isArray(items) || !items.every(isRekeyable)) return { rows, count: 0 };
  if (new Set(items.map((item) => item.id)).size !== items.length) return { rows, count: 0 };
  const result = rekeyItems(items);
  if (!result.ok) {
    const count = result.items.length;
    throw new Invalid(
      result.error === "collision"
        ? `${count} items would share a match key under the current matching rules, so this file cannot be restored as it is`
        : `${count} items have a name that gives no match key under the current matching rules`,
    );
  }
  const changed = new Map(result.changed.map((row) => [row.id, row]));
  return {
    rows: { ...rows, items: items.map((item) => changed.get(item.id) ?? item) },
    count: result.changed.length,
  };
}

/**
 * Validates a parsed export file (the JSON value). Rejects unknown versions and anything the server
 * would refuse. A file from older matching rules is re-keyed first; `rekeyed` says how many items
 * that changed.
 */
export function parseExportFile(value: unknown, now: number): Parsed<ReadExport> {
  try {
    need(isRecord(value), "file");
    const file = value as Record<string, unknown>;
    need(file.format === EXPORT_FORMAT, "format");
    // Versions OLDEST_EXPORT_VERSION to EXPORT_VERSION are read; a file is presented as the current one.
    const fileVersion = file.version;
    if (fileVersion !== OLDEST_EXPORT_VERSION && fileVersion !== EXPORT_VERSION) {
      if (typeof fileVersion !== "number") need(false, "version");
      const newer = (fileVersion as number) > EXPORT_VERSION;
      throw new Invalid(
        newer
          ? `version ${fileVersion} is newer than this tool reads (version ${EXPORT_VERSION}); update the tool`
          : `version ${fileVersion} is older than this tool reads (version ${OLDEST_EXPORT_VERSION} to ${EXPORT_VERSION}) and can no longer be restored`,
      );
    }
    const normalizeVersion = file.normalizeVersion === undefined ? 1 : file.normalizeVersion;
    need(
      Number.isInteger(normalizeVersion) && (normalizeVersion as number) >= 1,
      "normalizeVersion",
    );
    if ((normalizeVersion as number) > NORMALIZE_VERSION) {
      throw new Invalid(
        `the file was written under newer matching rules (file ${normalizeVersion}, this tool ${NORMALIZE_VERSION}); update the tool`,
      );
    }
    need(typeof file.exportedAt === "string" && file.exportedAt.length <= 64, "exportedAt");
    need(typeof file.epoch === "string" && file.epoch.length <= 128, "epoch");
    need(file.state === "empty" || file.state === "importing" || file.state === "ready", "state");
    need(
      Number.isSafeInteger(file.sequenceStart) && (file.sequenceStart as number) >= 0,
      "sequenceStart",
    );
    need(
      Number.isSafeInteger(file.sequenceEnd) && (file.sequenceEnd as number) >= 0,
      "sequenceEnd",
    );
    need(file.sequenceStart === file.sequenceEnd, "sequenceEnd differs from sequenceStart");
    need(isRecord(file.rows), "rows");
    // A version 1 file has no stores and may not claim any; it reads as a household with none.
    let fileRows = file.rows as Record<string, unknown>;
    if (fileVersion === OLDEST_EXPORT_VERSION) {
      need(!Object.hasOwn(fileRows, "stores"), "rows.stores");
      fileRows = { ...fileRows, stores: [] };
    }
    const older = (normalizeVersion as number) < NORMALIZE_VERSION;
    const rekeyed = older ? rekeyOldItems(fileRows) : { rows: fileRows, count: 0 };
    const checked = validateRows(rekeyed.rows, "rows", now);
    if (!checked.ok) return checked;
    const { items, pointers, adds, purchases, stores } = checked.value;
    return {
      ok: true,
      value: {
        rekeyed: rekeyed.count,
        format: EXPORT_FORMAT,
        version: EXPORT_VERSION,
        normalizeVersion: NORMALIZE_VERSION,
        exportedAt: file.exportedAt as string,
        epoch: file.epoch as string,
        state: file.state as ExportFile["state"],
        sequenceStart: file.sequenceStart as number,
        sequenceEnd: file.sequenceEnd as number,
        rows: { items, pointers, adds, purchases, stores },
      },
    };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message };
    throw error;
  }
}

/** Parses export file text. The error names a position or field, never content. */
export function parseExportText(text: string, now: number): Parsed<ReadExport> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "the file is not valid JSON" };
  }
  return parseExportFile(value, now);
}

export function buildExportFile(input: {
  exportedAt: string;
  epoch: string;
  state: ExportFile["state"];
  sequenceStart: number;
  sequenceEnd: number;
  rows: ExportRows;
}): ExportFile {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    normalizeVersion: NORMALIZE_VERSION,
    ...input,
  };
}
