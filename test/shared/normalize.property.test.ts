// matchKey must be idempotent: a key fed back through matchKey is itself. The rekey command and the
// export reader rely on it, because extra keys are re-keyed from the old key, not from a name.
// Seeded and generated here (the repository has no property-testing library), like the other
// property tests.

import { describe, expect, it } from "vitest";
import { matchKey } from "../../shared/normalize.ts";
import { rng } from "./sim-helpers.ts";

// Letters that end English plurals appear often, so the suffix rules are exercised a lot.
const PIECES = [
  "a",
  "e",
  "i",
  "o",
  "u",
  "y",
  "s",
  "s",
  "ss",
  "c",
  "h",
  "ch",
  "sh",
  "x",
  "ie",
  "ies",
  "oe",
  "oes",
  "es",
  "is",
  "us",
  "k",
  "w",
  "t",
  "n",
  " ",
  " ",
  ".",
  ",",
  "!",
  "?",
  ";",
  ":",
  "\u2026",
  "'",
  "\u2019",
  '"',
  "\u201C",
  "%",
  "2",
  "\t",
  "\u00A0",
  "-",
  "A",
  "S",
  "\u0130",
];

function randomText(r: ReturnType<typeof rng>): string {
  const length = 1 + r.int(12);
  let text = "";
  for (let i = 0; i < length; i++) text += r.pick(PIECES);
  return text;
}

describe("matchKey is idempotent", () => {
  it("matchKey(matchKey(x)) === matchKey(x) for generated strings", () => {
    const r = rng(20261225);
    for (let i = 0; i < 40_000; i++) {
      const text = randomText(r);
      const key = matchKey(text);
      expect(matchKey(key), JSON.stringify(text)).toBe(key);
    }
  });

  it("holds for every string of up to four letters from the suffix alphabet", () => {
    const alphabet = ["s", "e", "i", "c", "h", "x", "o", "u", "y", "a", "."];
    const walk = (prefix: string, depth: number) => {
      const key = matchKey(prefix);
      expect(matchKey(key), JSON.stringify(prefix)).toBe(key);
      if (depth === 0) return;
      for (const letter of alphabet) walk(prefix + letter, depth - 1);
    };
    walk("", 5);
  });
});
