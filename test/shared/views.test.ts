import { describe, expect, it } from "vitest";
import {
  type CheckedLine,
  type GridEntry,
  gridView,
  listView,
  type OpenLine,
  searchView,
  type ViewTime,
} from "../../shared/views.ts";
import {
  DAY,
  dateOf,
  HOUR,
  NOW,
  rawCheckedAdd,
  rawItem,
  UTC_TIME,
  utc,
  World,
} from "./views-helpers.ts";

const names = (entries: { item: { name: string } }[]) => entries.map((e) => e.item.name);

describe("list order and lines", () => {
  it("three lines added in order appear in that order; marking the last urgent moves it first", () => {
    const w = new World();
    w.add("Cheese", NOW - 3 * HOUR);
    w.add("Chicken", NOW - 2 * HOUR);
    const bread = w.add("Sandwich bread", NOW - HOUR);
    expect(listView(w.input(), UTC_TIME).map((l) => l.name)).toEqual([
      "Cheese",
      "Chicken",
      "Sandwich bread",
    ]);
    w.edit([bread], NOW, { urgent: true });
    expect(listView(w.input(), UTC_TIME).map((l) => l.name)).toEqual([
      "Sandwich bread",
      "Cheese",
      "Chicken",
    ]);
  });

  it("two open adds of one item with notes 'oat, 2' and 'whole' show as one line with both notes", () => {
    const w = new World();
    w.add("Milk", NOW - 3 * HOUR, { note: "oat, 2" });
    w.add("Milk", NOW - 2 * HOUR, { note: "whole" });
    const lines = listView(w.input(), UTC_TIME);
    expect(lines).toHaveLength(1);
    const line = lines[0] as OpenLine;
    expect(line.notes).toEqual(["oat, 2", "whole"]);
    expect(line.note).toBe("oat, 2; whole");
    expect(line.addIds).toHaveLength(2);
  });

  it("two open adds of one item carrying the same note show the note once", () => {
    const w = new World();
    w.add("Milk", NOW - 3 * HOUR, { note: "2" });
    w.add("Milk", NOW - 2 * HOUR, { note: "2" });
    const line = listView(w.input(), UTC_TIME)[0] as OpenLine;
    expect(line.note).toBe("2");
    expect(line.addIds).toHaveLength(2);
  });

  it("two open adds of one item, one urgent, show as one urgent line", () => {
    const w = new World();
    w.add("Milk", NOW - 4 * HOUR);
    w.add("Cheese", NOW - 3 * HOUR);
    w.add("Milk", NOW - 2 * HOUR, { urgent: true });
    const lines = listView(w.input(), UTC_TIME);
    expect(lines.map((l) => l.name)).toEqual(["Milk", "Cheese"]);
    expect(lines[0]?.urgent).toBe(true);
  });

  it("a line is positioned by its earliest add", () => {
    const w = new World();
    w.add("Milk", NOW - 5 * HOUR);
    w.add("Cheese", NOW - 4 * HOUR);
    w.add("Milk", NOW - 3 * HOUR);
    expect(listView(w.input(), UTC_TIME).map((l) => l.name)).toEqual(["Milk", "Cheese"]);
  });

  it("a checked line appears below open lines", () => {
    const w = new World();
    const milk = w.add("Milk", NOW - 5 * HOUR);
    w.add("Cheese", NOW - 4 * HOUR);
    w.check([milk], NOW - 3 * HOUR);
    const lines = listView(w.input(), UTC_TIME);
    expect(lines.map((l) => [l.name, l.kind])).toEqual([
      ["Cheese", "open"],
      ["Milk", "checked"],
    ]);
  });

  it("an item checked at 10:00 and re-added at 10:05 shows one checked line and one open line", () => {
    const w = new World();
    const first = w.add("Milk", utc(2026, 12, 24, 9, 0));
    w.check([first], utc(2026, 12, 24, 10, 0));
    w.add("Milk", utc(2026, 12, 24, 10, 5));
    const lines = listView(w.input(), UTC_TIME);
    expect(lines.map((l) => l.kind)).toEqual(["open", "checked"]);
  });

  it("several checked adds of one item form one checked line", () => {
    const w = new World();
    const a = w.add("Milk", NOW - 5 * HOUR, { note: "2" });
    const b = w.add("Milk", NOW - 4 * HOUR, { note: "whole" });
    w.check([a, b], NOW - 3 * HOUR);
    const lines = listView(w.input(), UTC_TIME);
    expect(lines).toHaveLength(1);
    expect((lines[0] as CheckedLine).note).toBe("2; whole");
  });
});

describe("overnight clear (04:00 device-local)", () => {
  const check = (checkMs: number, time: ViewTime) => {
    const w = new World();
    const id = w.add("Milk", checkMs - HOUR);
    w.check([id], checkMs);
    return listView(w.input(), time).length;
  };

  it("a line checked at 03:50 is hidden at 04:00 the same morning", () => {
    const at = (h: number, m: number) => ({ nowMs: utc(2026, 12, 24, h, m), utcOffsetMinutes: 0 });
    expect(check(utc(2026, 12, 24, 3, 50), at(3, 59))).toBe(1);
    expect(check(utc(2026, 12, 24, 3, 50), at(4, 0))).toBe(0);
  });

  it("one checked at 04:10 stays until 04:00 the next day", () => {
    const checked = utc(2026, 12, 24, 4, 10);
    expect(check(checked, { nowMs: utc(2026, 12, 25, 3, 59), utcOffsetMinutes: 0 })).toBe(1);
    expect(check(checked, { nowMs: utc(2026, 12, 25, 4, 0), utcOffsetMinutes: 0 })).toBe(0);
  });

  it("a check exactly at 04:00 is kept (the cutoff is exclusive)", () => {
    expect(
      check(utc(2026, 12, 24, 4, 0), { nowMs: utc(2026, 12, 24, 9, 0), utcOffsetMinutes: 0 }),
    ).toBe(1);
  });

  it("a line checked at 23:30 is still visible at 01:00", () => {
    expect(
      check(utc(2026, 12, 23, 23, 30), { nowMs: utc(2026, 12, 24, 1, 0), utcOffsetMinutes: 0 }),
    ).toBe(1);
  });

  it("a check stamped in the future is visible", () => {
    expect(check(NOW + 3 * DAY, UTC_TIME)).toBe(1);
  });

  it("the offset moves the cutoff: 04:00 at UTC-5 is 09:00 UTC", () => {
    const time = (h: number, m: number): ViewTime => ({
      nowMs: utc(2026, 12, 24, h, m),
      utcOffsetMinutes: -300,
    });
    const checked = utc(2026, 12, 24, 8, 0); // 03:00 local
    expect(check(checked, time(8, 59))).toBe(1);
    expect(check(checked, time(9, 0))).toBe(0);
  });

  it("changing the device time zone between check and view does not hide a line checked within the current local day", () => {
    // Checked at 09:00 local (UTC-5) = 14:00 UTC. Viewed at 20:00 UTC from UTC-8 (12:00 local).
    const checked = utc(2026, 12, 24, 14, 0);
    expect(check(checked, { nowMs: utc(2026, 12, 24, 20, 0), utcOffsetMinutes: -480 })).toBe(1);
    // At UTC+10 the same check is 00:00 on the 25th, before that day's 04:00, so it is hidden.
    expect(check(checked, { nowMs: utc(2026, 12, 24, 20, 0), utcOffsetMinutes: 600 })).toBe(0);
  });

  it("an offset function is evaluated at the cutoff too (clock change between cutoff and now)", () => {
    // Offset is -300 before 2026-12-24 06:00Z and -240 afterwards. Now = 10:00Z (06:00 local at -240).
    const offsetAt = (ms: number) => (ms < utc(2026, 12, 24, 6, 0) ? -300 : -240);
    const time: ViewTime = { nowMs: utc(2026, 12, 24, 10, 0), utcOffsetMinutes: offsetAt };
    // Cutoff is 04:00 local at -240 = 08:00Z: a check before it is hidden.
    expect(check(utc(2026, 12, 24, 7, 59), time)).toBe(0);
    expect(check(utc(2026, 12, 24, 8, 0), time)).toBe(1);
  });
});

describe("a line carries what the screens need to act on it", () => {
  it("a checked line names the adds and exactly the standing check IDs for un-checking", () => {
    const w = new World();
    const a = w.add("Milk", NOW - 6 * HOUR);
    const b = w.add("Milk", NOW - 5 * HOUR);
    const first = w.check([a], NOW - 4 * HOUR);
    const second = w.check([a, b], NOW - 3 * HOUR);
    const cancelled = w.check([b], NOW - 2 * HOUR);
    w.uncheck([{ addId: b, checks: [cancelled] }], NOW - HOUR);
    const line = listView(w.input(), UTC_TIME)[0] as CheckedLine;
    expect(line.addIds).toEqual([a, b]);
    expect(line.checks).toEqual([
      { addId: a, checks: [first, second] },
      { addId: b, checks: [second] },
    ]);
    // Replaying the un-check from exactly this line leaves an open line.
    w.uncheck(line.checks, NOW);
    const after = listView(w.input(), UTC_TIME);
    expect(after.map((l) => l.kind)).toEqual(["open"]);
    expect((after[0] as OpenLine).addIds).toEqual([a, b]);
  });

  it("an add that was checked then un-checked is an open line again", () => {
    const w = new World();
    const a = w.add("Milk", NOW - 4 * HOUR);
    const c = w.check([a], NOW - 3 * HOUR);
    w.uncheck([{ addId: a, checks: [c] }], NOW - 2 * HOUR);
    const lines = listView(w.input(), UTC_TIME);
    expect(lines.map((l) => l.kind)).toEqual(["open"]);
  });

  it("removed adds never show and never count", () => {
    const w = new World();
    const a = w.add("Milk", NOW - 4 * HOUR);
    w.add("Cheese", NOW - 3 * HOUR);
    w.remove([a], NOW - 2 * HOUR);
    expect(listView(w.input(), UTC_TIME).map((l) => l.name)).toEqual(["Cheese"]);
    expect(gridView(w.input(), UTC_TIME)).toEqual([]);
  });

  it("a line reports the item ID and the shown name", () => {
    const w = new World();
    w.add("Hummus", NOW - HOUR);
    const line = listView(w.input(), UTC_TIME)[0];
    expect(line?.itemId).toBe(w.itemId("Hummus"));
    expect(line?.name).toBe("Hummus");
  });
});

describe("grid ranking", () => {
  const days = (n: number, ending = "2026-12-20") => {
    const end = Date.parse(`${ending}T00:00:00Z`);
    return Array.from({ length: n }, (_, i) => dateOf(end - i * DAY));
  };

  it("an item bought on 20 days ranks above one bought on 5", () => {
    const w = new World();
    w.bought("Cheese", days(5));
    w.bought("Chicken", days(20));
    expect(names(gridView(w.input(), UTC_TIME))).toEqual(["Chicken", "Cheese"]);
  });

  it("equal counts rank by most recent purchase", () => {
    const w = new World();
    w.bought("Cheese", ["2026-10-01", "2026-10-02"]);
    w.bought("Chicken", ["2026-11-01", "2026-11-02"]);
    expect(names(gridView(w.input(), UTC_TIME))).toEqual(["Chicken", "Cheese"]);
  });

  it("then all-time count, then name", () => {
    const w = new World();
    // Same 12-month count and same latest day; Hummus has an older purchase too.
    w.bought("Cheese", ["2026-11-01"]);
    w.bought("Hummus", ["2026-11-01", "2024-01-01"]);
    w.bought("Avocado", ["2026-11-01"]);
    const grid = gridView(w.input(), UTC_TIME);
    expect(names(grid)).toEqual(["Hummus", "Avocado", "Cheese"]);
  });

  it("two checked adds of one item on the same day count as one purchase day; an imported purchase that day adds nothing", () => {
    const w = new World();
    const a = w.add("Cheese", utc(2026, 12, 1, 8, 0));
    const b = w.add("Cheese", utc(2026, 12, 1, 8, 5));
    w.check([a], utc(2026, 12, 1, 9, 0));
    w.check([b], utc(2026, 12, 1, 9, 30));
    w.imported.push({ itemId: w.itemId("Cheese"), date: "2026-12-01" });
    const entry = gridView(w.input(), UTC_TIME)[0] as GridEntry;
    expect(entry.rank.windowDays).toBe(1);
    expect(entry.rank.allTimeDays).toBe(1);
  });

  it("imported purchases on other days count, and make an item eligible by themselves", () => {
    const w = new World();
    w.add("Cheese", NOW);
    w.imported.push({ itemId: w.itemId("Cheese"), date: "2026-06-01" });
    const grid = gridView(w.input(), UTC_TIME);
    expect(names(grid)).toEqual(["Cheese"]);
    expect(grid[0]?.rank.lastDate).toBe("2026-06-01");
  });

  it("an add that was checked then un-checked does not count as a purchase", () => {
    const w = new World();
    const a = w.add("Cheese", NOW - 4 * HOUR);
    const c = w.check([a], NOW - 3 * HOUR);
    w.uncheck([{ addId: a, checks: [c] }], NOW - 2 * HOUR);
    expect(gridView(w.input(), UTC_TIME)).toEqual([]);
  });

  it("an item last bought 13 months ago is absent from the grid but present in search", () => {
    const w = new World();
    w.bought("Cheese", ["2025-11-20"]);
    expect(gridView(w.input(), UTC_TIME)).toEqual([]);
    expect(names(searchView(w.input(), UTC_TIME, "chee").results)).toEqual(["Cheese"]);
  });

  it("the 12-month boundary is the same calendar date a year ago, inclusive", () => {
    const w = new World();
    w.bought("Cheese", ["2025-12-24"]);
    w.bought("Chicken", ["2025-12-23"]);
    expect(names(gridView(w.input(), UTC_TIME))).toEqual(["Cheese"]);
  });

  it("the boundary uses the device-local date, not UTC", () => {
    const w = new World();
    w.bought("Cheese", ["2025-12-24"]);
    // 2026-12-24 23:00 UTC is already 2026-12-25 at UTC+2, so 2025-12-24 is out.
    const time: ViewTime = { nowMs: utc(2026, 12, 24, 23, 0), utcOffsetMinutes: 120 };
    expect(gridView(w.input(), time)).toEqual([]);
    expect(names(gridView(w.input(), { ...time, utcOffsetMinutes: 0 }))).toEqual(["Cheese"]);
  });

  it("the boundary clamps 29 February", () => {
    const w = new World();
    w.bought("Cheese", ["2023-02-28"]);
    w.bought("Chicken", ["2023-02-27"]);
    const time: ViewTime = { nowMs: utc(2024, 2, 29, 12, 0), utcOffsetMinutes: 0 };
    expect(names(gridView(w.input(), time))).toEqual(["Cheese"]);
  });

  it("an item marked don't suggest is absent from the grid but present in search", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-01"]);
    w.bought("Chicken", ["2026-12-01"]);
    w.dontSuggest(w.itemId("Cheese"), NOW);
    expect(names(gridView(w.input(), UTC_TIME))).toEqual(["Chicken"]);
    expect(names(searchView(w.input(), UTC_TIME, "cheese").results)).toEqual(["Cheese"]);
  });

  it("with 12 eligible items the grid returns 12; with 70 it returns 60", () => {
    const w = new World();
    for (let i = 0; i < 12; i++) w.bought(`Thing ${i}`, ["2026-12-01"]);
    expect(gridView(w.input(), UTC_TIME)).toHaveLength(12);
    for (let i = 12; i < 70; i++) w.bought(`Thing ${i}`, ["2026-12-01"]);
    expect(gridView(w.input(), UTC_TIME)).toHaveLength(60);
  });

  it("an item with an open add is flagged selected; one with only a checked add is not", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-01"]);
    w.bought("Chicken", ["2026-12-01"]);
    w.add("Cheese", NOW - HOUR);
    const grid = gridView(w.input(), UTC_TIME);
    expect(grid.map((e) => [e.item.name, e.selected])).toEqual([
      ["Cheese", true],
      ["Chicken", false],
    ]);
  });

  it("a checked line that is hidden overnight still counts as a purchase", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-20"]);
    expect(listView(w.input(), UTC_TIME)).toEqual([]);
    expect(names(gridView(w.input(), UTC_TIME))).toEqual(["Cheese"]);
  });
});

describe("pointers", () => {
  it("an open add on a combined-away item shows under the survivor as one line with the survivor's adds", () => {
    const w = new World();
    w.add("Hummus", NOW - 5 * HOUR, { note: "big" });
    w.add("Houmous", NOW - 4 * HOUR, { note: "small" });
    w.combine(w.itemId("Houmous"), w.itemId("Hummus"), NOW - 3 * HOUR);
    const lines = listView(w.input(), UTC_TIME);
    expect(lines).toHaveLength(1);
    const line = lines[0] as OpenLine;
    expect(line.name).toBe("Hummus");
    expect(line.itemId).toBe(w.itemId("Hummus"));
    expect(line.addIds).toHaveLength(2);
    expect(line.note).toBe("big; small");
  });

  it("purchases of the source count for the survivor, once per day, and the grid selected flag follows", () => {
    const w = new World();
    w.bought("Hummus", ["2026-12-01", "2026-12-02"]);
    w.bought("Houmous", ["2026-12-02", "2026-12-03"]);
    w.imported.push({ itemId: w.itemId("Houmous"), date: "2026-12-03" });
    w.imported.push({ itemId: w.itemId("Houmous"), date: "2026-12-04" });
    w.combine(w.itemId("Houmous"), w.itemId("Hummus"), NOW - 3 * HOUR);
    w.add("Houmous", NOW - HOUR);
    const grid = gridView(w.input(), UTC_TIME);
    expect(grid).toHaveLength(1);
    expect(grid[0]?.item.name).toBe("Hummus");
    expect(grid[0]?.rank.windowDays).toBe(4);
    expect(grid[0]?.selected).toBe(true);
  });

  it("a duplicate-proposal pointer likewise resolves to the item that owns the key", () => {
    const w = new World();
    w.add("Avocado", NOW - 5 * HOUR);
    const dup = w.addOnOtherPhone("avocados", "item-dup", NOW - 4 * HOUR);
    const lines = listView(w.input(), UTC_TIME);
    expect(lines).toHaveLength(1);
    expect((lines[0] as OpenLine).addIds).toContain(dup);
    expect(lines[0]?.itemId).toBe(w.itemId("Avocado"));
    w.imported.push({ itemId: "item-dup", date: "2026-12-02" });
    expect(gridView(w.input(), UTC_TIME)[0]?.rank.windowDays).toBe(1);
  });

  it("an add whose item is unknown is skipped, as is an imported purchase", () => {
    const w = new World();
    w.add("Cheese", NOW - HOUR);
    const input = w.input();
    input.adds.push({
      ...(input.adds[0] as never as object),
      id: "stray",
      itemId: "item-ghost",
    } as never);
    input.importedPurchases.push({ itemId: "item-ghost", date: "2026-12-01" });
    expect(listView(input, UTC_TIME).map((l) => l.name)).toEqual(["Cheese"]);
    expect(gridView(input, UTC_TIME)).toEqual([]);
  });
});

describe("frozen grid order", () => {
  it("is preserved when purchase counts change underneath it, with fresh selected flags and nothing new", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-01", "2026-12-02", "2026-12-03"]);
    w.bought("Chicken", ["2026-12-01"]);
    const frozen = gridView(w.input(), UTC_TIME).map((e) => e.item.id);
    expect(frozen).toEqual([w.itemId("Cheese"), w.itemId("Chicken")]);
    w.bought("Chicken", ["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"]);
    w.bought("Hummus", ["2026-12-09"]);
    w.add("Chicken", NOW - HOUR);
    expect(names(gridView(w.input(), UTC_TIME))[0]).toBe("Chicken");
    const held = gridView(w.input(), UTC_TIME, frozen);
    expect(held.map((e) => [e.item.name, e.selected])).toEqual([
      ["Cheese", false],
      ["Chicken", true],
    ]);
  });

  it("resolves a combined-away item to its survivor in the same position, without duplicates", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-01"]);
    w.bought("Hummus", ["2026-12-01"]);
    w.bought("Houmous", ["2026-12-01"]);
    w.bought("Chicken", ["2026-12-01"]);
    const frozen = [
      w.itemId("Houmous"),
      w.itemId("Cheese"),
      w.itemId("Hummus"),
      w.itemId("Chicken"),
      "item-gone",
    ];
    w.combine(w.itemId("Houmous"), w.itemId("Hummus"), NOW - HOUR);
    const held = gridView(w.input(), UTC_TIME, frozen);
    expect(names(held)).toEqual(["Hummus", "Cheese", "Chicken"]);
  });

  it("keeps an item that has since been marked don't suggest (tiles do not move)", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-01"]);
    const frozen = gridView(w.input(), UTC_TIME).map((e) => e.item.id);
    w.dontSuggest(w.itemId("Cheese"), NOW);
    expect(gridView(w.input(), UTC_TIME)).toEqual([]);
    expect(names(gridView(w.input(), UTC_TIME, frozen))).toEqual(["Cheese"]);
  });
});

describe("search", () => {
  it("'ch' returns Cheese and Chicken before Sandwich bread", () => {
    const w = new World();
    w.bought("Sandwich bread", ["2026-12-01", "2026-12-02", "2026-12-03"]);
    w.bought("Cheese", ["2026-12-01"]);
    w.bought("Chicken", ["2026-12-02"]);
    const { results } = searchView(w.input(), UTC_TIME, "ch");
    expect(names(results)).toEqual(["Chicken", "Cheese", "Sandwich bread"]);
  });

  it("a word-prefix match inside a name counts as a prefix match", () => {
    const w = new World();
    w.bought("Whole wheat bread", ["2026-12-01"]);
    w.bought("Breadcrumbs", ["2026-12-01", "2026-12-02"]);
    w.bought("Flatbread", ["2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(names(searchView(w.input(), UTC_TIME, "bread").results)).toEqual([
      "Breadcrumbs",
      "Whole wheat bread",
      "Flatbread",
    ]);
  });

  it("is case-insensitive, trims the query, and returns nothing for an empty query", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-01"]);
    expect(names(searchView(w.input(), UTC_TIME, "  CHEE ").results)).toEqual(["Cheese"]);
    expect(searchView(w.input(), UTC_TIME, "   ")).toEqual({ results: [], offerAddNew: false });
    expect(searchView(w.input(), UTC_TIME, "")).toEqual({ results: [], offerAddNew: false });
  });

  it("includes never-bought items and flags selected ones", () => {
    const w = new World();
    w.add("Cheese", NOW - HOUR);
    w.bought("Chicken", ["2026-12-01"]);
    const { results } = searchView(w.input(), UTC_TIME, "ch");
    expect(results.map((r) => [r.item.name, r.selected])).toEqual([
      ["Chicken", false],
      ["Cheese", true],
    ]);
  });

  it("finds an item by a name combined into it", () => {
    const w = new World();
    w.bought("Hummus", ["2026-12-01"]);
    w.bought("Houmous", ["2026-12-01"]);
    w.combine(w.itemId("Houmous"), w.itemId("Hummus"), NOW - HOUR);
    const { results, offerAddNew } = searchView(w.input(), UTC_TIME, "houm");
    expect(names(results)).toEqual(["Hummus"]);
    expect(offerAddNew).toBe(true);
    expect(searchView(w.input(), UTC_TIME, "houmous").offerAddNew).toBe(false);
  });

  it("text whose key matches an existing item does not offer 'add new'; text matching only as a prefix does", () => {
    const w = new World();
    w.bought("Cheese", ["2026-12-01"]);
    expect(searchView(w.input(), UTC_TIME, "cheese").offerAddNew).toBe(false);
    expect(searchView(w.input(), UTC_TIME, "Cheeses ").offerAddNew).toBe(false);
    expect(searchView(w.input(), UTC_TIME, "chee").offerAddNew).toBe(true);
    expect(searchView(w.input(), UTC_TIME, "cheese pizza").offerAddNew).toBe(true);
  });

  it("a quantity and unit in front of an existing item's name does not offer 'add new'", () => {
    const w = new World();
    w.bought("Flour", ["2026-12-01"]);
    expect(searchView(w.input(), UTC_TIME, "2 cups flour").offerAddNew).toBe(false);
    expect(searchView(w.input(), UTC_TIME, "2 flour").offerAddNew).toBe(false);
    expect(searchView(w.input(), UTC_TIME, "2 cups rice").offerAddNew).toBe(true);
  });

  it("a renamed item frees its old name, so the old name offers 'add new'", () => {
    const w = new World();
    w.bought("Milk", ["2026-12-01"]);
    w.rename(w.itemId("Milk"), NOW - HOUR, "Oat milk");
    expect(searchView(w.input(), UTC_TIME, "milk").offerAddNew).toBe(true);
    expect(names(searchView(w.input(), UTC_TIME, "milk").results)).toEqual(["Oat milk"]);
  });

  it("searches through pointers to a survivor and does not list a pointer as an item", () => {
    const w = new World();
    w.add("Avocado", NOW - 5 * HOUR);
    w.addOnOtherPhone("avocados", "item-dup", NOW - 4 * HOUR);
    expect(names(searchView(w.input(), UTC_TIME, "avo").results)).toEqual(["Avocado"]);
  });
});

describe("performance", () => {
  it("grid and search stay fast with 2,000 items and 12,000 purchases", () => {
    const items = Array.from({ length: 2000 }, (_, i) => rawItem(`i${i}`, `Thing ${i} cheese`));
    const adds = [];
    const imported = [];
    for (let n = 0; n < 12000; n++) {
      const itemId = `i${(n * 7919) % 2000}`;
      const ms = NOW - ((n * 31) % 700) * DAY;
      if (n % 2 === 0) adds.push(rawCheckedAdd(`a${n}`, itemId, ms));
      else imported.push({ itemId, date: dateOf(ms) });
    }
    const input = { adds, items, pointers: [], importedPurchases: imported };
    gridView(input, UTC_TIME);
    searchView(input, UTC_TIME, "thing 1");

    // The best of three runs, so a busy machine cannot fail a budget that the code meets.
    let grid: ReturnType<typeof gridView> = [];
    let search: ReturnType<typeof searchView> = searchView(input, UTC_TIME, "");
    const best = {
      grid: Number.POSITIVE_INFINITY,
      search: Number.POSITIVE_INFINITY,
      list: Number.POSITIVE_INFINITY,
    };
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now();
      grid = gridView(input, UTC_TIME);
      const t1 = performance.now();
      search = searchView(input, UTC_TIME, "thing 1");
      const t2 = performance.now();
      listView(input, UTC_TIME);
      const t3 = performance.now();
      best.grid = Math.min(best.grid, t1 - t0);
      best.search = Math.min(best.search, t2 - t1);
      best.list = Math.min(best.list, t3 - t2);
    }
    console.log(
      `grid ${best.grid.toFixed(1)} ms, search ${best.search.toFixed(1)} ms, list ${best.list.toFixed(1)} ms (best of 3)`,
    );
    expect(grid).toHaveLength(60);
    expect(search.results).toHaveLength(50);
    expect(best.grid).toBeLessThan(50);
    expect(best.search).toBeLessThan(50);
    expect(best.list).toBeLessThan(50);
  });
});
