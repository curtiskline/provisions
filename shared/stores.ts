// Stores: where an item is bought. Pure helpers over StoreRow lists and item rows; the rules that
// change the rows are in shared/store-rules.ts.
//
// The three built-in stores are CONSTANTS, not rows. A stored row exists for a store only when a
// household added it, or renamed or removed a built-in one. Nothing is ever seeded, so a household
// with no store rows has exactly the three, and a phone and the server need no agreement beyond
// this file.

import { cleanName } from "./items.ts";
import type { ItemRow, StoreRow } from "./model.ts";
import { replaceControlCharacters } from "./value-rules.ts";
import type { ListLine } from "./views.ts";

export const DEFAULT_STORE_ID = "builtin-grocery";

export interface BuiltinStore {
  id: string;
  name: string;
}

/** The built-in stores. The first is the default store. */
export const BUILTIN_STORES: readonly BuiltinStore[] = [
  { id: DEFAULT_STORE_ID, name: "Grocery Store" },
  { id: "builtin-drugstore", name: "Drugstore" },
  { id: "builtin-target", name: "Target" },
];

export const MAX_STORE_NAME_LENGTH = 40;

const BUILTIN_BY_ID: ReadonlyMap<string, BuiltinStore> = new Map(
  BUILTIN_STORES.map((store) => [store.id, store]),
);

export const isBuiltinStoreId = (id: string): boolean => BUILTIN_BY_ID.has(id);

export const builtinStore = (id: string): BuiltinStore | undefined => BUILTIN_BY_ID.get(id);

// Unicode format characters (zero-width spaces, soft hyphens, direction marks...): invisible, so
// two names that differ only by them would look identical.
const FORMAT_CHARACTERS = /\p{Cf}/gu;
// The two joiners are format characters that some scripts and emoji sequences need, so a stored
// name keeps them (the comparison key does not).
const FORMAT_CHARACTERS_EXCEPT_JOINERS = /(?![\u200C\u200D])\p{Cf}/gu;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * A store name as typed, cleaned the way an item name is (control characters become spaces, then
 * `cleanName` collapses whitespace and trims), and also without format characters other than the
 * joiners U+200C and U+200D. Returns null when it is not a string, has no letter or digit once
 * cleaned (so empty, or only symbols or invisible characters), or is longer than
 * MAX_STORE_NAME_LENGTH characters once cleaned.
 *
 * Unlike an item name, the length limit applies to the cleaned name, not the text as typed.
 */
export function cleanStoreName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = cleanName(
    replaceControlCharacters(value.replace(FORMAT_CHARACTERS_EXCEPT_JOINERS, "")),
  );
  if (!HAS_LETTER_OR_DIGIT.test(name) || name.length > MAX_STORE_NAME_LENGTH) return null;
  return name;
}

/**
 * What two store names are compared by: the name without any format character (joiners too),
 * NFKC-normalised and lower-cased. Not the item match key, which folds plurals ("Targets" and
 * "Target" are different stores).
 */
export const storeNameKey = (name: string): string =>
  name.replace(FORMAT_CHARACTERS, "").normalize("NFKC").toLowerCase();

/** A store that is live: a built-in under its current name, or a custom store not removed. */
export interface LiveStore {
  id: string;
  name: string;
  nameKey: string;
}

function compareStores(a: LiveStore, b: LiveStore): number {
  if (a.id === DEFAULT_STORE_ID || b.id === DEFAULT_STORE_ID) {
    if (a.id === b.id) return 0;
    return a.id === DEFAULT_STORE_ID ? -1 : 1;
  }
  if (a.nameKey !== b.nameKey) return a.nameKey < b.nameKey ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The stores a household has, given its stored rows: the built-ins overlaid by their rows, a
 * removed store left out, in the order the screens list them (the default store first, then by
 * name key, then ID; plain code-unit comparison, so every device orders alike). The default store
 * is always live, whatever a row says.
 */
export function liveStores(rows: readonly StoreRow[]): LiveStore[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const live: LiveStore[] = [];
  for (const builtin of BUILTIN_STORES) {
    const row = byId.get(builtin.id);
    if (row?.removedStamp != null && builtin.id !== DEFAULT_STORE_ID) continue;
    // A row with no name stamp only records a removal: the name is still the built-in one.
    const name = row === undefined || row.nameStamp === "" ? builtin.name : row.name;
    live.push({ id: builtin.id, name, nameKey: storeNameKey(name) });
  }
  for (const row of rows) {
    if (isBuiltinStoreId(row.id) || row.removedStamp !== null) continue;
    live.push({ id: row.id, name: row.name, nameKey: storeNameKey(row.name) });
  }
  return live.sort(compareStores);
}

/** The store an item is in: its `storeId` when that names a live store, otherwise the default. */
export function storeIdOf(
  item: Pick<ItemRow, "storeId"> | undefined,
  live: readonly LiveStore[],
): string {
  const wanted = item?.storeId;
  return wanted !== undefined && live.some((store) => store.id === wanted)
    ? wanted
    : DEFAULT_STORE_ID;
}

export interface StoreSection {
  store: LiveStore;
  /** The lines in this store, in the order they were given. */
  lines: ListLine[];
  /** At least one line is still open (not checked off). */
  hasOpen: boolean;
}

export interface GroupedLines {
  /** One section per store that has a line, in display order. */
  sections: StoreSection[];
  /** False when every open line is in one store: a household that ignores stores sees one list. */
  showTitles: boolean;
}

/**
 * Splits the list's lines (open and checked, already in list order) into one section per store.
 * Lines are only partitioned, never re-sorted. Sections are ordered default store first, then by
 * name key, then ID; a section with no open line (only checked ones) sinks below those that have
 * one, keeping the same relative order among themselves.
 */
export function groupByStore(
  lines: readonly ListLine[],
  items: readonly ItemRow[],
  storeRows: readonly StoreRow[],
): GroupedLines {
  const live = liveStores(storeRows);
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const sections = new Map<string, StoreSection>();
  for (const store of live) sections.set(store.id, { store, lines: [], hasOpen: false });
  const openStores = new Set<string>();
  for (const line of lines) {
    const id = storeIdOf(itemsById.get(line.itemId), live);
    const section = sections.get(id) as StoreSection;
    section.lines.push(line);
    if (line.kind === "open") {
      section.hasOpen = true;
      openStores.add(id);
    }
  }
  const used = live
    .map((store) => sections.get(store.id) as StoreSection)
    .filter((s) => s.lines.length > 0);
  return {
    sections: [...used.filter((s) => s.hasOpen), ...used.filter((s) => !s.hasOpen)],
    showTitles: openStores.size > 1,
  };
}
