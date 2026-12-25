// The dry-run replay: would the app have found what the household bought? Pure.
//
// The file's purchases are grouped into "trips" by local date and replayed in date order. Before
// each trip the grid is computed with the app's own `gridView` over only what was known BEFORE that
// trip (items already bought on an earlier date, and those purchases), exactly as the Add screen
// would have ranked them that morning. Each item bought on the trip is then classified:
//
//   grid   it is among the first `tiles` (default 30) grid tiles
//   search it is not, but the item already existed, so typing a few letters finds it
//   new    the item had never been bought before this trip
//
// The first `warmUpTrips` trips (default 20) are replayed but not counted. With no history the grid
// is empty and every item is "new", which says nothing about how the app will feel once the history
// is loaded; the warm-up leaves out that start-up period (about the first few months of a weekly
// shopper). It is an option.
//
// Cost: the known items and purchases are appended to two arrays that are reused for every trip, so
// nothing is rebuilt from scratch. `gridView` itself reads those arrays once per trip, so the total
// is trips x known rows, a few million simple steps for years of weekly shopping.

import type { ItemRow } from "../../shared/model.ts";
import { GRID_SIZE, gridView, type ImportedPurchase } from "../../shared/views.ts";

export const DEFAULT_WARM_UP_TRIPS = 20;
export const DEFAULT_TILES = 30;

export interface ReplayInput {
  items: ItemRow[];
  purchases: { itemId: string; date: string }[];
}

export interface ReplayOptions {
  warmUpTrips?: number;
  tiles?: number;
}

export interface ReplayResult {
  trips: number;
  warmUpTrips: number;
  /** Tiles that count as "on the grid". */
  tiles: number;
  /** Trips after the warm-up. */
  countedTrips: number;
  /** Items bought on the counted trips, one per item per trip. */
  tripItems: number;
  onGrid: number;
  bySearch: number;
  isNew: number;
  /** Shares of `tripItems`, 0 to 1. All zero when nothing was counted. */
  shares: { grid: number; search: number; new: number };
}

export function replay(input: ReplayInput, options: ReplayOptions = {}): ReplayResult {
  const warmUpTrips = Math.max(0, options.warmUpTrips ?? DEFAULT_WARM_UP_TRIPS);
  const tiles = Math.min(GRID_SIZE, Math.max(1, options.tiles ?? DEFAULT_TILES));

  const itemById = new Map(input.items.map((item) => [item.id, item]));
  const byDate = new Map<string, Set<string>>();
  for (const purchase of input.purchases) {
    if (!itemById.has(purchase.itemId)) continue;
    let ids = byDate.get(purchase.date);
    if (ids === undefined) {
      ids = new Set();
      byDate.set(purchase.date, ids);
    }
    ids.add(purchase.itemId);
  }
  const dates = [...byDate.keys()].sort();

  const known: ItemRow[] = [];
  const knownIds = new Set<string>();
  const imported: ImportedPurchase[] = [];
  let tripItems = 0;
  let onGrid = 0;
  let bySearch = 0;
  let isNew = 0;
  let countedTrips = 0;

  dates.forEach((date, trip) => {
    const ids = byDate.get(date) as Set<string>;
    if (trip >= warmUpTrips) {
      countedTrips += 1;
      const time = { nowMs: Date.parse(`${date}T12:00:00Z`), utcOffsetMinutes: 0 };
      const grid = gridView(
        { adds: [], items: known, pointers: [], importedPurchases: imported },
        time,
      );
      const shown = new Set(grid.slice(0, tiles).map((entry) => entry.item.id));
      for (const id of ids) {
        tripItems += 1;
        if (shown.has(id)) onGrid += 1;
        else if (knownIds.has(id)) bySearch += 1;
        else isNew += 1;
      }
    }
    for (const id of ids) {
      if (!knownIds.has(id)) {
        knownIds.add(id);
        known.push(itemById.get(id) as ItemRow);
      }
      imported.push({ itemId: id, date });
    }
  });

  const share = (count: number) => (tripItems === 0 ? 0 : count / tripItems);
  return {
    trips: dates.length,
    warmUpTrips,
    tiles,
    countedTrips,
    tripItems,
    onGrid,
    bySearch,
    isNew,
    shares: { grid: share(onGrid), search: share(bySearch), new: share(isNew) },
  };
}

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

export function formatReplay(result: ReplayResult): string[] {
  return [
    `Replay: ${result.trips} trips, the first ${result.warmUpTrips} not counted; ` +
      `${result.tripItems} items bought on ${result.countedTrips} counted trips`,
    `  on the first ${result.tiles} tiles:   ${percent(result.shares.grid)} (${result.onGrid})`,
    `  reachable by search:     ${percent(result.shares.search)} (${result.bySearch})`,
    `  new items:               ${percent(result.shares.new)} (${result.isNew})`,
  ];
}
