// A frozen copy of the match-key rules as they were at NORMALIZE_VERSION 1. Tests use it to show
// that version 2 changed only the families it meant to, and that a stored version 1 key re-keys to
// the same answer as its name. Do not edit it and do not import it from product code.

const TRAILING_PUNCTUATION = /[.,;:!?\u2026]+$/;

const IRREGULAR = new Map<string, string>([
  ["leaves", "leaf"],
  ["loaves", "loaf"],
  ["halves", "half"],
  ["knives", "knife"],
]);

function singularV1(word: string): string {
  const irregular = IRREGULAR.get(word);
  if (irregular !== undefined) return irregular;
  if (/(ss|us|is)$/.test(word)) return word;
  if (word.length <= 3) return word;
  if (word.endsWith("ies")) {
    return word.length >= 5 ? `${word.slice(0, -3)}y` : word.slice(0, -1);
  }
  if (word.endsWith("oes")) {
    return word.length >= 5 ? word.slice(0, -2) : word.slice(0, -1);
  }
  if (/(ches|shes|xes|sses)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s")) return word.slice(0, -1);
  if (word.endsWith("ie")) return `${word.slice(0, -2)}y`;
  if (word.endsWith("oe")) return word.slice(0, -1);
  return word;
}

/** The version 1 key for an item name. */
export function matchKeyV1(text: string): string {
  let key = text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  key = key.replace(TRAILING_PUNCTUATION, "").trim();
  if (key === "") return "";
  const lastSpace = key.lastIndexOf(" ");
  return `${key.slice(0, lastSpace + 1)}${singularV1(key.slice(lastSpace + 1))}`;
}
