// What a stored value may look like, in one place. Sync (the reducer) and the export and restore
// checks (export-format.ts) both use these, so anything sync accepts a backup can hold. It imports
// only the clock and the length limits, so both of those can import it.

import { parseStamp } from "./clock.ts";
import { MAX_NOTE_LENGTH } from "./normalize.ts";

/** The alphabet and length of every ID the app generates. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const isValidId = (value: unknown): value is string =>
  typeof value === "string" && ID_PATTERN.test(value);

/** A stamp that parses and whose device part is a valid ID. */
export function isValidStamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = parseStamp(value);
  return parsed !== null && ID_PATTERN.test(parsed.deviceId);
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date written YYYY-MM-DD. */
export function isRealDate(text: string): boolean {
  const match = DATE.exec(text);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** C0 controls, DEL and C1 controls. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** The same, except newline and tab (which a note may hold). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const NOTE_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** A note: at most MAX_NOTE_LENGTH characters and no control characters except newline and tab. */
export const isNoteText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_NOTE_LENGTH && !NOTE_CONTROL.test(value);

/** A note with the characters `isNoteText` refuses (control characters but newline and tab) turned into spaces. */
export const cleanNoteText = (note: string): string =>
  note.replace(new RegExp(NOTE_CONTROL.source, "g"), " ");

/** Control characters (a pasted one, say) turned into spaces, for text typed by a person. */
export const replaceControlCharacters = (text: string): string =>
  text.replace(new RegExp(CONTROL.source, "g"), " ");
