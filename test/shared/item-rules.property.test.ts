import { describe, expect, it } from "vitest";
import { absorbStamp, type ClockState, INITIAL_CLOCK, issueStamp } from "../../shared/clock.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { applyOp } from "../../shared/reducer.ts";
import type { ApplyResult } from "../../shared/result.ts";
import { itemInvariantViolations } from "./item-invariants.ts";
import { MemoryStore } from "./memory-store.ts";
import { orderSensitive } from "./order-sensitive.ts";
import { type Made, orders, rng } from "./sim-helpers.ts";

// Names a phone might type. "Avocado"/"avocados" and "Hummus"/"hummus " share a
// key, so two devices often collide on a key.
const POOL = ["Hummus", "hummus ", "Avocado", "avocados", "Flour", "Milk", "Oat milk", "Chips"];
// A wider pool for odd seeds, so some runs have few collisions and must converge.
const WIDE_POOL = [
  "Hummus",
  "Avocado",
  "avocados",
  "Flour",
  "Milk",
  "Oat milk",
  "Chips",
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
  "Oats",
];
const NOTES = ["", "2", "ripe"];
const DEVICES = ["device-a", "device-b"] as const;

// Items every device already has, so ordinary taps and renames have something to act on.
const SETUP: Op[] = [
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

interface DeviceState {
  id: string;
  replica: MemoryStore;
  clock: ClockState;
  skew: number;
  made: Made[];
  received: number;
}

function simulate(seed: number, steps: number): Made[][] {
  const r = rng(seed);
  const pool = seed % 2 === 0 ? WIDE_POOL : POOL;
  let wall = 1_800_000_000_000;
  let counter = 0;
  const devices: DeviceState[] = DEVICES.map((id, index) => {
    const replica = new MemoryStore();
    for (const next of SETUP) applyOp(replica, next);
    return {
      id,
      replica,
      clock: INITIAL_CLOCK,
      skew: index === 0 ? 0 : r.int(20_000) - 10_000,
      made: [],
      received: 0,
    };
  });

  for (let step = 0; step < steps; step++) {
    wall += r.int(5_000);
    const index = r.int(2);
    const me = devices[index] as DeviceState;
    const other = devices[1 - index] as DeviceState;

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
    if (roll < 0.3) {
      // Typed text: a local match carries the item ID, otherwise the name and a proposed ID.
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
    } else if (roll < 0.55) {
      next = { ...base, type: "rename", itemId: r.pick(itemIds), name: r.pick(pool) };
    } else if (roll < 0.67) {
      const source = r.pick(itemIds);
      const target = r.pick(itemIds);
      next = { ...base, type: "combine", sourceId: source, targetId: target };
    } else if (roll < 0.8) {
      next = { ...base, type: "dont-suggest", itemId: r.pick(itemIds), value: r.chance(0.5) };
    } else if (seen.adds.length > 0 && roll < 0.9) {
      next = {
        ...base,
        type: "check",
        addIds: r.subset(seen.adds).map((a) => a.id),
        date: "2026-12-24",
      };
    } else if (seen.adds.length > 0) {
      next = { ...base, type: "remove", addIds: r.subset(seen.adds).map((a) => a.id) };
    } else {
      continue;
    }
    applyOp(me.replica, next);
    me.made.push({ op: next, seenOther: me.received });
  }
  return devices.map((d) => d.made);
}

const CASES = 400;

describe("item rules (property)", () => {
  it(`keeps the item invariants in every interleaving, and converges when nothing is order-dependent (${CASES} seeded cases)`, () => {
    let orderCount = 0;
    let convergentRuns = 0;
    let sensitiveRuns = 0;
    let notApplied = 0;
    let pointersSeen = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      try {
        const sequences = simulate(seed, 8 + (seed % 9));
        const everything = sequences.flatMap((seq) => seq.map((made) => made.op));
        const sensitive = orderSensitive([...SETUP, ...everything]);
        if (sensitive) sensitiveRuns += 1;
        else convergentRuns += 1;
        const hasCombine = everything.some((next) => next.type === "combine");

        const candidates = orders(sequences, rng(seed * 7919));
        orderCount += candidates.length;

        let reference: string | undefined;
        for (const order of candidates) {
          const store = new MemoryStore();
          const results = new Map<string, ApplyResult>();
          for (const next of [...SETUP, ...order]) results.set(next.id, applyOp(store, next));
          const snap = store.snapshot();
          const json = JSON.stringify(snap);

          expect(itemInvariantViolations(snap)).toEqual([]);
          pointersSeen += snap.pointers.length;

          if (!sensitive) {
            if (reference === undefined) reference = json;
            expect(json).toBe(reference);
          }

          // Re-applying every operation changes nothing. Two exceptions, both safe in the real
          // system because the server skips an operation ID it has already logged: a rename that
          // was not applied (it may apply once the owner moves on), and a rename in a run with
          // combines (it would now resolve through the pointer to the survivor).
          for (const next of order) {
            const first = results.get(next.id) as ApplyResult;
            if (first.outcome === "not-applied") notApplied += 1;
            if (next.type === "rename" && (first.outcome === "not-applied" || hasCombine)) continue;
            expect(applyOp(store, next).outcome, `re-applying ${next.type}`).toBe("no-effect");
          }
          expect(JSON.stringify(store.snapshot())).toBe(json);
        }
      } catch (error) {
        throw new Error(`property failed for seed ${seed}: ${(error as Error).message}`);
      }
    }
    expect(orderCount).toBeGreaterThan(CASES);
    // The generator must actually exercise both kinds of run and the interesting outcomes.
    expect(convergentRuns).toBeGreaterThan(CASES / 12);
    expect(sensitiveRuns).toBeGreaterThan(CASES / 10);
    expect(pointersSeen).toBeGreaterThan(0);
    expect(notApplied).toBeGreaterThan(0);
  });
});
