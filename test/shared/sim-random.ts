// Random schedules for the simulation property tests: live runs where phones act
// from their own views, and fixed runs where the operations are decided first and
// only the sync schedule varies.

import { absorbStamp, type ClockState, INITIAL_CLOCK, issueStamp } from "../../shared/clock.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { applyOp } from "../../shared/reducer.ts";
import { MemoryStore } from "./memory-store.ts";
import { type Flight, type Phone, type SendOptions, Sim, START } from "./sim-harness.ts";
import { type Made, rng } from "./sim-helpers.ts";

type Rng = ReturnType<typeof rng>;

// Names a phone might type. "Avocado"/"avocados" and "Hummus"/"hummus " share a key.
export const POOL = [
  "Hummus",
  "hummus ",
  "Avocado",
  "avocados",
  "Flour",
  "Milk",
  "Oat milk",
  "Chips",
];
export const WIDE_POOL = [
  ...POOL,
  "Salsa",
  "Rice",
  "Beans",
  "Pasta",
  "Butter",
  "Olive oil",
  "Tortillas",
  "Yoghurt",
  "Honey",
  "Lemons",
  "Garlic",
  "Basil",
  "Cheddar",
  "Spinach",
  "Carrots",
  "Onions",
  "Eggs",
  "Bananas",
  "Apples",
  "Coffee",
  "Tea",
  "Sugar",
  "Pepper",
  "Noodles",
  "Lentils",
  "Tomatoes",
  "Cucumber",
  "Bread",
  "Cereal",
  "Jam",
  "Crackers",
  "Mustard",
];
const NOTES = ["", "2", "ripe"];

// Store names a phone might type. "Costco" and "costco " share a name key; so do the built-in
// "Target" and "TARGET", and a rename of a built-in can land on a custom name.
export const STORE_NAMES = [
  "Costco",
  "costco ",
  "Farmers Market",
  "Hardware Store",
  "Bakery",
  "Pharmacy",
  "TARGET",
  "Corner Shop",
];
const BUILTIN_IDS = ["builtin-grocery", "builtin-drugstore", "builtin-target"];
/** An ID no store has: items may point at one, and read as the default store. */
const UNKNOWN_STORE = "store-nowhere";

/** A store ID a phone might name: one it holds, a built-in, or (rarely) one that does not exist. */
function pickStoreId(r: Rng, held: readonly { id: string }[]): string {
  if (r.chance(0.05)) return UNKNOWN_STORE;
  return r.pick([...BUILTIN_IDS, ...held.map((row) => row.id)]);
}

/** A store operation (or an add that carries a store) from what the phone's own view shows. */
function randomStoreAction(phone: Phone, r: Rng, pool: string[]): void {
  const held = phone.stores();
  const names = phone.names();
  const roll = r.next();
  if (roll < 0.3) phone.addStore(r.pick(STORE_NAMES));
  else if (roll < 0.6 && names.length > 0) phone.setStore(r.pick(names), pickStoreId(r, held));
  else if (roll < 0.75) {
    const id = pickStoreId(r, held);
    if (id !== UNKNOWN_STORE) phone.renameStore(id, r.pick(STORE_NAMES));
    else phone.addStore(r.pick(STORE_NAMES));
  } else if (roll < 0.85) {
    // The default store cannot be removed (that operation is refused outright).
    const removable = [...BUILTIN_IDS, ...held.map((row) => row.id)].filter(
      (id) => id !== "builtin-grocery",
    );
    phone.removeStore(r.pick(removable));
  } else phone.addText(r.pick(pool), { storeId: pickStoreId(r, held) });
}

/** Flights sent but not yet heard, per phone. Delivered later, out of order, maybe twice. */
export type Held = Map<Phone, Flight[]>;

export interface Counters {
  syncs: number;
  dropped: number;
  stale: number;
  marks: number;
}

export function newCounters(): Counters {
  return { syncs: 0, dropped: 0, stale: 0, marks: 0 };
}

/** One sync attempt with a random fate. */
export function randomSync(phone: Phone, r: Rng, held: Held, counters: Counters): void {
  const pageSize = r.chance(0.5) ? 1 + r.int(6) : undefined;
  const options: SendOptions = pageSize === undefined ? {} : { pageSize };
  const roll = r.next();
  counters.syncs += 1;
  const hear = (flight: Flight) => {
    const result = phone.receive(flight);
    if (result?.kind === "stale") counters.stale += 1;
    if (result?.kind === "ok") counters.marks += result.marks.length;
  };
  const flights = held.get(phone) ?? [];
  held.set(phone, flights);
  if (roll < 0.5) hear(phone.send(options));
  else if (roll < 0.6) {
    counters.dropped += 1;
    phone.send({ ...options, dropRequest: true });
  } else if (roll < 0.7) {
    counters.dropped += 1;
    phone.send({ ...options, dropResponse: true });
  } else if (roll < 0.8) hear(phone.send({ ...options, duplicate: true }));
  else if (roll < 0.9) flights.push(phone.send(options));
  else if (flights.length > 0) {
    const flight = r.pick(flights);
    if (r.chance(0.6)) flights.splice(flights.indexOf(flight), 1);
    hear(flight);
  }
}

/** Deliver whatever is still in flight, in a random order, some twice. */
export function drain(held: Held, r: Rng): void {
  for (const [phone, flights] of held) {
    const order = [...flights].sort(() => r.next() - 0.5);
    for (const flight of order) {
      phone.receive(flight);
      if (r.chance(0.3)) phone.receive(flight);
    }
    flights.length = 0;
  }
}

/**
 * A random local action from what the phone's own view shows. `calm` makes renames
 * and combines rare, so many runs contain no order-dependent situation.
 */
export function randomAction(phone: Phone, r: Rng, pool: string[], calm = false): void {
  const names = phone.names();
  const lines = names.map((name) => ({ name, line: phone.line(name) }));
  const withOpen = lines.filter((entry) => (entry.line?.open.length ?? 0) > 0);
  const withChecked = lines.filter((entry) => (entry.line?.checked.length ?? 0) > 0);
  // Cumulative thresholds: typed add, tap, rename, combine, don't suggest, check, un-check, remove, edit.
  const cuts = calm
    ? [0.3, 0.42, 0.44, 0.46, 0.5, 0.65, 0.73, 0.83, 1]
    : [0.3, 0.4, 0.5, 0.58, 0.63, 0.75, 0.81, 0.88, 1];
  // On top of the usual action, not instead of it, so the other operations keep their share.
  if (r.chance(0.15)) randomStoreAction(phone, r, pool);
  const roll = r.next();
  const choice = cuts.findIndex((cut) => roll < cut);
  if (choice === 0 || names.length === 0) {
    phone.addText(r.pick(pool), { note: r.pick(NOTES), urgent: r.chance(0.3) });
  } else if (choice === 1) {
    phone.addItem(r.pick(names), { note: r.pick(NOTES) });
  } else if (choice === 2) {
    phone.rename(r.pick(names), r.pick(pool));
  } else if (choice === 3 && names.length > 1) {
    phone.combine(r.pick(names), r.pick(names));
  } else if (choice === 4) {
    phone.dontSuggest(r.pick(names), r.chance(0.5));
  } else if (choice === 5 && withOpen.length > 0) {
    phone.check(r.pick(withOpen).name);
  } else if (choice === 6 && withChecked.length > 0) {
    phone.uncheck(r.pick(withChecked).name);
  } else if (choice === 7 && withOpen.length > 0) {
    phone.remove(r.pick(withOpen).name);
  } else if (choice === 8 && withOpen.length > 0) {
    phone.edit(
      r.pick(withOpen).name,
      r.chance(0.5) ? { note: r.pick(NOTES) } : { urgent: r.chance(0.5) },
    );
  } else {
    phone.addText(r.pick(pool));
  }
}

export interface LiveRun {
  sim: Sim;
  counters: Counters;
  ops: Op[];
  /** Places where replaying the queue over pulled rows differed from pulling after the server applied it. */
  replayMismatches: string[];
}

function canonicalRows(rows: {
  adds: unknown[];
  items: unknown[];
  pointers: unknown[];
  stores: unknown[];
}): string {
  const byId = (a: unknown, b: unknown) =>
    (a as { id: string }).id < (b as { id: string }).id ? -1 : 1;
  return JSON.stringify({
    adds: [...rows.adds].sort(byId),
    items: [...rows.items].sort(byId),
    pointers: [...rows.pointers].sort(byId),
    stores: [...rows.stores].sort(byId),
  });
}

/**
 * Both phones act and sync at random with drops, duplicates, held and reordered
 * answers and small pages, then everything is delivered and both sync to the end.
 * With `checkpoints`, now and then one phone pulls until caught up, builds its view
 * (rows plus queue), pushes its queue, and the view is compared with the rows it then holds.
 */
export function liveRun(seed: number, steps: number, checkpoints = false): LiveRun {
  const r = rng(seed);
  const sim = new Sim({ skewA: 0, skewB: r.int(20_000) - 10_000 });
  const pool = seed % 3 === 0 ? POOL : WIDE_POOL;
  const counters = newCounters();
  const held: Held = new Map();
  const replayMismatches: string[] = [];
  for (let step = 0; step < steps; step++) {
    sim.advance(r.int(5_000));
    const phone = r.pick([sim.A, sim.B]);
    const roll = r.next();
    if (roll < 0.55) randomAction(phone, r, pool, seed % 2 === 1);
    else if (checkpoints && roll < 0.65) {
      for (let guard = 0; guard < 100; guard++) {
        const result = phone.sync({
          pullOnly: true,
          ...(r.chance(0.5) ? { pageSize: 1 + r.int(5) } : {}),
        });
        if (result?.kind === "ok" && !result.more) break;
      }
      const before = canonicalRows(phone.viewRows());
      phone.syncToEnd(r.chance(0.5) ? { pageSize: 1 + r.int(5) } : {});
      const after = canonicalRows(phone.state.snapshot());
      if (before !== after) replayMismatches.push(`step ${step} ${phone.id}`);
    } else randomSync(phone, r, held, counters);
  }
  drain(held, r);
  sim.settle(r.chance(0.5) ? { pageSize: 1 + r.int(5) } : {});
  return { sim, counters, ops: [...sim.A.made, ...sim.B.made], replayMismatches };
}

// Fixed runs: the operations are decided first (as the item-rules property test does),
// then different sync schedules deliver them.

/** Items every phone already has. */
export const SETUP: Op[] = [
  ["item-hummus", "Hummus"],
  ["item-flour", "Flour"],
  ["item-milk", "Milk"],
].map(([itemId, name], index) => ({
  id: `setup-${index}`,
  deviceId: "device-s",
  stamp: `${String(1_799_999_000_000 + index).padStart(15, "0")}.${"0".repeat(12)}.device-s`,
  deviceTime: 1_799_999_000_000 + index,
  protocol: 1,
  type: "add",
  addId: `setup-add-${index}`,
  itemId: itemId as string,
  name: name as string,
  note: "",
  urgent: false,
}));

export const FIXED_DEVICES = ["phone-a", "phone-b"] as const;

interface Fixed {
  made: Made[][];
  endWall: number;
}

/** One store operation for a fixed run, naming only stores and items the phone has seen. */
function fixedStoreOp(
  base: { id: string; deviceId: string; stamp: string; deviceTime: number; protocol: number },
  r: Rng,
  stores: readonly { id: string }[],
  itemIds: string[],
  counter: number,
  ownerOf: (name: string) => string | undefined,
): Op {
  const roll = r.next();
  const storeId = pickStoreId(r, stores);
  if (roll < 0.3) {
    return { ...base, type: "store-add", storeId: `store-${counter}`, name: r.pick(STORE_NAMES) };
  }
  if (roll < 0.6) return { ...base, type: "set-store", itemId: r.pick(itemIds), storeId };
  if (roll < 0.75 && storeId !== UNKNOWN_STORE) {
    return { ...base, type: "store-rename", storeId, name: r.pick(STORE_NAMES) };
  }
  if (roll < 0.85 && storeId !== "builtin-grocery" && storeId !== UNKNOWN_STORE) {
    return { ...base, type: "store-remove", storeId };
  }
  // Typed text carrying a store: used only if it creates the item.
  const name = r.pick(WIDE_POOL);
  const owner = ownerOf(name);
  return {
    ...base,
    type: "add",
    addId: `add-${counter}`,
    itemId: owner ?? `item-${counter}-new`,
    ...(owner === undefined ? { name } : {}),
    note: "",
    urgent: false,
    storeId,
  };
}

/** Decide both phones' operations, each made from what that phone had seen of the other's. */
export function generateFixed(seed: number, steps: number): Fixed {
  const r = rng(seed);
  const pool = seed % 3 === 0 ? POOL : WIDE_POOL;
  const calm = seed % 2 === 1;
  let wall = START;
  let counter = 0;
  const devices = FIXED_DEVICES.map((id, index) => {
    const replica = new MemoryStore();
    for (const next of SETUP) applyOp(replica, next);
    return {
      id,
      replica,
      clock: INITIAL_CLOCK as ClockState,
      skew: index === 0 ? 0 : r.int(20_000) - 10_000,
      made: [] as Made[],
      received: 0,
    };
  });
  for (let step = 0; step < steps; step++) {
    wall += r.int(5_000);
    const index = r.int(2);
    const me = devices[index] as (typeof devices)[number];
    const other = devices[1 - index] as (typeof devices)[number];
    const arrive = r.int(other.made.length - me.received + 1);
    for (let i = 0; i < arrive; i++) {
      const incoming = (other.made[me.received] as Made).op;
      applyOp(me.replica, incoming);
      me.clock = absorbStamp(me.clock, incoming.stamp);
      me.received += 1;
    }
    const seen = me.replica.snapshot();
    const issued = issueStamp(me.clock, wall + me.skew, me.id);
    me.clock = issued.state;
    counter += 1;
    const base = {
      id: `op-${seed}-${counter}`,
      deviceId: me.id,
      stamp: issued.stamp,
      deviceTime: wall + me.skew,
      protocol: 1,
    };
    const itemIds = seen.items.map((item) => item.id);
    let next: Op | undefined;
    const roll = r.next();
    if (r.chance(0.15)) {
      next = fixedStoreOp(base, r, seen.stores, itemIds, counter, (name) =>
        me.replica.getKeyOwner(matchKey(name)),
      );
    } else if (roll < 0.3) {
      const name = r.pick(pool);
      const owner = me.replica.getKeyOwner(matchKey(name));
      next = {
        ...base,
        type: "add",
        addId: `add-${counter}`,
        itemId: owner ?? `item-${seed}-${counter}`,
        ...(owner === undefined ? { name } : {}),
        note: r.pick(NOTES),
        urgent: r.chance(0.3),
      };
    } else if (roll < 0.4) {
      next = {
        ...base,
        type: "add",
        addId: `add-${counter}`,
        itemId: r.pick(itemIds),
        note: "",
        urgent: false,
      };
    } else if (roll < (calm ? 0.42 : 0.55)) {
      next = { ...base, type: "rename", itemId: r.pick(itemIds), name: r.pick(pool) };
    } else if (roll < (calm ? 0.44 : 0.67)) {
      next = { ...base, type: "combine", sourceId: r.pick(itemIds), targetId: r.pick(itemIds) };
    } else if (roll < 0.74) {
      next = { ...base, type: "dont-suggest", itemId: r.pick(itemIds), value: r.chance(0.5) };
    } else if (seen.adds.length > 0 && roll < 0.84) {
      next = {
        ...base,
        type: "check",
        addIds: r.subset(seen.adds).map((a) => a.id),
        date: "2026-12-24",
      };
    } else if (seen.adds.length > 0 && roll < 0.92) {
      next = { ...base, type: "remove", addIds: r.subset(seen.adds).map((a) => a.id) };
    } else if (seen.adds.length > 0) {
      next = {
        ...base,
        type: "edit",
        addIds: r.subset(seen.adds).map((a) => a.id),
        note: r.pick(NOTES),
      };
    } else continue;
    applyOp(me.replica, next);
    me.made.push({ op: next, seenOther: me.received });
  }
  return { made: devices.map((d) => d.made), endWall: wall + 60_000 };
}

/**
 * Deliver fixed operations under one random sync schedule. A phone queues its next
 * operation only once its pulled rows include the first `seenOther` operations of
 * the other phone: a phone only names what it created or received.
 */
export function runSchedule(fixed: Fixed, scheduleSeed: number): Sim {
  const r = rng(scheduleSeed);
  const sim = new Sim();
  sim.wall = fixed.endWall;
  for (const next of SETUP) sim.A.queueExisting(next);
  sim.settle();
  const phones = [sim.A, sim.B];
  const next = [0, 0];
  const held: Held = new Map();
  const counters = newCounters();
  const total = (fixed.made[0] as Made[]).length + (fixed.made[1] as Made[]).length;
  for (let guard = 0; next[0] + next[1] < total; guard++) {
    if (guard > 20_000) throw new Error("schedule made no progress");
    const who = r.int(2);
    const phone = phones[who] as Phone;
    const mine = fixed.made[who] as Made[];
    const theirs = fixed.made[1 - who] as Made[];
    const upcoming = mine[next[who] as number];
    if (upcoming !== undefined && r.chance(0.5)) {
      const seen = theirs.slice(0, upcoming.seenOther).every((made) => {
        const entry = sim.server.getLogEntry(made.op.id);
        return entry !== undefined && entry.sequence <= phone.caughtUpTo;
      });
      if (seen) {
        phone.queueExisting(upcoming.op);
        next[who] = (next[who] as number) + 1;
        continue;
      }
    }
    randomSync(phones[r.int(2)] as Phone, r, held, counters);
  }
  drain(held, r);
  sim.settle(r.chance(0.5) ? { pageSize: 1 + r.int(5) } : {});
  return sim;
}
