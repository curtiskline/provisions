// The phone's data in memory, behind the synchronous ClientState interface the shared merge and
// reducer need. Every write is recorded twice while a transaction runs:
//  - as an undo journal, so a callback that throws leaves memory exactly as it was;
//  - as a list of disk writes, handed to `onCommitted` when the transaction succeeds.
// Subclasses decide what happens to the disk writes (store.ts queues them).
//
// Rows are stored deep-frozen: the list* methods hand out the stored objects themselves (the view
// functions only read them), while get* methods return copies as the Store contract requires.

import type { ClientState, Mark, SyncStatus } from "../../shared/client-merge.ts";
import { type ClockState, INITIAL_CLOCK, parseStamp } from "../../shared/clock.ts";
import { itemKeys } from "../../shared/items.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "../../shared/model.ts";
import type { Op } from "../../shared/ops.ts";
import type { DiskSnapshot, MetaKey, Write } from "./db.ts";

interface QueueEntry {
  key: string;
  op: Op;
  /** The household the operation was made under ("" before the phone was bound). */
  householdId: string;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** A private frozen copy. */
function keep<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

/** Is `a` strictly behind `b`? */
function clockBefore(a: ClockState, b: ClockState): boolean {
  return a.ms < b.ms || (a.ms === b.ms && a.counter < b.counter);
}

function isStatus(value: unknown): value is SyncStatus {
  return value === "ok" || value === "update-required" || value === "server-problem";
}

export abstract class JournaledState implements ClientState {
  private adds = new Map<string, AddRow>();
  private items = new Map<string, ItemRow>();
  private pointers = new Map<string, PointerRow>();
  private purchases = new Map<string, PurchaseRow>();
  private stores = new Map<string, StoreRow>();
  /** Match key -> owning item ID, derived from the item rows. */
  private keys = new Map<string, string>();
  private queue: QueueEntry[] = [];
  private marks = new Map<string, Mark>();
  /** The household every row and queued operation belongs to; "" until the phone learns it. */
  private householdId = "";
  private epoch = "";
  private cursor = 0;
  private initialised = false;
  private clock: ClockState = INITIAL_CLOCK;
  /** The clock moved in memory only (absorbing the server's stamp): it rides with the next write. */
  private clockUnsaved = false;
  private status: SyncStatus = "ok";
  private deviceId = "";
  private enqueued = 0;

  private depth = 0;
  private journal: Array<() => void> = [];
  private writes: Write[] = [];
  private dataTouched = false;
  /** The household memory held when the running transaction began (what disk must still say). */
  private householdAtStart = "";

  /** Throws when writes are not allowed (not open, error state). */
  protected abstract assertWritable(): void;
  /**
   * A transaction succeeded: queue its writes for disk. Must not throw. `household` is the one
   * memory belonged to when the transaction began; disk must still agree when the writes land.
   */
  protected abstract onCommitted(writes: Write[], dataTouched: boolean, household: string): void;

  protected inTransaction(): boolean {
    return this.depth > 0;
  }

  getDeviceId(): string {
    return this.deviceId;
  }

  /**
   * Replace everything with what was read from disk. No journal, no writes. With `keepClock`, a
   * clock in memory that is ahead of the disk's stays (it was never written, see `clockUnsaved`).
   */
  protected loadSnapshot(snapshot: DiskSnapshot, deviceId: string, keepClock = false): void {
    const memoryClock = this.clock;
    this.adds = new Map(snapshot.adds.map((row) => [row.id, deepFreeze(row)]));
    this.items = new Map();
    this.keys = new Map();
    for (const row of snapshot.items) {
      this.items.set(row.id, deepFreeze(row));
      for (const key of itemKeys(row)) this.keys.set(key, row.id);
    }
    this.pointers = new Map(snapshot.pointers.map((row) => [row.id, deepFreeze(row)]));
    this.purchases = new Map(snapshot.purchases.map((row) => [row.id, deepFreeze(row)]));
    this.stores = new Map(snapshot.stores.map((row) => [row.id, deepFreeze(row)]));
    this.marks = new Map(snapshot.marks.map((mark) => [mark.opId, deepFreeze(mark)]));
    const meta = snapshot.meta;
    const loadedHousehold = typeof meta.householdId === "string" ? meta.householdId : "";
    // A reload that finds ANOTHER household (another tab rebound the database) invalidates every
    // answer still on its way, like a bind here does. One that finds the same household must not.
    if (loadedHousehold !== this.householdId) this.householdGeneration += 1;
    this.householdId = loadedHousehold;
    this.queue = [...snapshot.queue]
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((record) => ({
        key: record.key,
        op: deepFreeze(record.op),
        // A record from before households has none: it belongs to wherever the database does.
        householdId: typeof record.householdId === "string" ? record.householdId : this.householdId,
      }));
    this.epoch = typeof meta.epoch === "string" ? meta.epoch : "";
    this.cursor = typeof meta.cursor === "number" ? meta.cursor : 0;
    this.initialised = meta.initialised === true;
    const clock = meta.clock as Partial<ClockState> | undefined;
    let loaded =
      typeof clock?.ms === "number" && typeof clock.counter === "number"
        ? { ms: clock.ms, counter: clock.counter }
        : INITIAL_CLOCK;
    // Never behind a stamp this device has queued, whatever the stored clock says.
    for (const entry of this.queue) {
      const stamp = parseStamp(entry.op.stamp);
      if (stamp !== null && clockBefore(loaded, stamp)) {
        loaded = { ms: stamp.ms, counter: stamp.counter };
      }
    }
    this.clockUnsaved = false;
    if (keepClock && clockBefore(loaded, memoryClock)) {
      loaded = memoryClock;
      this.clockUnsaved = true;
    }
    this.clock = loaded;
    this.status = isStatus(meta.status) ? meta.status : "ok";
    this.deviceId = deviceId;
  }

  protected loadEmpty(): void {
    this.loadSnapshot(
      {
        adds: [],
        items: [],
        pointers: [],
        purchases: [],
        stores: [],
        queue: [],
        marks: [],
        meta: {},
      },
      "",
    );
  }

  // ---------------------------------------------------------------- transactions

  transaction<T>(fn: () => T): T {
    this.assertWritable();
    if (this.depth > 0) return fn();
    this.depth = 1;
    this.journal = [];
    this.writes = [];
    this.dataTouched = false;
    this.householdAtStart = this.householdId;
    let result: T;
    try {
      result = fn();
    } catch (error) {
      for (let i = this.journal.length - 1; i >= 0; i--) (this.journal[i] as () => void)();
      throw error;
    } finally {
      this.depth = 0;
    }
    const writes = this.writes;
    const touched = this.dataTouched;
    const household = this.householdAtStart;
    this.journal = [];
    this.writes = [];
    if (writes.length > 0) this.commitWrites(writes, touched, household);
    return result;
  }

  /**
   * A transaction whose only write is the clock (absorbing the server's stamp on every poll) is
   * kept in memory: it costs a strict-durability disk write for nothing the person could lose.
   * The clock rides with the next real write. A stamp is only ever ISSUED together with the
   * operation that carries it, so the clock on disk is never behind a stamp that exists.
   */
  private commitWrites(writes: Write[], touched: boolean, household: string): void {
    const isClock = (write: Write) => write.kind === "meta" && write.key === "clock";
    if (writes.every(isClock)) {
      this.clockUnsaved = true;
      return;
    }
    if (this.clockUnsaved && !writes.some(isClock)) {
      writes.push({ kind: "meta", key: "clock", value: { ...this.clock } });
    }
    this.clockUnsaved = false;
    this.onCommitted(writes, touched, household);
  }

  /** Run a write on its own if no transaction is open. */
  private mutate<T>(fn: () => T): T {
    return this.depth > 0 ? fn() : this.transaction(fn);
  }

  private record(write: Write, data: boolean): void {
    this.writes.push(write);
    if (data) this.dataTouched = true;
  }

  private setIn<K, V>(map: Map<K, V>, key: K, value: V): void {
    const had = map.has(key);
    const previous = map.get(key);
    map.set(key, value);
    this.journal.push(() => {
      if (had) map.set(key, previous as V);
      else map.delete(key);
    });
  }

  private deleteIn<K, V>(map: Map<K, V>, key: K): void {
    if (!map.has(key)) return;
    const previous = map.get(key) as V;
    map.delete(key);
    this.journal.push(() => {
      map.set(key, previous);
    });
  }

  private setScalar<T>(
    name: MetaKey,
    read: () => T,
    write: (value: T) => void,
    next: T,
    same: (a: T, b: T) => boolean,
  ): void {
    this.mutate(() => {
      const previous = read();
      if (same(previous, next)) return;
      write(next);
      this.journal.push(() => write(previous));
      this.record({ kind: "meta", key: name, value: next }, false);
    });
  }

  // ---------------------------------------------------------------- rows

  getAdd(id: string): AddRow | undefined {
    const row = this.adds.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putAdd(row: AddRow): void {
    this.mutate(() => {
      const stored = keep(row);
      this.setIn(this.adds, row.id, stored);
      this.record({ kind: "put", store: "adds", value: stored }, true);
    });
  }

  getItem(id: string): ItemRow | undefined {
    const row = this.items.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putItem(row: ItemRow): void {
    this.mutate(() => {
      const stored = keep(row);
      const previous = this.items.get(row.id);
      const wanted = new Set(itemKeys(stored));
      if (previous !== undefined) this.dropKeys(row.id, itemKeys(previous), wanted);
      this.setIn(this.items, row.id, stored);
      for (const key of wanted) this.setIn(this.keys, key, row.id);
      this.record({ kind: "put", store: "items", value: stored }, true);
    });
  }

  removeItem(id: string): void {
    this.mutate(() => {
      const previous = this.items.get(id);
      if (previous === undefined) return;
      this.dropKeys(id, itemKeys(previous), new Set());
      this.deleteIn(this.items, id);
      this.record({ kind: "delete", store: "items", key: id }, true);
    });
  }

  /** Delete index entries `id` still owns among `candidates`, except those in `wanted`. */
  private dropKeys(id: string, candidates: string[], wanted: Set<string>): void {
    for (const key of candidates) {
      if (!wanted.has(key) && this.keys.get(key) === id) this.deleteIn(this.keys, key);
    }
  }

  getPointer(id: string): PointerRow | undefined {
    const row = this.pointers.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putPointer(row: PointerRow): void {
    this.mutate(() => {
      const stored = keep(row);
      this.setIn(this.pointers, row.id, stored);
      this.record({ kind: "put", store: "pointers", value: stored }, true);
    });
  }

  pointersTo(target: string): string[] {
    const ids: string[] = [];
    for (const row of this.pointers.values()) if (row.target === target) ids.push(row.id);
    return ids;
  }

  getKeyOwner(key: string): string | undefined {
    return this.keys.get(key);
  }

  getStore(id: string): StoreRow | undefined {
    const row = this.stores.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  putStore(row: StoreRow): void {
    this.mutate(() => {
      const stored = keep(row);
      this.setIn(this.stores, row.id, stored);
      this.record({ kind: "put", store: "stores", value: stored }, true);
    });
  }

  listStores(): StoreRow[] {
    return [...this.stores.values()];
  }

  listAdds(): AddRow[] {
    return [...this.adds.values()];
  }
  listItems(): ItemRow[] {
    return [...this.items.values()];
  }
  listPointers(): PointerRow[] {
    return [...this.pointers.values()];
  }
  listPurchases(): PurchaseRow[] {
    return [...this.purchases.values()];
  }

  putPurchase(row: PurchaseRow): void {
    this.mutate(() => {
      const stored = keep(row);
      this.setIn(this.purchases, row.id, stored);
      this.record({ kind: "put", store: "purchases", value: stored }, true);
    });
  }

  clearRows(): void {
    this.mutate(() => {
      const before = {
        adds: this.adds,
        items: this.items,
        pointers: this.pointers,
        purchases: this.purchases,
        stores: this.stores,
        keys: this.keys,
      };
      this.adds = new Map();
      this.items = new Map();
      this.pointers = new Map();
      this.purchases = new Map();
      this.stores = new Map();
      this.keys = new Map();
      this.journal.push(() => {
        this.adds = before.adds;
        this.items = before.items;
        this.pointers = before.pointers;
        this.purchases = before.purchases;
        this.stores = before.stores;
        this.keys = before.keys;
      });
      for (const store of ["adds", "items", "pointers", "purchases", "stores"] as const) {
        this.record({ kind: "clear", store }, true);
      }
    });
  }

  // ---------------------------------------------------------------- household

  getHouseholdId(): string {
    return this.householdId;
  }

  /** Counts every bind and rebind made in this tab: an answer to a request made before one is stale. */
  householdGeneration = 0;

  /**
   * First binding: the phone learned its household while unbound. Everything it holds is kept; the
   * operations made while unbound are stamped with the household and go to it.
   */
  bindHousehold(id: string): void {
    this.mutate(() => {
      const previous = this.householdId;
      const before = this.queue;
      this.householdGeneration += 1;
      this.householdId = id;
      this.queue = before.map((entry) =>
        entry.householdId === "" ? { ...entry, householdId: id } : entry,
      );
      this.journal.push(() => {
        this.householdId = previous;
        this.queue = before;
      });
      // On disk EVERY record without a household is stamped, including ones another tab queued
      // that this tab has not read: they cannot be left hidden for ever.
      this.record({ kind: "stamp-unbound", householdId: id }, true);
      this.record({ kind: "meta", key: "householdId", value: id }, true);
    });
  }

  /**
   * The phone learned it belongs to ANOTHER household than the one its data came from. Everything
   * of the old household goes in one transaction: rows, the queue, notices, epoch and cursor. The
   * device identity and the clock stay (stamps must keep rising on this device).
   */
  resetForHousehold(id: string): void {
    this.mutate(() => {
      this.clearRows();
      const queue = this.queue;
      const marks = this.marks;
      this.queue = [];
      this.marks = new Map();
      this.journal.push(() => {
        this.queue = queue;
        this.marks = marks;
      });
      this.record({ kind: "clear", store: "queue" }, true);
      this.record({ kind: "clear", store: "marks" }, true);
      this.setEpoch("");
      this.setCursor(0);
      this.setInitialised(false);
      this.setStatus("ok");
      const previous = this.householdId;
      this.householdId = id;
      this.householdGeneration += 1;
      this.journal.push(() => {
        this.householdId = previous;
      });
      this.record({ kind: "meta", key: "householdId", value: id }, true);
    });
  }

  // ---------------------------------------------------------------- scalars

  getEpoch(): string {
    return this.epoch;
  }
  setEpoch(epoch: string): void {
    this.setScalar(
      "epoch",
      () => this.epoch,
      (v) => {
        this.epoch = v;
      },
      epoch,
      Object.is,
    );
  }
  getCursor(): number {
    return this.cursor;
  }
  setCursor(cursor: number): void {
    this.setScalar(
      "cursor",
      () => this.cursor,
      (v) => {
        this.cursor = v;
      },
      cursor,
      Object.is,
    );
  }
  isInitialised(): boolean {
    return this.initialised;
  }
  setInitialised(value: boolean): void {
    this.setScalar(
      "initialised",
      () => this.initialised,
      (v) => {
        this.initialised = v;
      },
      value,
      Object.is,
    );
  }
  getClock(): ClockState {
    return { ...this.clock };
  }
  setClock(clock: ClockState): void {
    this.setScalar(
      "clock",
      () => this.clock,
      (v) => {
        this.clock = v;
      },
      { ms: clock.ms, counter: clock.counter },
      (a, b) => a.ms === b.ms && a.counter === b.counter,
    );
  }
  getStatus(): SyncStatus {
    return this.status;
  }
  setStatus(status: SyncStatus): void {
    this.setScalar(
      "status",
      () => this.status,
      (v) => {
        this.status = v;
      },
      status,
      Object.is,
    );
  }

  // ---------------------------------------------------------------- queue and marks

  /**
   * The operations that may be sent: those made under the household the phone is bound to now. The
   * rest cannot be sent, shown or answered; a rebinding deletes them (`resetForHousehold`).
   */
  getQueue(): Op[] {
    return this.queue
      .filter((entry) => entry.householdId === this.householdId)
      .map((entry) => structuredClone(entry.op));
  }

  enqueue(op: Op): void {
    this.mutate(() => {
      this.enqueued += 1;
      const stored = keep(op);
      const key = `${op.stamp}|${String(this.enqueued).padStart(9, "0")}|${op.id}`;
      const householdId = this.householdId;
      const before = this.queue;
      this.queue = [...before, { key, op: stored, householdId }];
      this.journal.push(() => {
        this.queue = before;
      });
      this.record({ kind: "put", store: "queue", value: { key, op: stored, householdId } }, true);
    });
  }

  removeFromQueue(opIds: string[]): void {
    this.mutate(() => {
      const gone = new Set(opIds);
      const removed = this.queue.filter((entry) => gone.has(entry.op.id));
      if (removed.length === 0) return;
      const before = this.queue;
      this.queue = before.filter((entry) => !gone.has(entry.op.id));
      this.journal.push(() => {
        this.queue = before;
      });
      for (const entry of removed) {
        this.record({ kind: "delete", store: "queue", key: entry.key }, true);
      }
    });
  }

  getMarks(): Mark[] {
    return [...this.marks.values()].map((mark) => structuredClone(mark));
  }

  putMark(mark: Mark): void {
    this.mutate(() => {
      const stored = keep(mark);
      this.setIn(this.marks, mark.opId, stored);
      this.record({ kind: "put", store: "marks", value: stored }, true);
    });
  }

  removeMark(opId: string): void {
    this.mutate(() => {
      if (!this.marks.has(opId)) return;
      this.deleteIn(this.marks, opId);
      this.record({ kind: "delete", store: "marks", key: opId }, true);
    });
  }
}
