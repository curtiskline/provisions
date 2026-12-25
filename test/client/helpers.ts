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
  return gate;
}
