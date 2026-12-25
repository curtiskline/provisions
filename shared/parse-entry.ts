import { matchKey } from "./normalize.ts";
import { isUnit } from "./units.ts";
import { replaceControlCharacters } from "./value-rules.ts";

export interface ParsedEntry {
  /** Display name, in the user's capitalisation, trimmed. */
  name: string;
  /** Never-shown match key of `name`. */
  key: string;
  /** What was stripped from the front, as typed ("2 cups"); empty if nothing. */
  note: string;
}

// A quantity: mixed number, fraction, or integer/decimal, then a space, then a word.
const QUANTITY = /^(\d+ \d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?) (?=\p{L})/u;

interface Form {
  name: string;
  note: string;
}

/** Candidate (name, note) splits, longest first. */
function forms(text: string): Form[] {
  const result: Form[] = [{ name: text, note: "" }];
  const match = QUANTITY.exec(text);
  if (!match) return result;
  const number = match[1] as string;
  const rest = text.slice(match[0].length);
  result.push({ name: rest, note: number });

  const space = rest.indexOf(" ");
  if (space === -1 || !isUnit(rest.slice(0, space))) return result;
  const unit = rest.slice(0, space);
  let afterUnit = rest.slice(space + 1);
  const afterOf = /^of (?=\S)/i.exec(afterUnit);
  if (afterOf) afterUnit = afterUnit.slice(afterOf[0].length);
  result.push({ name: afterUnit, note: `${number} ${unit}` });
  return result;
}

/**
 * Splits typed or imported text into item name, match key and note.
 * `hasKey` looks up existing items by match key. The first form that matches
 * an existing item wins; otherwise the shortest form becomes the new item.
 * Returns null when there is nothing to add.
 */
export function parseEntry(text: string, hasKey: (key: string) => boolean): ParsedEntry | null {
  // A pasted control character would make the server set the whole operation aside.
  const clean = replaceControlCharacters(text).replace(/\s+/g, " ").trim();
  if (matchKey(clean) === "") return null;

  let last: ParsedEntry | null = null;
  for (const form of forms(clean)) {
    const key = matchKey(form.name);
    if (key === "") continue;
    const entry = { name: form.name, key, note: form.note };
    if (hasKey(key)) return entry;
    last = entry;
  }
  return last;
}
