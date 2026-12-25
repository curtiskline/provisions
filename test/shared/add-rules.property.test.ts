import { describe, expect, it } from "vitest";
import { absorbStamp, type ClockState, INITIAL_CLOCK, issueStamp } from "../../shared/clock.ts";
import type { Op } from "../../shared/ops.ts";
import { applyOp } from "../../shared/reducer.ts";
import { standingChecks, status } from "../../shared/status.ts";
import type { MemoryStore } from "./memory-store.ts";
import { stockedStore } from "./op-helpers.ts";
import { orders, rng } from "./sim-helpers.ts";

const ITEMS = ["item-milk", "item-eggs", "item-rice"];
const DEVICES = ["device-a", "device-b"] as const;
const WORDS = ["", "2", "organic", "lactose-free", "big"];

interface DeviceState {
  id: string;
  replica: MemoryStore;
  clock: ClockState;
  skew: number;
  /** Ops this device made, in order, each with how many of the other device's ops it had received. */
  made: { op: Op; seenOther: number }[];
  /** How many of the other device's ops are in the replica. */
  received: number;
}

function simulate(seed: number, steps: number): { ops: { op: Op; seenOther: number }[][] } {
  const r = rng(seed);
  let wall = 1_800_000_000_000;
  let counter = 0;
  const devices: DeviceState[] = DEVICES.map((id, index) => ({
    id,
    replica: stockedStore(),
    clock: INITIAL_CLOCK,
    skew: index === 0 ? 0 : r.int(20_000) - 10_000,
    made: [],
    received: 0,
  }));

  for (let step = 0; step < steps; step++) {
    wall += r.int(5_000);
    const index = r.int(2);
    const me = devices[index] as DeviceState;
    const other = devices[1 - index] as DeviceState;

    // Receive a random prefix extension of the other device's operations. Ops
    // the other device made are applied here in the other device's order.
    const arrive = r.int(other.made.length - me.received + 1);
    for (let i = 0; i < arrive; i++) {
      const incoming = (other.made[me.received] as { op: Op }).op;
      applyOp(me.replica, incoming);
      me.clock = absorbStamp(me.clock, incoming.stamp);
      me.received += 1;
    }

    const seen = me.replica.snapshot().adds;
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

    let next: Op | undefined;
    const roll = r.next();
    if (seen.length === 0 || roll < 0.25) {
      next = {
        ...base,
        type: "add",
        addId: `add-${counter}`,
        itemId: r.pick(ITEMS),
        note: r.pick(WORDS),
        urgent: r.chance(0.3),
      };
    } else if (roll < 0.45) {
      const fields: { note?: string; urgent?: boolean } = {};
      if (r.chance(0.6)) fields.note = r.pick(WORDS);
      if (fields.note === undefined || r.chance(0.5)) fields.urgent = r.chance(0.5);
      next = { ...base, type: "edit", addIds: r.subset(seen).map((a) => a.id), ...fields };
    } else if (roll < 0.65) {
      const day = 20 + r.int(5);
      next = {
        ...base,
        type: "check",
        addIds: r.subset(seen).map((a) => a.id),
        date: `2026-12-${day}`,
      };
    } else if (roll < 0.85) {
      const checked = seen.filter((a) => standingChecks(a).length > 0);
      if (checked.length === 0) continue;
      next = {
        ...base,
        type: "uncheck",
        targets: r.subset(checked).map((a) => ({
          addId: a.id,
          checks: standingChecks(a).map((c) => c.id),
        })),
      };
    } else {
      next = { ...base, type: "remove", addIds: r.subset(seen).map((a) => a.id) };
    }
    applyOp(me.replica, next);
    me.made.push({ op: next, seenOther: me.received });
  }
  return { ops: devices.map((d) => d.made) };
}

const CASES = 300;

describe("add rules (property)", () => {
  it(`converges in every order-preserving interleaving (${CASES} seeded cases)`, () => {
    let orderCount = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      try {
        const steps = 8 + (seed % 9);
        const { ops } = simulate(seed, steps);
        const r = rng(seed * 7919);
        const candidates = orders(ops, r);
        orderCount += candidates.length;

        let reference: string | undefined;
        for (const order of candidates) {
          const store = stockedStore();
          for (const next of order) applyOp(store, next);
          const snap = store.snapshot();
          const json = JSON.stringify(snap);
          if (reference === undefined) reference = json;
          expect(json).toBe(reference);

          // Status is a pure function of the stored row.
          for (const row of snap.adds) {
            const copy = JSON.parse(JSON.stringify(row));
            expect(status(copy)).toBe(status(row));
            if (standingChecks(row).length > 0) expect(status(row)).toBe("checked");
            else expect(status(row)).toBe(row.removedStamp === null ? "open" : "removed");
          }

          // Re-applying every operation changes nothing.
          for (const next of order) {
            expect(applyOp(store, next).outcome).toBe("no-effect");
          }
          expect(JSON.stringify(store.snapshot())).toBe(json);
        }
      } catch (error) {
        throw new Error(`property failed for seed ${seed}: ${(error as Error).message}`);
      }
    }
    expect(orderCount).toBeGreaterThan(CASES);
  });
});
