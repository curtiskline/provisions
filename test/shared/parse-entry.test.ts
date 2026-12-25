import { describe, expect, it } from "vitest";
import { matchKey } from "../../shared/normalize.ts";
import { parseEntry } from "../../shared/parse-entry.ts";

const none = () => false;
const existing =
  (...names: string[]) =>
  (key: string) =>
    names.map(matchKey).includes(key);

describe("parseEntry", () => {
  it("gives the same key for Avocado, avocados and 'AVOCADOS '", () => {
    const keys = ["Avocado", "avocados", "AVOCADOS "].map((t) => parseEntry(t, none)?.key);
    expect(new Set(keys).size).toBe(1);
  });

  it("turns a pasted control character into a space, so the name and note stay storable", () => {
    expect(parseEntry("2\u0007 cups\u0000flour\u0085", none)).toEqual({
      name: "flour",
      key: "flour",
      note: "2 cups",
    });
  });

  it("2 avocados with no existing items gives name avocados and note 2", () => {
    expect(parseEntry("2 avocados", none)).toEqual({
      name: "avocados",
      key: "avocado",
      note: "2",
    });
  });

  it("2 cups flour gives name flour and note '2 cups'", () => {
    expect(parseEntry("2 cups flour", none)).toEqual({
      name: "flour",
      key: "flour",
      note: "2 cups",
    });
  });

  it("4 cups reduced-sodium chicken broth keeps the rest as the name", () => {
    expect(parseEntry("4 cups reduced-sodium chicken broth", none)).toEqual({
      name: "reduced-sodium chicken broth",
      key: "reduced-sodium chicken broth",
      note: "4 cups",
    });
  });

  it("7 Up with an existing 7 Up item is returned whole with no note", () => {
    expect(parseEntry("7 Up", existing("7 Up"))).toEqual({
      name: "7 Up",
      key: "7 up",
      note: "",
    });
  });

  it("7 Up with no existing items splits to Up with note 7 (known failure)", () => {
    expect(parseEntry("7 Up", none)).toEqual({ name: "Up", key: "up", note: "7" });
  });

  it("2 gallon bags with an existing 'gallon bags' item gives that item with note 2", () => {
    expect(parseEntry("2 gallon bags", existing("gallon bags"))).toEqual({
      name: "gallon bags",
      key: "gallon bag",
      note: "2",
    });
  });

  it("2 gallon bags with an existing 'bags' item gives bags with note '2 gallon'", () => {
    expect(parseEntry("2 gallon bags", existing("bags"))).toEqual({
      name: "bags",
      key: "bag",
      note: "2 gallon",
    });
  });

  it("2 gallon bags with nothing existing uses the shortest form", () => {
    expect(parseEntry("2 gallon bags", none)).toMatchObject({ name: "bags", note: "2 gallon" });
  });

  it("keeps the leading token of 2% milk", () => {
    expect(parseEntry("2% milk", none)).toEqual({ name: "2% milk", key: "2% milk", note: "" });
  });

  it("keeps the leading token of 9V batteries", () => {
    expect(parseEntry("9V batteries", none)).toEqual({
      name: "9V batteries",
      key: "9v battery",
      note: "",
    });
  });

  it("00 flour splits as number plus word: name flour, note 00 (known failure)", () => {
    expect(parseEntry("00 flour", none)).toEqual({ name: "flour", key: "flour", note: "00" });
  });

  it("00 flour with an existing '00 flour' item is returned whole", () => {
    expect(parseEntry("00 flour", existing("00 flour"))).toEqual({
      name: "00 flour",
      key: "00 flour",
      note: "",
    });
  });

  it("1/2 lb ground turkey gives note '1/2 lb'", () => {
    expect(parseEntry("1/2 lb ground turkey", none)).toEqual({
      name: "ground turkey",
      key: "ground turkey",
      note: "1/2 lb",
    });
  });

  it("handles decimals: 1.5 lb ground turkey", () => {
    expect(parseEntry("1.5 lb ground turkey", none)).toMatchObject({
      name: "ground turkey",
      note: "1.5 lb",
    });
  });

  it("handles mixed numbers: 1 1/2 cups flour", () => {
    expect(parseEntry("1 1/2 cups flour", none)).toMatchObject({
      name: "flour",
      note: "1 1/2 cups",
    });
  });

  it("returns nothing for empty input", () => {
    expect(parseEntry("", none)).toBeNull();
  });

  it("returns nothing for whitespace-only input", () => {
    expect(parseEntry("  \t ", none)).toBeNull();
  });

  it("returns nothing when the text is only punctuation", () => {
    expect(parseEntry("!!", none)).toBeNull();
  });

  it("trims leading and trailing whitespace", () => {
    expect(parseEntry("   Hummus  ", none)).toEqual({ name: "Hummus", key: "hummus", note: "" });
  });

  it("collapses multiple internal spaces", () => {
    expect(parseEntry("2   cups    flour", none)).toEqual({
      name: "flour",
      key: "flour",
      note: "2 cups",
    });
  });

  it("keeps the user's capitalisation of the name", () => {
    expect(parseEntry("2 Cups Whole Milk", none)).toMatchObject({ name: "Whole Milk" });
  });

  it("a dozen eggs is not a quantity", () => {
    expect(parseEntry("a dozen eggs", none)).toEqual({
      name: "a dozen eggs",
      key: "a dozen egg",
      note: "",
    });
  });

  it("a bare number is an item, not a quantity", () => {
    expect(parseEntry("7", none)).toEqual({ name: "7", key: "7", note: "" });
  });

  it("a number followed by another number is not a quantity", () => {
    expect(parseEntry("7 11", none)).toEqual({ name: "7 11", key: "7 11", note: "" });
  });

  it("a unit without a number is left whole", () => {
    expect(parseEntry("cup noodles", none)).toEqual({
      name: "cup noodles",
      key: "cup noodle",
      note: "",
    });
  });

  it("a number and a unit alone: the unit becomes the item", () => {
    expect(parseEntry("2 cups", none)).toEqual({ name: "cups", key: "cup", note: "2" });
  });

  it("strips a leading 'of' after a unit", () => {
    expect(parseEntry("2 cans of black beans", none)).toEqual({
      name: "black beans",
      key: "black bean",
      note: "2 cans",
    });
  });

  it("accepts a unit with a trailing period", () => {
    expect(parseEntry("2 tbsp. olive oil", none)).toMatchObject({
      name: "olive oil",
      note: "2 tbsp.",
    });
  });

  it("matches units case-insensitively and keeps the note as typed", () => {
    expect(parseEntry("2 Cups flour", none)).toMatchObject({ name: "flour", note: "2 Cups" });
  });

  it("prefers an existing item with the number stripped over the unit-stripped form", () => {
    expect(parseEntry("2 cups flour", existing("cups flour"))).toMatchObject({
      name: "cups flour",
      note: "2",
    });
  });

  it("prefers the whole text over every other form", () => {
    expect(parseEntry("2 cups flour", existing("2 cups flour", "flour"))).toEqual({
      name: "2 cups flour",
      key: "2 cups flour",
      note: "",
    });
  });

  it("passes match keys, not raw text, to the lookup", () => {
    const seen: string[] = [];
    parseEntry("2 Cups Flours!", (key) => {
      seen.push(key);
      return false;
    });
    expect(seen).toEqual(["2 cups flour", "cups flour", "flour"]);
  });

  it("drops trailing punctuation from the name but the key ignores it too", () => {
    expect(parseEntry("Prescriptions!!", existing("prescription"))).toMatchObject({
      key: matchKey("prescription"),
      note: "",
    });
  });
});
