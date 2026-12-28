// Views: what each screen shows, derived from rows held in memory. Pure
// functions: time, the device's UTC offset and the data come in as arguments.
// Nothing here reads the clock, the host time zone or any store.
//
// Every item ID (on an add, an imported purchase or a frozen grid order) is
// resolved through pointers first, so an item combined away, or a duplicate
// created on the other phone, counts and shows as its survivor. An add or
// purchase whose ID does not resolve to a live item is skipped, never an error.
//
// Each function is one pass over the rows plus a sort; nothing rescans the adds
// per item.

import { resolveId } from "./items.ts";
import type { AddRow, ItemRow, PointerRow, StoreRow } from "./model.ts";
import { matchKey } from "./normalize.ts";
import { parseEntry } from "./parse-entry.ts";
import { purchase, standingChecks, status } from "./status.ts";

/** A purchase written by the admin import: an item ID and a device-local date, YYYY-MM-DD. */
export interface ImportedPurchase {
  itemId: string;
  date: string;
}

/** What the phone holds in memory. */
export interface ViewInput {
  adds: AddRow[];
  items: ItemRow[];
  pointers: PointerRow[];
  importedPurchases: ImportedPurchase[];
  /** Store rows (see shared/stores.ts). Optional: only the views that group by store read them. */
  stores?: StoreRow[];
}

/**
 * "Now" and the device's time zone. `utcOffsetMinutes` is minutes EAST of UTC
 * (UTC+2 is 120) and is either a number or a function from a time in ms to the
 * offset then, for daylight-saving correctness (a phone can build it from
 * Intl; this file never does).
 *
 * The offset at `nowMs` fixes "today" and the local clock. The 04:00 cutoff is
 * then converted back to an instant with the offset in force AT the cutoff, so
 * a clock change between 04:00 and now is handled. On a clock-change night the
 * cutoff is the first instant at which the wall clock reads 04:00 under the
 * offset found at the cutoff's first estimate; zones that change clocks at or
 * across 04:00 may be off by the size of the change on that one morning.
 */
export interface ViewTime {
  nowMs: number;
  utcOffsetMinutes: number | ((ms: number) => number);
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const CLEAR_HOUR = 4;
export const GRID_SIZE = 60;
export const SEARCH_LIMIT = 50;

interface LineBase {
  /** The live item's ID (pointers resolved). */
  itemId: string;
  /** The item's shown name. */
  name: string;
  /** The adds this line groups, in add order. */
  addIds: string[];
  /** Distinct non-empty notes, in add order. */
  notes: string[];
  /** The notes joined with "; ". */
  note: string;
  urgent: boolean;
}

export interface OpenLine extends LineBase {
  kind: "open";
}

export interface CheckedLine extends LineBase {
  kind: "checked";
  /** For each add, the IDs of its standing checks: exactly what an un-check names. */
  checks: { addId: string; checks: string[] }[];
}

export type ListLine = OpenLine | CheckedLine;

/** What ranks an item. */
export interface RankInputs {
  /** Distinct purchase days in the last 12 months (window start through any future date). */
  windowDays: number;
  /** Latest purchase date ever (YYYY-MM-DD), or null when never bought. */
  lastDate: string | null;
  /** Distinct purchase days ever. */
  allTimeDays: number;
}

export interface GridEntry {
  item: ItemRow;
  /** The item has an open add. */
  selected: boolean;
  rank: RankInputs;
}

export interface SearchResult extends GridEntry {
  /** The query matched at the start of a word of the name (or of a key). */
  prefix: boolean;
}

export interface SearchView {
  results: SearchResult[];
  /** Whether to offer the typed text as a new item. */
  offerAddNew: boolean;
}

// ---------------------------------------------------------------- time

function offsetAt(time: ViewTime, ms: number): number {
  const { utcOffsetMinutes } = time;
  return typeof utcOffsetMinutes === "function" ? utcOffsetMinutes(ms) : utcOffsetMinutes;
}

/** The device-local date, YYYY-MM-DD, at `ms`. */
function localDate(time: ViewTime, ms: number): string {
  return new Date(ms + offsetAt(time, ms) * MINUTE).toISOString().slice(0, 10);
}

/**
 * The most recent 04:00 device-local time at or before now, as an instant. A
 * checked add is hidden when its check time is strictly before this.
 */
export function clearCutoff(time: ViewTime): number {
  const localNow = time.nowMs + offsetAt(time, time.nowMs) * MINUTE;
  let localCutoff = Math.floor(localNow / DAY) * DAY + CLEAR_HOUR * HOUR;
  if (localCutoff > localNow) localCutoff -= DAY;
  const guess = localCutoff - offsetAt(time, time.nowMs) * MINUTE;
  return localCutoff - offsetAt(time, guess) * MINUTE;
}

/**
 * First date (inclusive) inside "the last 12 months": today's device-local date
 * one calendar year back, 29 February clamped to 28 February.
 */
export function windowStart(time: ViewTime): string {
  const today = localDate(time, time.nowMs);
  const year = Number(today.slice(0, 4)) - 1;
  const month = today.slice(5, 7);
  let day = today.slice(8, 10);
  if (month === "02" && day === "29") day = "28";
  return `${String(year).padStart(4, "0")}-${month}-${day}`;
}

// ---------------------------------------------------------------- indexes

interface Index {
  itemById: Map<string, ItemRow>;
  /** The live item ID an ID stands for, or undefined when it resolves to nothing live. */
  resolve: (id: string) => string | undefined;
}

function buildIndex(input: ViewInput): Index {
  const itemById = new Map<string, ItemRow>();
  for (const item of input.items) itemById.set(item.id, item);
  const target = new Map<string, string>();
  for (const pointer of input.pointers) target.set(pointer.id, pointer.target);
  const pointerTarget = (id: string) => target.get(id);
  const resolve = (id: string): string | undefined => {
    const resolved = resolveId(id, pointerTarget);
    return resolved !== undefined && itemById.has(resolved) ? resolved : undefined;
  };
  return { itemById, resolve };
}

const bySlotThenId = (a: AddRow, b: AddRow) =>
  a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

// ---------------------------------------------------------------- list

interface Group {
  itemId: string;
  adds: AddRow[];
}

function toLine<K extends "open" | "checked">(
  kind: K,
  group: Group,
  index: Index,
): LineBase & { kind: K } {
  const notes: string[] = [];
  let urgent = false;
  for (const add of group.adds) {
    if (add.note !== "" && !notes.includes(add.note)) notes.push(add.note);
    if (add.urgent) urgent = true;
  }
  return {
    kind,
    itemId: group.itemId,
    name: (index.itemById.get(group.itemId) as ItemRow).name,
    addIds: group.adds.map((add) => add.id),
    notes,
    note: notes.join("; "),
    urgent,
  };
}

/**
 * The List screen: urgent open lines, then other open lines (both by earliest
 * add), then checked lines not yet hidden (by earliest check). At most one open
 * and one checked line per item.
 */
export function listView(input: ViewInput, time: ViewTime): ListLine[] {
  const index = buildIndex(input);
  const cutoff = clearCutoff(time);
  const open = new Map<string, Group>();
  const checked = new Map<string, Group & { firstCheck: number }>();

  // Sorted once so each group's adds, and the groups' order, are in add order.
  const adds = [...input.adds].sort(bySlotThenId);
  for (const add of adds) {
    const state = status(add);
    if (state === "removed") continue;
    const itemId = index.resolve(add.itemId);
    if (itemId === undefined) continue;
    if (state === "open") {
      const group = open.get(itemId);
      if (group === undefined) open.set(itemId, { itemId, adds: [add] });
      else group.adds.push(add);
      continue;
    }
    const bought = purchase(add);
    // Hidden once the earliest standing check is before the most recent 04:00.
    // A check stamped in the future is not before it, so it shows.
    if (bought === null || bought.deviceTime < cutoff) continue;
    const group = checked.get(itemId);
    if (group === undefined) {
      checked.set(itemId, { itemId, adds: [add], firstCheck: bought.deviceTime });
    } else {
      group.adds.push(add);
      group.firstCheck = Math.min(group.firstCheck, bought.deviceTime);
    }
  }

  const openLines = [...open.values()].map((group) => toLine("open", group, index));
  const urgent = openLines.filter((line) => line.urgent);
  const rest = openLines.filter((line) => !line.urgent);
  const checkedLines = [...checked.values()]
    .map((group, position) => ({ group, position }))
    .sort((a, b) => a.group.firstCheck - b.group.firstCheck || a.position - b.position)
    .map(({ group }): CheckedLine => {
      return {
        ...toLine("checked", group, index),
        checks: group.adds.map((add) => ({
          addId: add.id,
          checks: standingChecks(add).map((check) => check.id),
        })),
      };
    });
  return [...urgent, ...rest, ...checkedLines];
}

// ---------------------------------------------------------------- ranking

interface ItemStats {
  days: Set<string>;
  selected: boolean;
}

interface Stats {
  index: Index;
  byItem: Map<string, ItemStats>;
  start: string;
}

/** One pass over adds and imported purchases: purchase days and open adds per live item. */
function collect(input: ViewInput, time: ViewTime): Stats {
  const index = buildIndex(input);
  const byItem = new Map<string, ItemStats>();
  const statsFor = (itemId: string): ItemStats => {
    let stats = byItem.get(itemId);
    if (stats === undefined) {
      stats = { days: new Set(), selected: false };
      byItem.set(itemId, stats);
    }
    return stats;
  };
  for (const add of input.adds) {
    const state = status(add);
    if (state === "removed") continue;
    const itemId = index.resolve(add.itemId);
    if (itemId === undefined) continue;
    if (state === "open") {
      statsFor(itemId).selected = true;
      continue;
    }
    const bought = purchase(add);
    if (bought !== null) statsFor(itemId).days.add(bought.date);
  }
  for (const imported of input.importedPurchases) {
    const itemId = index.resolve(imported.itemId);
    if (itemId !== undefined) statsFor(itemId).days.add(imported.date);
  }
  return { index, byItem, start: windowStart(time) };
}

function rankOf(stats: ItemStats | undefined, start: string): RankInputs {
  if (stats === undefined) return { windowDays: 0, lastDate: null, allTimeDays: 0 };
  let windowDays = 0;
  let lastDate: string | null = null;
  for (const date of stats.days) {
    if (date >= start) windowDays += 1;
    if (lastDate === null || date > lastDate) lastDate = date;
  }
  return { windowDays, lastDate, allTimeDays: stats.days.size };
}

const folded = (text: string) => text.toLowerCase();

/**
 * The ranking order: distinct purchase days in the last 12 months (more
 * first), then the most recent purchase, then all-time purchase days, then
 * name (case-folded), then ID so the order is total.
 */
function compareRank(a: GridEntry, b: GridEntry): number {
  if (a.rank.windowDays !== b.rank.windowDays) return b.rank.windowDays - a.rank.windowDays;
  if (a.rank.lastDate !== b.rank.lastDate) {
    if (a.rank.lastDate === null) return 1;
    if (b.rank.lastDate === null) return -1;
    return a.rank.lastDate > b.rank.lastDate ? -1 : 1;
  }
  if (a.rank.allTimeDays !== b.rank.allTimeDays) return b.rank.allTimeDays - a.rank.allTimeDays;
  const an = folded(a.item.name);
  const bn = folded(b.item.name);
  if (an !== bn) return an < bn ? -1 : 1;
  return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
}

function entryFor(item: ItemRow, stats: Stats): GridEntry {
  const itemStats = stats.byItem.get(item.id);
  return {
    item,
    selected: itemStats?.selected ?? false,
    rank: rankOf(itemStats, stats.start),
  };
}

// ---------------------------------------------------------------- grid

/**
 * The Add screen grid: items with a purchase day in the last 12 months that are
 * not marked "don't suggest", in ranking order, up to 60.
 *
 * With `frozenOrder` (item IDs captured when the screen opened) the entries
 * come back in that order instead: each ID is resolved through pointers (a
 * combined-away item shows as its survivor in the same position; a survivor
 * already listed is not repeated), IDs that resolve to nothing are dropped,
 * nothing new is inserted, and "don't suggest" and the 12-month window are not
 * re-applied, so tiles do not move or vanish. Selected flags are fresh.
 */
export function gridView(
  input: ViewInput,
  time: ViewTime,
  frozenOrder?: readonly string[],
): GridEntry[] {
  const stats = collect(input, time);
  if (frozenOrder !== undefined) {
    const seen = new Set<string>();
    const entries: GridEntry[] = [];
    for (const id of frozenOrder) {
      const itemId = stats.index.resolve(id);
      if (itemId === undefined || seen.has(itemId)) continue;
      seen.add(itemId);
      entries.push(entryFor(stats.index.itemById.get(itemId) as ItemRow, stats));
      if (entries.length === GRID_SIZE) break;
    }
    return entries;
  }
  const entries: GridEntry[] = [];
  for (const item of input.items) {
    if (item.dontSuggest) continue;
    const entry = entryFor(item, stats);
    if (entry.rank.windowDays > 0) entries.push(entry);
  }
  return entries.sort(compareRank).slice(0, GRID_SIZE);
}

// ---------------------------------------------------------------- search

/** 0: query starts a word, 1: elsewhere inside, -1: no match. */
function matchClass(haystack: string, needle: string): number {
  let best = -1;
  let from = haystack.indexOf(needle);
  while (from !== -1) {
    const before = from === 0 ? "" : (haystack[from - 1] as string);
    if (before === "" || !/[\p{L}\p{N}]/u.test(before)) return 0;
    best = 1;
    from = haystack.indexOf(needle, from + 1);
  }
  return best;
}

/**
 * Search: every live item whose shown name, or a key combined into it,
 * contains the query (case-folded), word-prefix matches first, then other
 * substring matches, each group in ranking order. Includes items missing from
 * the grid. At most `limit` results. An empty query returns nothing.
 *
 * "Add new" is offered unless the typed text, split the way the Add screen
 * splits it (`parseEntry`: a leading quantity and unit go to the note, and a
 * form that matches an existing item wins), lands on a match key an item
 * already owns, its own or one combined into it. So "2 cups flour" does not
 * offer it when Flour exists, and "chee" or "cheese pizza" do when only
 * Cheese exists.
 */
export function searchView(
  input: ViewInput,
  time: ViewTime,
  query: string,
  limit = SEARCH_LIMIT,
): SearchView {
  const text = query.replace(/\s+/g, " ").trim();
  if (text === "") return { results: [], offerAddNew: false };

  const owned = new Set<string>();
  for (const item of input.items) {
    owned.add(item.key);
    for (const key of item.extraKeys) owned.add(key);
  }
  const parsed = parseEntry(text, (key) => owned.has(key));
  const offerAddNew = parsed !== null && !owned.has(parsed.key);

  const needles = [...new Set([folded(text), matchKey(text)])].filter((n) => n !== "");
  const stats = collect(input, time);
  const matches: SearchResult[] = [];
  for (const item of input.items) {
    let best = -1;
    for (const haystack of [folded(item.name), item.key, ...item.extraKeys]) {
      for (const needle of needles) {
        const found = matchClass(haystack, needle);
        if (found !== -1 && (best === -1 || found < best)) best = found;
      }
    }
    if (best === -1) continue;
    matches.push({ ...entryFor(item, stats), prefix: best === 0 });
  }
  matches.sort((a, b) => Number(b.prefix) - Number(a.prefix) || compareRank(a, b));
  return { results: matches.slice(0, limit), offerAddNew };
}
