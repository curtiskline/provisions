// Reads a task-list CSV export and plans the import. Pure: text in, plan out. No file, network or
// clock access, and no Node imports, so the Worker tests can use it too.
//
// Two layouts are read, told apart by the header row alone (see classifyHeader): the Todoist-shaped
// one (five required columns) and the simple one (`item`, `note`, `bought`; see simple-csv.ts). Both
// readers produce the same normalised rows (`Kept`) and the one planner below consumes them.
// Columns other than the layout's own are ignored.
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
//  - Simple layout: a row with a `bought` date is one purchase on that day (the date is used as
//    written, no time zone); a row without one is a line still to buy, noted with the `note` column
//    and/or the quantity split off the item text. One open line per distinct (item, note) pair.
//  - Every ID is a digest of the item's match key, of item + date, of the source task ID or (simple
//    layout, open lines) of the item key + note, so planning the same file twice gives identical IDs
//    and a repeated batch changes nothing.

import { formatStamp } from "../../shared/clock.ts";
import { EARLIEST_PURCHASE, latestPurchaseDate } from "../../shared/export-format.ts";
import type { ItemRow, PurchaseRow } from "../../shared/model.ts";
import { MAX_NAME_LENGTH, MAX_NOTE_LENGTH, matchKey } from "../../shared/normalize.ts";
import type { AddOp } from "../../shared/ops.ts";
import { parseEntry } from "../../shared/parse-entry.ts";
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";
import { cleanNoteText } from "../../shared/value-rules.ts";
import { parseBoughtDate, readSimple, SIMPLE_COLUMNS, simpleIndex } from "./simple-csv.ts";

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

export type Layout = "todoist" | "simple";

const LAYOUTS_HELP =
  `simple layout: ${SIMPLE_COLUMNS.join(", ")} (item is required); ` +
  `Todoist layout: ${REQUIRED_COLUMNS.join(", ")}; see docs/import.md`;

/**
 * Which layout a file is, from its header alone, by the first rule that fits:
 *  (a) all five Todoist columns (exact names): Todoist, whatever else the header holds;
 *  (b) an `item` column (any case, trimmed): simple; every other column is ignored;
 *  (c) some Todoist columns: "missing required column: ...", as ever;
 *  (d) otherwise an error naming both layouts (or, for a one-cell header holding `;` or a tab,
 *      one that names the separator).
 */
export function classifyHeader(header: string[]): { layout: Layout } | { error: string } {
  const names = new Set(header.map((name) => name.trim()));
  const present = REQUIRED_COLUMNS.filter((name) => names.has(name));
  if (present.length === REQUIRED_COLUMNS.length) return { layout: "todoist" };
  if (simpleIndex(header).has("item")) return { layout: "simple" };
  if (present.length > 0) {
    const missing = REQUIRED_COLUMNS.filter((name) => !names.has(name));
    return { error: `missing required column: ${missing.join(", ")}` };
  }
  const only = header.length === 1 ? (header[0] as string) : "";
  const found = only.includes(";") ? "semicolon" : only.includes("\t") ? "tab" : null;
  if (found !== null) {
    return {
      error: `this looks like a ${found}-separated file; save it as CSV with commas (see docs/import.md)`,
    };
  }
  return { error: `the header matches neither layout (${LAYOUTS_HELP})` };
}

function parseTable(text: string): Parsed<string[][]> {
  try {
    return { ok: true, value: parseCsv(text) };
  } catch (error) {
    if (error instanceof CsvError) return { ok: false, error: error.message };
    throw error;
  }
}

/** Reads the Todoist records by header name. A missing required column is an error that names it. */
export function readTasks(text: string): Parsed<TaskRecord[]> {
  const parsed = parseTable(text);
  if (!parsed.ok) return parsed;
  return readTasksFromTable(parsed.value);
}

function readTasksFromTable(table: string[][]): Parsed<TaskRecord[]> {
  const header = table[0];
  if (header === undefined) return { ok: false, error: "the file is empty" };
  const found = classifyHeader(header);
  if ("error" in found) return { ok: false, error: found.error };
  if (found.layout !== "todoist") {
    return { ok: false, error: "this file uses the simple layout, not the Todoist layout" };
  }
  const index = new Map<string, number>();
  header.forEach((name, position) => {
    const clean = name.trim();
    if (!index.has(clean)) index.set(clean, position);
  });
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
// Simple layout, open lines: identified by content. The prefixes ("add-line:", "op-line:") differ
// from "add:" and "op:" in the character after the word, so no task ID can make the same input.
const lineInput = (key: string, note: string) => JSON.stringify([key, note]);
export const addIdForLine = async (key: string, note: string) =>
  `a_${await digest(`add-line:${lineInput(key, note)}`)}`;
export const opIdForLine = async (key: string, note: string) =>
  `o_${await digest(`op-line:${lineInput(key, note)}`)}`;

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
  layout: Layout;
  /** The zone purchase days were worked out in; null for the simple layout, which applies none. */
  timeZone: string | null;
  rowsRead: number;
  /** Rows that are purchases (Todoist: completed; simple: with a `bought` date). */
  completedRows: number;
  /** Rows that are lines still to buy. */
  openRows: number;
  skipped: {
    noCompletedDate: number;
    unreadableDate: number;
    unreadableFlag: number;
    openWithoutId: number;
    duplicateOpen: number;
    /** Simple layout: the final note is over the note cap. */
    noteTooLong: number;
    /** Simple layout: a `bought` date the server would refuse (before 2000, or after tomorrow). */
    dateOutOfRange: number;
    tooLong: SkippedName[];
    noKey: SkippedName[];
  };
  /** Simple layout: which header names were used and which ignored; null for Todoist. */
  columns: { used: string[]; ignored: string[]; hasBought: boolean } | null;
  /** Simple layout: the rows skipped for an unreadable or out-of-range date, in file order. */
  badDates: SkippedDate[];
  items: MergedItem[];
  purchases: number;
  openLines: number;
}

export interface SkippedDate {
  /** Data row number, from 1 (the spreadsheet shows it one higher, the header being row 1). */
  row: number;
  /** The cell, control characters removed, cut to 20 characters. */
  value: string;
  why: "unreadable" | "out of range";
}

export interface ImportPlan {
  items: ItemRow[];
  purchases: PurchaseRow[];
  /** One `add` operation per open task. */
  ops: AddOp[];
  report: PlanReport;
}

/** One normalised row, whichever layout it came from. */
interface Kept {
  /** Data row number, from 1. */
  row: number;
  text: string;
  completed: boolean;
  /** Purchase rows: when it was bought. Open rows: when it was created. */
  when: number;
  createdMs: number;
  /**
   * What the spelling tie-break compares ("most recent wins"). Todoist and purchase rows: `when`.
   * A simple open row is the most recent thing the person wrote, so it ranks above any date.
   */
  rank: number;
  /** Purchase rows: the day, YYYY-MM-DD. */
  date: string;
  /** Todoist open rows: the task's ID. */
  taskId: string;
  /** Simple open rows: the cleaned `note` column. Null for every other row. */
  noteColumn: string | null;
}

const clean = (text: string): string => text.replace(/\s+/g, " ").trim();
/** C0 controls, DEL and C1 controls. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Open rows of a simple file get increasing times in file order from this base: 2026-01-01 UTC.
 * Why a fixed base: IDs and times must not depend on the clock, so planning twice agrees. Why this
 * one: the server pulls back only stamps AHEAD of its clock (a stamp this far in the past is
 * accepted), the list sorts adds by (stamp, id) so the file's order shows, and everything added by a
 * phone afterwards has a later stamp, so it lands after the imported lines. One millisecond a row
 * keeps the stamps distinct and, for any realistic file, far in the past.
 */
export const SIMPLE_OPEN_BASE_MS = Date.UTC(2026, 0, 1);

const noSkips = (): PlanReport["skipped"] => ({
  noCompletedDate: 0,
  unreadableDate: 0,
  unreadableFlag: 0,
  openWithoutId: 0,
  duplicateOpen: 0,
  noteTooLong: 0,
  dateOutOfRange: 0,
  tooLong: [],
  noKey: [],
});

/** The name checks both layouts share, in the same order and with the same buckets. */
function nameProblem(text: string, row: number, skipped: PlanReport["skipped"]): boolean {
  const preview = text.slice(0, 30);
  if (text.length > MAX_NAME_LENGTH) {
    skipped.tooLong.push({ row, length: text.length, preview });
    return true;
  }
  // A name with a control character (an escape sequence, a bell) is not a usable name: the
  // server would refuse the whole batch that held it.
  if (matchKey(text) === "" || CONTROL.test(text)) {
    skipped.noKey.push({ row, length: text.length, preview });
    return true;
  }
  return false;
}

interface Read {
  layout: Layout;
  timeZone: string | null;
  rowsRead: number;
  completedRows: number;
  openRows: number;
  skipped: PlanReport["skipped"];
  badDates: SkippedDate[];
  columns: PlanReport["columns"];
  kept: Kept[];
}

function readTodoistRows(
  records: TaskRecord[],
  timeZone: string,
  localDate: (ms: number) => string,
): Read {
  const skipped = noSkips();
  const kept: Kept[] = [];
  const openIds = new Set<string>();
  let completedRows = 0;
  let openRows = 0;

  for (const record of records) {
    const text = clean(record.taskName);
    if (nameProblem(text, record.row, skipped)) continue;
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
      kept.push({
        row: record.row,
        text,
        completed: true,
        when,
        createdMs,
        rank: when,
        date: localDate(when),
        taskId: "",
        noteColumn: null,
      });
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
      kept.push({
        row: record.row,
        text,
        completed: false,
        when: createdMs,
        createdMs,
        rank: createdMs,
        date: "",
        taskId: record.taskId,
        noteColumn: null,
      });
    }
  }
  return {
    layout: "todoist",
    timeZone,
    rowsRead: records.length,
    completedRows,
    openRows,
    skipped,
    badDates: [],
    columns: null,
    kept,
  };
}

/** Header names for the report: no control characters, cut to 30 characters. */
const headerName = (name: string): string =>
  name.replace(new RegExp(CONTROL.source, "g"), "").trim().slice(0, 30);

function simpleColumns(header: string[]): NonNullable<PlanReport["columns"]> {
  const used: string[] = [];
  const ignored: string[] = [];
  const seen = new Set<string>();
  for (const raw of header) {
    const key = raw.trim().toLowerCase();
    const name = headerName(raw);
    if ((SIMPLE_COLUMNS as readonly string[]).includes(key) && !seen.has(key)) {
      seen.add(key);
      used.push(key);
    } else if (name !== "") ignored.push(name);
  }
  return { used, ignored, hasBought: seen.has("bought") };
}

function readSimpleRows(table: string[][], now: number | undefined): Read {
  const records = readSimple(table);
  const columns = simpleColumns(table[0] as string[]);
  const skipped = noSkips();
  const badDates: SkippedDate[] = [];
  const latest = now === undefined ? null : latestPurchaseDate(now);
  const shown = (value: string) => value.replace(new RegExp(CONTROL.source, "g"), "").slice(0, 20);
  const kept: Kept[] = [];
  let completedRows = 0;
  let openRows = 0;

  for (const record of records) {
    const text = clean(record.item);
    if (nameProblem(text, record.row, skipped)) continue;
    if (record.bought !== "") {
      completedRows += 1;
      const when = parseBoughtDate(record.bought);
      if (when === null) {
        skipped.unreadableDate += 1;
        badDates.push({ row: record.row, value: shown(record.bought), why: "unreadable" });
        continue;
      }
      // The server's own bounds: it refuses a whole batch holding a date outside them.
      if (record.bought < EARLIEST_PURCHASE || (latest !== null && record.bought > latest)) {
        skipped.dateOutOfRange += 1;
        badDates.push({ row: record.row, value: shown(record.bought), why: "out of range" });
        continue;
      }
      kept.push({
        row: record.row,
        text,
        completed: true,
        when,
        createdMs: when,
        rank: when,
        date: record.bought,
        taskId: "",
        noteColumn: null,
      });
    } else {
      const time = SIMPLE_OPEN_BASE_MS + openRows;
      openRows += 1;
      kept.push({
        row: record.row,
        text,
        completed: false,
        when: time,
        createdMs: time,
        rank: Number.MAX_SAFE_INTEGER,
        date: "",
        taskId: "",
        noteColumn: cleanNoteText(record.note).replace(/\s+/g, " ").trim(),
      });
    }
  }
  return {
    layout: "simple",
    timeZone: null,
    rowsRead: records.length,
    completedRows,
    openRows,
    skipped,
    badDates,
    columns,
    kept,
  };
}

/** The note of a simple open line: the quantity split off the item text, then the column. */
const composeNote = (split: string, column: string): string =>
  split === column || column === "" ? split : split === "" ? column : `${split}, ${column}`;

export async function planImport(
  csv: string,
  options: {
    timeZone?: string;
    /**
     * The current time (ms), used only to refuse a simple-layout purchase date after tomorrow, as
     * the server does. The planner reads no clock, so the caller passes it; without it only the
     * lower bound applies.
     */
    now?: number;
  } = {},
): Promise<Parsed<ImportPlan>> {
  // Before anything else: text that was not saved as UTF-8 would plan to garbage, silently.
  if (csv.includes("\u0000")) {
    return {
      ok: false,
      error: "this file is not UTF-8 text (it looks like UTF-16); save it as CSV UTF-8",
    };
  }
  if (csv.includes("\ufffd")) {
    return {
      ok: false,
      error: "this file is not UTF-8 (some characters could not be read); save it as CSV UTF-8",
    };
  }
  const table = parseTable(csv);
  if (!table.ok) return table;
  const header = table.value[0];
  const found = header === undefined ? null : classifyHeader(header);
  const simple = found !== null && "layout" in found && found.layout === "simple";

  let read: Read;
  if (simple) {
    // The simple layout has no timestamps, so a time zone has no effect and is not checked.
    read = readSimpleRows(table.value, options.now);
  } else {
    const timeZone = options.timeZone ?? machineTimeZone();
    const zone = localDateIn(timeZone);
    if (!zone.ok) return zone;
    const records = readTasksFromTable(table.value);
    if (!records.ok) return records;
    read = readTodoistRows(records.value, timeZone, zone.value);
  }
  const { skipped, kept } = read;
  const isSimple = read.layout === "simple";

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
    let note = parsed.note;
    if (row.noteColumn !== null) {
      note = composeNote(parsed.note, row.noteColumn);
      if (note.length > MAX_NOTE_LENGTH) {
        skipped.noteTooLong += 1;
        return;
      }
    }
    let group = groups.get(parsed.key);
    if (group === undefined) {
      group = { key: parsed.key, uses: 0, spellings: new Map() };
      groups.set(parsed.key, group);
    }
    group.uses += 1;
    const seen = group.spellings.get(parsed.name);
    if (seen === undefined) {
      group.spellings.set(parsed.name, { count: 1, last: row.rank, position });
    } else {
      seen.count += 1;
      if (row.rank > seen.last || (row.rank === seen.last && position > seen.position)) {
        seen.last = row.rank;
        seen.position = position;
      }
    }
    parsedRows.push({ row, key: parsed.key, note });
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
  const openLines = new Set<string>();
  for (const { row, key, note } of parsedRows) {
    const itemId = idByKey.get(key) as string;
    if (row.completed) {
      const { date } = row;
      const id = await purchaseIdFor(itemId, date);
      if (!purchaseById.has(id)) purchaseById.set(id, { id, itemId, date });
    } else {
      if (isSimple) {
        // One open line per distinct (item, note): a repeat only counted as a vote for a spelling.
        const pair = lineInput(key, note);
        if (openLines.has(pair)) {
          skipped.duplicateOpen += 1;
          continue;
        }
        openLines.add(pair);
      }
      ops.push({
        id: isSimple ? await opIdForLine(key, note) : await opIdFor(row.taskId),
        deviceId: IMPORT_DEVICE,
        stamp: formatStamp(row.createdMs, 0, IMPORT_DEVICE),
        deviceTime: row.createdMs,
        protocol: PROTOCOL_VERSION,
        type: "add",
        addId: isSimple ? await addIdForLine(key, note) : await addIdFor(row.taskId),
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
        layout: read.layout,
        timeZone: read.timeZone,
        rowsRead: read.rowsRead,
        completedRows: read.completedRows,
        openRows: read.openRows,
        skipped,
        badDates: read.badDates,
        columns: read.columns,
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
  const items = `Items: ${report.items.length}; purchase days: ${report.purchases}; open lines: ${report.openLines}`;
  const names = `name over ${MAX_NAME_LENGTH} characters ${s.tooLong.length}, no usable name ${s.noKey.length}`;
  if (report.layout === "simple") {
    const c = report.columns;
    const columnLines =
      c === null
        ? []
        : [
            `Columns used: ${c.used.join(", ")}.${c.ignored.length > 0 ? ` Ignored: ${c.ignored.join(", ")}.` : ""}`,
            ...(c.hasBought ? [] : ['No "bought" column: every row is a line still to buy.']),
          ];
    return [
      "Layout: simple (item, note, bought); dates are used as written",
      ...columnLines,
      `Rows read: ${report.rowsRead} (bought ${report.completedRows}, still to buy ${report.openRows})`,
      items,
      `Skipped: unreadable date ${s.unreadableDate}, date out of range ${s.dateOutOfRange}, repeated open line ${s.duplicateOpen}, ` +
        `note over ${MAX_NOTE_LENGTH} characters ${s.noteTooLong}, ${names}`,
    ];
  }
  return [
    `Rows read: ${report.rowsRead} (completed ${report.completedRows}, open ${report.openRows}); time zone ${report.timeZone}`,
    items,
    `Skipped: no completed date ${s.noCompletedDate}, unreadable date ${s.unreadableDate}, unreadable flag ${s.unreadableFlag}, ` +
      `open without id ${s.openWithoutId}, repeated open task ${s.duplicateOpen}, ${names}`,
  ];
}

/** The most skipped-date rows the merge report lists. */
const DATE_LIST_LIMIT = 30;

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
  const simple = report.layout === "simple";
  // A simple file is a spreadsheet: show the row number the spreadsheet shows (the header is row 1).
  const rowLabel = (row: number) => (simple ? row + 1 : row);
  const listed = [
    ...report.skipped.tooLong.map((s) => ({ ...s, why: "over the length cap" })),
    ...report.skipped.noKey.map((s) => ({ ...s, why: "no usable name" })),
  ];
  if (!simple || listed.length > 0) {
    lines.push(
      "",
      `Skipped names (${listed.length})${simple ? ", rows as numbered in the spreadsheet (the header is row 1)" : ""}:`,
    );
    for (const entry of listed.slice(0, limit)) {
      lines.push(
        `  row ${rowLabel(entry.row)}: ${entry.why}, ${entry.length} characters, "${entry.preview}"`,
      );
    }
    if (listed.length > limit) lines.push(`  ... and ${listed.length - limit} more`);
  }
  if (simple && report.badDates.length > 0) {
    const dates = report.badDates;
    lines.push(
      "",
      `Skipped dates (${dates.length}), rows as numbered in the spreadsheet (the header is row 1):`,
    );
    for (const entry of dates.slice(0, DATE_LIST_LIMIT)) {
      lines.push(`  row ${rowLabel(entry.row)}: ${entry.why}, "${entry.value}"`);
    }
    if (dates.length > DATE_LIST_LIMIT) {
      lines.push(`  ... and ${dates.length - DATE_LIST_LIMIT} more`);
    }
    lines.push("  Dates must look like 2026-03-09.");
  }
  return lines;
}
