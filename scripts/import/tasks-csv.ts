// Reads a task-list CSV export and plans the import. Pure: text in, plan out. No file, network or
// clock access, and no Node imports, so the Worker tests can use it too.
//
// The CSV is read by header NAME; columns other than the five required ones are ignored.
//
// Planning (see planImport):
//  - Each row's text goes through the app's own `parseEntry`, so "2 avocados" splits into the item
//    "avocados" and the note "2", exactly as typing it on the Add screen would.
//  - Rows are grouped by match key. The shown name is the most-used spelling of the NAME part (ties:
//    the most recent). Match keys decide what combines, so "Avocado", "avocados" and "2 avocados"
//    become one item.
//  - Two passes over the file decide which form of a quantity-prefixed row is the item. Pass one
//    collects every key the file could produce; pass two parses each row against that complete
//    vocabulary. One pass would decide each row against only the rows before it, so the result would
//    depend on the order of the file ("2 avocados" before "avocado" would not see it). Two passes make
//    the outcome independent of row order.
//  - A completed row with a completed date becomes one imported purchase per item per LOCAL date in
//    the chosen time zone. A completed row without one is skipped and counted. A row that is not
//    completed becomes an open `add` operation (the quantity, if any, is its note).
//  - Every ID is a digest of the item's match key, of item + date, or of the source task ID, so
//    planning the same file twice gives identical IDs and a repeated batch changes nothing.

import { formatStamp } from "../../shared/clock.ts";
import type { ItemRow, PurchaseRow } from "../../shared/model.ts";
import { MAX_NAME_LENGTH, matchKey } from "../../shared/normalize.ts";
import type { AddOp } from "../../shared/ops.ts";
import { parseEntry } from "../../shared/parse-entry.ts";
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export const REQUIRED_COLUMNS = [
  "taskName",
  "createdDate",
  "completedDate",
  "completed",
  "taskId",
] as const;

/** The device that "made" imported operations and the stamp of an imported name. */
export const IMPORT_DEVICE = "import";
export const IMPORT_STAMP = formatStamp(0, 0, IMPORT_DEVICE);

// ---- CSV ---------------------------------------------------------------------------------------

export class CsvError extends Error {}

/**
 * Parses CSV text into rows of fields. Handles a leading byte-order mark, quoted fields with doubled
 * quotes, commas and line breaks inside quotes, CRLF, LF and CR line ends, and a missing final line
 * end. Blank lines are skipped. Rows may be shorter or longer than the header.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let atFieldStart = true;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  const endRow = () => {
    row.push(field);
    field = "";
    atFieldStart = true;
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const ch = text[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      i += 1;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      atFieldStart = true;
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      endRow();
    } else {
      field += ch;
      atFieldStart = false;
      i += 1;
    }
  }
  if (inQuotes) throw new CsvError("the file ends inside a quoted field");
  if (field !== "" || row.length > 0) endRow();
  return rows;
}

export interface TaskRecord {
  /** Position among the data rows, from 1. */
  row: number;
  taskId: string;
  taskName: string;
  completed: string;
  createdDate: string;
  completedDate: string;
}

/** Reads the records by header name. A missing required column is an error that names it. */
export function readTasks(text: string): Parsed<TaskRecord[]> {
  let table: string[][];
  try {
    table = parseCsv(text);
  } catch (error) {
    if (error instanceof CsvError) return { ok: false, error: error.message };
    throw error;
  }
  const header = table[0];
  if (header === undefined) return { ok: false, error: "the file is empty" };
  const index = new Map<string, number>();
  header.forEach((name, position) => {
    const clean = name.trim();
    if (!index.has(clean)) index.set(clean, position);
  });
  const missing = REQUIRED_COLUMNS.filter((name) => !index.has(name));
  if (missing.length > 0) {
    return { ok: false, error: `missing required column: ${missing.join(", ")}` };
  }
  const at = (row: string[], name: (typeof REQUIRED_COLUMNS)[number]): string =>
    row[index.get(name) as number] ?? "";
  const records = table.slice(1).map(
    (row, position): TaskRecord => ({
      row: position + 1,
      taskId: at(row, "taskId").trim(),
      taskName: at(row, "taskName"),
      completed: at(row, "completed").trim().toLowerCase(),
      createdDate: at(row, "createdDate").trim(),
      completedDate: at(row, "completedDate").trim(),
    }),
  );
  return { ok: true, value: records };
}

// ---- time --------------------------------------------------------------------------------------

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/;

/** Milliseconds since the epoch for a UTC timestamp like 2026-03-09T17:42:11.123456Z; null if not one. */
export function parseTimestamp(text: string): number | null {
  const match = TIMESTAMP.exec(text);
  if (match === null) return null;
  const [, y, mo, d, h, mi, s, fraction] = match;
  const ms = Number(`${fraction ?? ""}000`.slice(0, 3));
  const value = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
    ms,
  );
  return Number.isNaN(value) ? null : value;
}

/** The machine's time zone name. */
export const machineTimeZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A function from an instant to the local date (YYYY-MM-DD) in a zone, or an error for an unknown zone. */
export function localDateIn(timeZone: string): Parsed<(ms: number) => string> {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return { ok: false, error: "unknown time zone (use an IANA name such as America/Denver)" };
  }
  return {
    ok: true,
    value: (ms) => {
      const parts = format.formatToParts(ms);
      const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
      return `${get("year").padStart(4, "0")}-${get("month")}-${get("day")}`;
    },
  };
}

// ---- IDs ---------------------------------------------------------------------------------------

/** First 24 hex characters (96 bits) of the SHA-256 of the text. */
export async function digest(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  // Web Crypto exists in Node 24 and in workerd; the Node-only type libraries do not declare it.
  const { subtle } = (
    globalThis as unknown as {
      crypto: { subtle: { digest(name: string, data: Uint8Array): Promise<ArrayBuffer> } };
    }
  ).crypto;
  const hash = await subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
}

export const itemIdFor = async (key: string) => `i_${await digest(`item:${key}`)}`;
export const purchaseIdFor = async (itemId: string, date: string) =>
  `p_${await digest(`purchase:${itemId}:${date}`)}`;
export const addIdFor = async (taskId: string) => `a_${await digest(`add:${taskId}`)}`;
export const opIdFor = async (taskId: string) => `o_${await digest(`op:${taskId}`)}`;

// ---- planning ----------------------------------------------------------------------------------

export interface SkippedName {
  /** Data row number, from 1. */
  row: number;
  length: number;
  /** The first characters, for the deployer's terminal only. */
  preview: string;
}

export interface MergedItem {
  id: string;
  name: string;
  key: string;
  /** Rows that landed on this item. */
  uses: number;
  /** Every spelling of the name part, most used first. */
  spellings: { text: string; count: number }[];
}

export interface PlanReport {
  timeZone: string;
  rowsRead: number;
  completedRows: number;
  openRows: number;
  skipped: {
    noCompletedDate: number;
    unreadableDate: number;
    unreadableFlag: number;
    openWithoutId: number;
    duplicateOpen: number;
    tooLong: SkippedName[];
    noKey: SkippedName[];
  };
  items: MergedItem[];
  purchases: number;
  openLines: number;
}

export interface ImportPlan {
  items: ItemRow[];
  purchases: PurchaseRow[];
  /** One `add` operation per open task. */
  ops: AddOp[];
  report: PlanReport;
}

interface Kept {
  record: TaskRecord;
  text: string;
  completed: boolean;
  /** Completed rows: when it was completed. Open rows: when it was created. */
  when: number;
  createdMs: number;
}

const clean = (text: string): string => text.replace(/\s+/g, " ").trim();
/** C0 controls, DEL and C1 controls. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export async function planImport(
  csv: string,
  options: { timeZone?: string } = {},
): Promise<Parsed<ImportPlan>> {
  const timeZone = options.timeZone ?? machineTimeZone();
  const zone = localDateIn(timeZone);
  if (!zone.ok) return zone;
  const localDate = zone.value;

  const read = readTasks(csv);
  if (!read.ok) return read;

  const skipped: PlanReport["skipped"] = {
    noCompletedDate: 0,
    unreadableDate: 0,
    unreadableFlag: 0,
    openWithoutId: 0,
    duplicateOpen: 0,
    tooLong: [],
    noKey: [],
  };
  const kept: Kept[] = [];
  const openIds = new Set<string>();
  let completedRows = 0;
  let openRows = 0;

  for (const record of read.value) {
    const text = clean(record.taskName);
    const preview = text.slice(0, 30);
    if (text.length > MAX_NAME_LENGTH) {
      skipped.tooLong.push({ row: record.row, length: text.length, preview });
      continue;
    }
    // A name with a control character (an escape sequence, a bell) is not a usable name: the
    // server would refuse the whole batch that held it.
    if (matchKey(text) === "" || CONTROL.test(text)) {
      skipped.noKey.push({ row: record.row, length: text.length, preview });
      continue;
    }
    if (record.completed !== "true" && record.completed !== "false") {
      skipped.unreadableFlag += 1;
      continue;
    }
    const createdMs = parseTimestamp(record.createdDate) ?? 0;
    if (record.completed === "true") {
      completedRows += 1;
      if (record.completedDate === "") {
        skipped.noCompletedDate += 1;
        continue;
      }
      const when = parseTimestamp(record.completedDate);
      if (when === null) {
        skipped.unreadableDate += 1;
        continue;
      }
      kept.push({ record, text, completed: true, when, createdMs });
    } else {
      openRows += 1;
      if (record.taskId === "") {
        skipped.openWithoutId += 1;
        continue;
      }
      if (openIds.has(record.taskId)) {
        skipped.duplicateOpen += 1;
        continue;
      }
      openIds.add(record.taskId);
      kept.push({ record, text, completed: false, when: createdMs, createdMs });
    }
  }

  // Pass one: the key each row lands on when nothing is known (a quantity-prefixed row falls back to
  // its shortest form, a plain row to itself). That set is the file's whole vocabulary.
  const vocabulary = new Set<string>();
  for (const row of kept) {
    const bare = parseEntry(row.text, () => false);
    if (bare !== null) vocabulary.add(bare.key);
  }

  // Pass two: parse every row against the whole vocabulary and group by key.
  interface Group {
    key: string;
    uses: number;
    spellings: Map<string, { count: number; last: number; position: number }>;
  }
  const groups = new Map<string, Group>();
  const parsedRows: { row: Kept; key: string; note: string }[] = [];
  kept.forEach((row, position) => {
    const parsed = parseEntry(row.text, (key) => vocabulary.has(key));
    if (parsed === null) return;
    let group = groups.get(parsed.key);
    if (group === undefined) {
      group = { key: parsed.key, uses: 0, spellings: new Map() };
      groups.set(parsed.key, group);
    }
    group.uses += 1;
    const seen = group.spellings.get(parsed.name);
    if (seen === undefined) {
      group.spellings.set(parsed.name, { count: 1, last: row.when, position });
    } else {
      seen.count += 1;
      if (row.when > seen.last || (row.when === seen.last && position > seen.position)) {
        seen.last = row.when;
        seen.position = position;
      }
    }
    parsedRows.push({ row, key: parsed.key, note: parsed.note });
  });

  const items: ItemRow[] = [];
  const merged: MergedItem[] = [];
  const idByKey = new Map<string, string>();
  for (const group of groups.values()) {
    const ranked = [...group.spellings].sort(
      ([, a], [, b]) => b.count - a.count || b.last - a.last || b.position - a.position,
    );
    const name = (ranked[0] as [string, unknown])[0];
    const id = await itemIdFor(group.key);
    idByKey.set(group.key, id);
    items.push({
      id,
      name,
      nameStamp: IMPORT_STAMP,
      key: group.key,
      extraKeys: [],
      dontSuggest: false,
      dontSuggestStamp: "",
    });
    merged.push({
      id,
      name,
      key: group.key,
      uses: group.uses,
      spellings: ranked.map(([text, { count }]) => ({ text, count })),
    });
  }
  items.sort((a, b) => (a.id < b.id ? -1 : 1));
  merged.sort((a, b) => b.uses - a.uses || (a.key < b.key ? -1 : 1));

  const purchaseById = new Map<string, PurchaseRow>();
  const ops: AddOp[] = [];
  for (const { row, key, note } of parsedRows) {
    const itemId = idByKey.get(key) as string;
    if (row.completed) {
      const date = localDate(row.when);
      const id = await purchaseIdFor(itemId, date);
      if (!purchaseById.has(id)) purchaseById.set(id, { id, itemId, date });
    } else {
      ops.push({
        id: await opIdFor(row.record.taskId),
        deviceId: IMPORT_DEVICE,
        stamp: formatStamp(row.createdMs, 0, IMPORT_DEVICE),
        deviceTime: row.createdMs,
        protocol: PROTOCOL_VERSION,
        type: "add",
        addId: await addIdFor(row.record.taskId),
        itemId,
        note,
        urgent: false,
      });
    }
  }
  const purchases = [...purchaseById.values()].sort((a, b) =>
    a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.id < b.id ? -1 : 1,
  );
  ops.sort((a, b) => a.deviceTime - b.deviceTime || (a.id < b.id ? -1 : 1));

  return {
    ok: true,
    value: {
      items,
      purchases,
      ops,
      report: {
        timeZone,
        rowsRead: read.value.length,
        completedRows,
        openRows,
        skipped,
        items: merged,
        purchases: purchases.length,
        openLines: ops.length,
      },
    },
  };
}

// ---- reports -----------------------------------------------------------------------------------

/**
 * Counts only: what is safe to print during a real run (no item names, no spellings).
 */
export function formatCounts(report: PlanReport): string[] {
  const s = report.skipped;
  return [
    `Rows read: ${report.rowsRead} (completed ${report.completedRows}, open ${report.openRows}); time zone ${report.timeZone}`,
    `Items: ${report.items.length}; purchase days: ${report.purchases}; open lines: ${report.openLines}`,
    `Skipped: no completed date ${s.noCompletedDate}, unreadable date ${s.unreadableDate}, unreadable flag ${s.unreadableFlag}, ` +
      `open without id ${s.openWithoutId}, repeated open task ${s.duplicateOpen}, name over ${MAX_NAME_LENGTH} characters ${s.tooLong.length}, no usable name ${s.noKey.length}`,
  ];
}

/**
 * The merge report: which spellings combine and what is skipped. It shows names, so it goes to the
 * deployer's terminal only (or to a file the deployer asked for with --report).
 */
export function formatMergeReport(report: PlanReport, limit = 60): string[] {
  const lines = formatCounts(report);
  const combined = report.items.filter((item) => item.spellings.length > 1);
  lines.push("", `Combined spellings (${combined.length} items):`);
  for (const item of combined.slice(0, limit)) {
    const spellings = item.spellings.map((s) => `${s.text} x${s.count}`).join(", ");
    lines.push(`  ${item.name}  <-  ${spellings}`);
  }
  if (combined.length > limit) lines.push(`  ... and ${combined.length - limit} more`);
  const listed = [
    ...report.skipped.tooLong.map((s) => ({ ...s, why: "over the length cap" })),
    ...report.skipped.noKey.map((s) => ({ ...s, why: "no usable name" })),
  ];
  lines.push("", `Skipped names (${listed.length}):`);
  for (const entry of listed.slice(0, limit)) {
    lines.push(`  row ${entry.row}: ${entry.why}, ${entry.length} characters, "${entry.preview}"`);
  }
  if (listed.length > limit) lines.push(`  ... and ${listed.length - limit} more`);
  return lines;
}
