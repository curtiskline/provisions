import { describe, expect, it } from "vitest";
import { itemInvariantViolations } from "./item-invariants.ts";
import { orderSensitive } from "./order-sensitive.ts";
import { quietProblems } from "./sim-harness.ts";
import { generateFixed, liveRun, runSchedule, SETUP } from "./sim-random.ts";

function failWith(seed: number, what: string, error: unknown): never {
  throw new Error(`${what} failed for seed ${seed}: ${(error as Error).message}`);
}

describe("sync simulation (property)", () => {
  const CONVERGE = 300;
  it(`quiet convergence: random schedules with drops, duplicates, reordering, paging, typed adds, renames and combines end with both phones holding the server's rows and empty queues (${CONVERGE} seeded cases)`, () => {
    let syncs = 0;
    let dropped = 0;
    let stale = 0;
    let marks = 0;
    let pointers = 0;
    let operations = 0;
    let storeRows = 0;
    let itemsWithStore = 0;
    let storeRefusals = 0;
    const storeOps: Record<string, number> = {};
    for (let seed = 1; seed <= CONVERGE; seed++) {
      try {
        const run = liveRun(seed, 20 + (seed % 25));
        expect(quietProblems(run.sim)).toEqual([]);
        expect(itemInvariantViolations(run.sim.server.snapshot())).toEqual([]);
        const held = run.sim.server.snapshot();
        storeRows += held.stores.length;
        itemsWithStore += held.items.filter((item) => item.storeId !== undefined).length;
        for (const made of run.ops) {
          const kind =
            made.type === "add" ? (made.storeId === undefined ? "" : "add+store") : made.type;
          if (kind !== "") storeOps[kind] = (storeOps[kind] ?? 0) + 1;
        }
        storeRefusals += run.sim.server
          .logEntries()
          .filter(
            (entry) =>
              entry.outcome.status === "not-applied" && entry.outcome.reason !== "name-taken",
          ).length;
        syncs += run.counters.syncs;
        dropped += run.counters.dropped;
        stale += run.counters.stale;
        marks += run.counters.marks;
        pointers += run.sim.server.snapshot().pointers.length;
        operations += run.ops.length;
      } catch (error) {
        failWith(seed, "quiet convergence", error);
      }
    }
    // The generator must really exercise what the property claims to cover.
    expect(operations).toBeGreaterThan(CONVERGE * 5);
    expect(syncs).toBeGreaterThan(CONVERGE * 5);
    expect(dropped).toBeGreaterThan(CONVERGE);
    expect(stale).toBeGreaterThan(CONVERGE / 5);
    expect(marks).toBeGreaterThan(0);
    expect(pointers).toBeGreaterThan(0);
    // ... and the store operations too (the four operations, and an add that carries a store).
    for (const kind of ["set-store", "store-add", "store-rename", "store-remove", "add+store"]) {
      expect(storeOps[kind] ?? 0, kind).toBeGreaterThan(CONVERGE / 5);
    }
    expect(storeRows).toBeGreaterThan(CONVERGE);
    expect(itemsWithStore).toBeGreaterThan(CONVERGE / 5);
    expect(storeRefusals).toBeGreaterThan(0);
  });

  const INDEPENDENT = 150;
  it(`schedule-independence: with both phones' operations fixed, different sync schedules give the same server state, except in runs with an order-dependent situation, which keep the invariants (${INDEPENDENT} seeded cases)`, () => {
    let convergent = 0;
    let sensitive = 0;
    let convergentWithStoreOps = 0;
    for (let seed = 1; seed <= INDEPENDENT; seed++) {
      try {
        const fixed = generateFixed(seed, 10 + (seed % 12));
        const everything = fixed.made.flatMap((seq) => seq.map((made) => made.op));
        const isSensitive = orderSensitive([...SETUP, ...everything]);
        if (isSensitive) sensitive += 1;
        else {
          convergent += 1;
          if (
            everything.some((made) => made.type.startsWith("store-") || made.type === "set-store")
          ) {
            convergentWithStoreOps += 1;
          }
        }
        let reference: string | undefined;
        for (let schedule = 1; schedule <= 3; schedule++) {
          const sim = runSchedule(fixed, seed * 31 + schedule);
          expect(quietProblems(sim)).toEqual([]);
          const json = JSON.stringify(sim.server.snapshot());
          if (!isSensitive) {
            reference ??= json;
            expect(json).toBe(reference);
          }
        }
      } catch (error) {
        failWith(seed, "schedule-independence", error);
      }
    }
    expect(convergent).toBeGreaterThan(INDEPENDENT / 12);
    expect(convergentWithStoreOps).toBeGreaterThan(INDEPENDENT / 12);
    expect(sensitive).toBeGreaterThan(INDEPENDENT / 10);
  });

  const REPLAY = 250;
  it(`replay equivalence: replaying a phone's queue over the rows it pulled gives the rows it holds after the server applied that queue, in runs with no order-dependent situation (${REPLAY} seeded cases)`, () => {
    let checked = 0;
    let skipped = 0;
    let differedWhenSensitive = 0;
    for (let seed = 1; seed <= REPLAY; seed++) {
      try {
        const run = liveRun(seed * 13, 25 + (seed % 20), true);
        expect(quietProblems(run.sim)).toEqual([]);
        if (orderSensitive(run.ops)) {
          skipped += 1;
          differedWhenSensitive += run.replayMismatches.length;
          continue;
        }
        checked += 1;
        expect(run.replayMismatches).toEqual([]);
      } catch (error) {
        failWith(seed, "replay equivalence", error);
      }
    }
    expect(checked).toBeGreaterThan(REPLAY / 10);
    expect(skipped).toBeGreaterThanOrEqual(0);
    expect(differedWhenSensitive).toBeGreaterThanOrEqual(0);
  });
});
