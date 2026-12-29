import type { Mark } from "../../shared/client-merge.ts";
import { formatStamp } from "../../shared/clock.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { SyncOk } from "../../shared/protocol.ts";
import { type Disk, type OpenDisk, openDisk, type Write } from "../../src/data/db.ts";
import type { DeviceClock } from "../../src/data/device.ts";
import { LocalStore, type StoreOptions } from "../../src/data/store.ts";

let counter = 0;
export const dbName = () => `test-db-${++counter}-${Math.random().toString(36).slice(2)}`;

export const START = 1_800_000_000_000;

// ---------------------------------------------------------------- idleness
// Tests wait for "the app is idle", not for a number of event-loop turns. A store being driven
// registers a check (is everything it queued on the disk?), and a disk double that deliberately
// holds writes back registers a hold (the test is looking at the state BEFORE the write lands, so
// there is nothing to wait for). `settle` in app-helpers.tsx reads both.

const idleChecks = new Set<() => boolean>();
const holdChecks = new Set<() => boolean>();
const landed = new WeakSet<Promise<void>>();

/** Add a check that is true once the thing under test has nothing in flight. */
export function registerIdle(check: () => boolean): void {
  idleChecks.add(check);
}

/** Add a check that is true while a disk double is holding writes (or reads) back on purpose. */
export function registerHold(check: () => boolean): void {
  holdChecks.add(check);
}

/** Idle once the last commit the store queued has settled (landed, or failed and been handled). */
export function registerStoreIdle(store: LocalStore): void {
  registerIdle(() => {
    const tail = store.commitTail();
    if (landed.has(tail)) return true;
    const mark = () => void landed.add(tail);
    tail.then(mark, mark);
    return false;
  });
}

/**
 * The fake IndexedDB runs every step of every request and transaction as its own `setImmediate`
 * task. Counting the ones in flight says exactly whether the "disk" still has work to do (an open,
 * a read, a commit), whatever the machine's speed. Installed once from setup.ts.
 */
let tasksInFlight = 0;
export function countImmediateTasks(): void {
  // Node's `setImmediate` is not in the browser types this project compiles the client tests with.
  type Immediate = (fn: (...args: unknown[]) => void, ...args: unknown[]) => unknown;
  const host = globalThis as unknown as { setImmediate: Immediate };
  const real = host.setImmediate;
  host.setImmediate = (fn, ...args) => {
    tasksInFlight += 1;
    return real(() => {
      try {
        fn(...args);
      } finally {
        tasksInFlight -= 1;
      }
    });
  };
}

export const isHeld = (): boolean => [...holdChecks].some((held) => held());
export const isIdle = (): boolean => tasksInFlight === 0 && [...idleChecks].every((idle) => idle());

/** Forget every registration (between tests). */
export function resetIdle(): void {
  idleChecks.clear();
  holdChecks.clear();
}

export interface TestClock extends DeviceClock {
  ms: number;
  offset: number;
}

export function testClock(start = START, offset = 0): TestClock {
  const clock: TestClock = {
    ms: start,
    offset,
    now: () => clock.ms,
    utcOffsetMinutes: () => clock.offset,
  };
  return clock;
}

/** Wraps the real disk: counts and records commits, and fails the numbered ones (1-based). */
export interface Flaky {
  open: OpenDisk;
  commits: Write[][];
  attempts: () => number;
  failAt: Set<number>;
  disks: Disk[];
}

export function flakyDisk(failAt: number[] = []): Flaky {
  const flaky: Flaky = {
    commits: [],
    failAt: new Set(failAt),
    disks: [],
    attempts: () => attempts,
    open: async (name, handlers) => {
      const disk = await openDisk(name, handlers);
      const wrapped: Disk = {
        ...disk,
        commit: async (writes) => {
          attempts += 1;
          if (flaky.failAt.has(attempts)) throw new Error("disk full");
          await disk.commit(writes);
          flaky.commits.push([...writes]);
        },
      };
      flaky.disks.push(wrapped);
      return wrapped;
    },
  };
  let attempts = 0;
  return flaky;
}

export async function openStore(name: string, options: StoreOptions = {}): Promise<LocalStore> {
  const store = new LocalStore({ name, clock: testClock(), ...options });
  await store.open();
  return store;
}

/** Everything a store holds, in a form that compares with toEqual. */
export function dump(store: LocalStore) {
  const byId = <T extends { id: string }>(rows: T[]) =>
    [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    adds: byId(store.listAdds()),
    items: byId(store.listItems()),
    pointers: byId(store.listPointers()),
    purchases: byId(store.listPurchases()),
    queue: store.getQueue(),
    marks: [...store.getMarks()].sort((a, b) => (a.opId < b.opId ? -1 : 1)),
    epoch: store.getEpoch(),
    cursor: store.getCursor(),
    initialised: store.isInitialised(),
    clock: store.getClock(),
    status: store.getStatus(),
    deviceId: store.getDeviceId(),
  };
}

export function itemRow(id: string, name: string): ItemRow {
  return {
    id,
    name,
    nameStamp: "s",
    key: matchKey(name),
    extraKeys: [],
    dontSuggest: false,
    dontSuggestStamp: "",
  };
}

export function addRow(id: string, itemId: string, extra: Partial<AddRow> = {}): AddRow {
  return {
    id,
    itemId,
    note: "",
    urgent: false,
    stamp: formatStamp(START, 0, "other"),
    deviceTime: START,
    checks: [],
    cancelled: [],
    removedStamp: null,
    noteStamp: "s",
    urgentStamp: "s",
    ...extra,
  };
}

export function okResponse(extra: Partial<SyncOk> = {}): SyncOk {
  return {
    kind: "ok",
    epoch: "e1",
    baseCursor: 0,
    outcomes: [],
    rows: [],
    cursor: 0,
    more: false,
    serverStamp: formatStamp(START, 0, "server"),
    ...extra,
  };
}

export const quarantined = (op: Mark["op"]): Mark => ({
  opId: op.id,
  op,
  outcome: "quarantined",
  code: "invalid",
});

/**
 * A disk whose commits (while `holding`) or reads (while `holdingReads`) wait until released, one
 * at a time, oldest first. Lets a test freeze the moment between "queued" and "on disk".
 */
export function gatedDisk() {
  const commits: Array<() => void> = [];
  const reads: Array<() => void> = [];
  const gate = {
    holding: false,
    holdingReads: false,
    pending: () => commits.length,
    pendingReads: () => reads.length,
    releaseOne: () => commits.shift()?.(),
    releaseRead: () => reads.shift()?.(),
    open: (async (name, handlers) => {
      const disk = await openDisk(name, handlers);
      const wrapped: Disk = {
        ...disk,
        commit: async (writes) => {
          if (gate.holding) await new Promise<void>((resolve) => commits.push(resolve));
          await disk.commit(writes);
        },
        readAll: async () => {
          if (gate.holdingReads) await new Promise<void>((resolve) => reads.push(resolve));
          return disk.readAll();
        },
      };
      return wrapped;
    }) as OpenDisk,
  };
  registerHold(() => gate.holding || gate.holdingReads || commits.length > 0 || reads.length > 0);
  return gate;
}
