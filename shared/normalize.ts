// Match keys: the never-shown identity of an item. Two phones must agree on
// keys, so any change to the rules below must bump NORMALIZE_VERSION (it is
// part of the sync protocol version) and stored keys must be re-keyed
// (shared/rekey.ts).
export const NORMALIZE_VERSION = 2;

export const MAX_NAME_LENGTH = 120;
export const MAX_NOTE_LENGTH = 500;

const TRAILING_PUNCTUATION = /[.,;:!?\u2026]+$/;

// Irregular plurals map onto the singular. There is deliberately no general
// "ves" rule: olives, chives and cloves stay regular.
// A Map, not an object: a typed word such as "constructor" must not find an inherited property.
const IRREGULAR = new Map<string, string>([
  ["leaves", "leaf"],
  ["loaves", "loaf"],
  ["halves", "half"],
  ["knives", "knife"],
]);

/**
 * Step one: drop a plural ending. Words that end in "ss" or "us" are not plurals (glass, hummus,
 * asparagus). Words ending in "is" ARE stripped, so kiwis meets kiwi; a real singular such as
 * "tennis" loses its "s" too, which is harmless because every spelling of it still agrees.
 */
function strip(word: string): string {
  if (/(ss|us)$/.test(word)) return word;
  if (word.length <= 3) return word;
  if (word.endsWith("ies")) {
    return word.length >= 5 ? `${word.slice(0, -3)}y` : word.slice(0, -1);
  }
  if (word.endsWith("oes")) {
    return word.length >= 5 ? word.slice(0, -2) : word.slice(0, -1);
  }
  if (/(ches|shes|xes|sses)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s")) return word.slice(0, -1);
  return word;
}

/**
 * Step two: fold a singular ending so a word meets its plural, whether or not step one removed an
 * "s" (kiwi and kiwis, quiche and quiches). "ie" and "i" both become "y" because the plural of a
 * word in "y" is written "ies": chili, chilis and chilies agree, as do pierogi and pierogy.
 */
function fold(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ie")) return `${word.slice(0, -2)}y`;
  if (word.endsWith("oe")) return word.slice(0, -1);
  if (word.endsWith("i")) return `${word.slice(0, -1)}y`;
  // The plural of quiche, brioche and mousse adds "s" to a stem that step one cuts back to "ch", "sh", "x" or "ss".
  if (/(ch|sh|x|ss)e$/.test(word)) return word.slice(0, -1);
  return word;
}

/**
 * Conservative singular form of one lowercase word. A word and its regular
 * plural must produce the same result; the result is never shown, so odd
 * looking forms ("cooky", "sho") are fine.
 */
function singular(word: string): string {
  const irregular = IRREGULAR.get(word);
  if (irregular !== undefined) return irregular;
  return fold(strip(word));
}

/** One pass of the rules over the text. */
function keyOnce(text: string): string {
  let key = text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  // Trailing punctuation may be followed by spaces once the last bit is removed.
  key = key.replace(TRAILING_PUNCTUATION, "").trim();
  if (key === "") return "";
  const lastSpace = key.lastIndexOf(" ");
  return `${key.slice(0, lastSpace + 1)}${singular(key.slice(lastSpace + 1))}`;
}

/**
 * The never-shown key for an item name. Empty string when nothing is left.
 *
 * The rules run until the text stops changing. One pass is not enough for odd text: "x?, " loses
 * its comma and leaves a "?" that only the next pass removes, and "dogs.s" becomes "dogs." and only
 * then a word that can be singularised. Running to the end makes a key its own key
 * (matchKey(matchKey(x)) === matchKey(x)), which re-keying stored extra keys relies on. The text
 * never grows after the first pass, so this ends.
 */
export function matchKey(text: string): string {
  let key = keyOnce(text);
  for (;;) {
    const next = keyOnce(key);
    if (next === key) return key;
    key = next;
  }
}

export type LengthCheck = { ok: true } | { ok: false; field: "name" | "note"; max: number };

/** Checks the name (non-empty, at most 120) and optional note (at most 500). */
export function validateLengths(name: string, note = ""): LengthCheck {
  if (name.trim().length === 0 || name.length > MAX_NAME_LENGTH) {
    return { ok: false, field: "name", max: MAX_NAME_LENGTH };
  }
  if (note.length > MAX_NOTE_LENGTH) {
    return { ok: false, field: "note", max: MAX_NOTE_LENGTH };
  }
  return { ok: true };
}
