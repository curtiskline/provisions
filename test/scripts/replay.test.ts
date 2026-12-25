import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { DEFAULT_WARM_UP_TRIPS, formatReplay, replay } from "../../scripts/import/replay.ts";
import { planImport } from "../../scripts/import/tasks-csv.ts";
import type { ItemRow } from "../../shared/model.ts";

const SAMPLE = readFileSync(new URL("../fixtures/sample-history.csv", import.meta.url), "utf8");
const HEADER =
  "taskId,taskName,sectionId,parentTaskId,completed,due,priority,description,parentTask,section,assignee,createdDate,labels,completedDate";

const item = (id: string, name: string): ItemRow => ({
  id,
  name,
  nameStamp: "000000000000000.000000000000.import",
  key: name.toLowerCase(),
  extraKeys: [],
  dontSuggest: false,
  dontSuggestStamp: "",
});
const buy = (itemId: string, date: string) => ({ itemId, date });

describe("the dry-run replay", () => {
  test("classifies each trip item as on the grid, reachable by search or new, using only earlier trips", () => {
    const items = [item("a", "milk"), item("b", "eggs"), item("c", "rice")];
    const result = replay(
      {
        items,
        purchases: [
          buy("a", "2026-01-01"),
          buy("a", "2026-01-08"),
          buy("b", "2026-01-08"),
          // Day 3: milk (on the grid), eggs (on the grid), rice (never bought before: new)
          buy("a", "2026-01-15"),
          buy("b", "2026-01-15"),
          buy("c", "2026-01-15"),
          // Rice a year and a day later: it fell out of the last 12 months, so it is not a tile,
          // but it exists, so search finds it.
          buy("c", "2027-01-16"),
        ],
      },
      { warmUpTrips: 0 },
    );
    expect(result).toMatchObject({ trips: 4, countedTrips: 4, tripItems: 7 });
    // Trip 1: milk new. Trip 2: milk grid, eggs new. Trip 3: milk grid, eggs grid, rice new. Trip 4: rice search.
    expect({ grid: result.onGrid, search: result.bySearch, fresh: result.isNew }).toEqual({
      grid: 3,
      search: 1,
      fresh: 3,
    });
    expect(result.shares.grid + result.shares.search + result.shares.new).toBeCloseTo(1);
  });

  test("only the first 30 grid tiles count as the grid", () => {
    const items = Array.from({ length: 31 }, (_, i) =>
      item(`i${i}`, `item ${String(i).padStart(2, "0")}`),
    );
    const purchases = items.map((it) => buy(it.id, "2026-01-01"));
    // Everything again next week: all 31 are known, but only the top 30 are tiles.
    for (const it of items) purchases.push(buy(it.id, "2026-01-08"));
    const result = replay({ items, purchases }, { warmUpTrips: 1 });
    expect(result).toMatchObject({
      countedTrips: 1,
      tripItems: 31,
      onGrid: 30,
      bySearch: 1,
      isNew: 0,
    });
  });

  test("the warm-up trips are replayed but not counted", () => {
    const items = [item("a", "milk")];
    const purchases = ["2026-01-01", "2026-01-08", "2026-01-15"].map((d) => buy("a", d));
    expect(replay({ items, purchases }, { warmUpTrips: 1 })).toMatchObject({
      trips: 3,
      warmUpTrips: 1,
      countedTrips: 2,
      tripItems: 2,
      onGrid: 2,
      isNew: 0,
    });
    expect(DEFAULT_WARM_UP_TRIPS).toBe(20);
  });

  test("an empty history gives zero shares, not NaN", () => {
    const result = replay({ items: [], purchases: [] });
    expect(result.shares).toEqual({ grid: 0, search: 0, new: 0 });
  });

  test("the sample fixture gives these three numbers", async () => {
    const planned = await planImport(SAMPLE, { timeZone: "America/Denver" });
    if (!planned.ok) throw new Error(planned.error);
    const result = replay(planned.value, { warmUpTrips: 10 });
    expect(result).toMatchObject({ trips: 50, countedTrips: 40, tripItems: 74 });
    expect({ grid: result.onGrid, search: result.bySearch, fresh: result.isNew }).toEqual({
      grid: 62,
      search: 2,
      fresh: 10,
    });
    expect(formatReplay(result).join("\n")).toMatch(/83\.8%[\s\S]*2\.7%[\s\S]*13\.5%/);
  });

  test("about 5,000 rows over seven years replay in a few seconds", async () => {
    // Synthetic: 1,500 items, a Zipf-like habit, about 4-5 items on each of ~1,100 weekly-ish trips.
    let seed = 12345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const lines = [HEADER];
    const start = Date.UTC(2020, 0, 4, 17);
    let n = 0;
    for (let trip = 0; n < 5000; trip++) {
      const day = new Date(start + trip * 2.3 * 86_400_000);
      for (let k = 0; k < 5 && n < 5000; k++) {
        const pick = Math.floor(1500 * random() ** 3);
        const when = new Date(day.getTime() + k * 60_000).toISOString().replace("Z", "000Z");
        lines.push(`T${n},thing ${pick},s,,true,,4,,,g,,${when},,${when}`);
        n += 1;
      }
    }
    const begin = performance.now();
    const planned = await planImport(lines.join("\n"), { timeZone: "UTC" });
    if (!planned.ok) throw new Error(planned.error);
    const planned_at = performance.now();
    const result = replay(planned.value);
    const done = performance.now();
    console.log(
      `5,000-row synthetic file: plan ${Math.round(planned_at - begin)} ms, replay ${Math.round(done - planned_at)} ms, ${result.trips} trips`,
    );
    expect(result.trips).toBeGreaterThan(900);
    expect(done - begin).toBeLessThan(3000);
  });
});
