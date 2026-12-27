// The simple import layout: three columns, `item`, `note` and `bought`, that a person can make in a
// spreadsheet. This file only reads and checks the cells; the one planner in tasks-csv.ts turns
// the rows into a plan. Pure: no Node imports.
//
//   item     required   the item text, such as "milk" or "2 avocados"
//   note     optional   quantity or detail for a line still to buy
//   bought   optional   the day it was bought, YYYY-MM-DD; blank means "still to buy"
//
// Columns are found by name, ignoring case and surrounding spaces, in any order; others are ignored.

import { isRealDate } from "../../shared/value-rules.ts";

export const SIMPLE_COLUMNS = ["item", "note", "bought"] as const;

export interface SimpleRecord {
  /** Position among the data rows, from 1. */
  row: number;
  item: string;
  note: string;
  /** Trimmed; empty when the row is a line still to buy. */
  bought: string;
}

/** Header name to column position, names trimmed and lowercased; the first of a repeated name wins. */
export function simpleIndex(header: string[]): Map<string, number> {
  const index = new Map<string, number>();
  header.forEach((name, position) => {
    const clean = name.trim().toLowerCase();
    if (!index.has(clean)) index.set(clean, position);
  });
  return index;
}

/**
 * The records of a simple file. A row whose item is blank is dropped like a blank line (it is not
 * counted at all); the row numbers still count it, so they match the spreadsheet's order.
 */
export function readSimple(table: string[][]): SimpleRecord[] {
  const index = simpleIndex(table[0] as string[]);
  const at = (row: string[], name: (typeof SIMPLE_COLUMNS)[number]): string => {
    const position = index.get(name);
    return position === undefined ? "" : (row[position] ?? "");
  };
  const records: SimpleRecord[] = [];
  table.slice(1).forEach((row, position) => {
    const item = at(row, "item");
    if (item.trim() === "") return;
    records.push({
      row: position + 1,
      item,
      note: at(row, "note"),
      bought: at(row, "bought").trim(),
    });
  });
  return records;
}

/** Midnight UTC of a `YYYY-MM-DD` that is a real calendar date, or null for anything else. */
export function parseBoughtDate(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !isRealDate(text)) return null;
  return Date.parse(`${text}T00:00:00Z`);
}
