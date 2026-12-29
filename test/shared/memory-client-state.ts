import type { ClientState, Mark, SyncStatus } from "../../shared/client-merge.ts";
import { type ClockState, INITIAL_CLOCK } from "../../shared/clock.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "../../shared/model.ts";
import type { Op } from "../../shared/ops.ts";
import { MemoryStore, type Snapshot } from "./memory-store.ts";

interface QueuedOp {
  op: Op;
  householdId: string;
}

interface Captured {
  householdId: string;
  rows: Snapshot;
  purchases: PurchaseRow[];
  cursor: number;
  epoch: string;
  initialised: boolean;
  clock: ClockState;
  queue: QueuedOp[];
  marks: Mark[];
  status: SyncStatus;
}

export interface ClientSnapshot extends Snapshot {
  purchases: PurchaseRow[];
}

/** In-memory ClientState for tests. Stores copies, like the real adapters must. */
export class MemoryClientState implements ClientState {
  private rows = new MemoryStore();
  private purchases = new Map<string, PurchaseRow>();
  private householdId = "";
  private cursor = 0;
  private epoch = "";
  private initialised = false;
  private clock: ClockState = INITIAL_CLOCK;
  private queue: QueuedOp[] = [];
  private marks = new Map<string, Mark>();
  private status: SyncStatus = "ok";

  getAdd(id: string): AddRow | undefined {
    return this.rows.getAdd(id);
  }
  putAdd(row: AddRow): void {
    this.rows.putAdd(row);
  }
  getItem(id: string): ItemRow | undefined {
    return this.rows.getItem(id);
  }
  putItem(row: ItemRow): void {
    this.rows.putItem(row);
  }
  removeItem(id: string): void {
    this.rows.removeItem(id);
  }
  getPointer(id: string): PointerRow | undefined {
    return this.rows.getPointer(id);
  }
  putPointer(row: PointerRow): void {
    this.rows.putPointer(row);
  }
  pointersTo(target: string): string[] {
    return this.rows.pointersTo(target);
  }
  getKeyOwner(key: string): string | undefined {
    return this.rows.getKeyOwner(key);
  }
  getStore(id: string): StoreRow | undefined {
    return this.rows.getStore(id);
  }
  putStore(row: StoreRow): void {
    this.rows.putStore(row);
  }
  listStores(): StoreRow[] {
    return this.rows.listStores();
  }
  listAdds(): AddRow[] {
    return this.rows.snapshot().adds;
  }
  listItems(): ItemRow[] {
    return this.rows.snapshot().items;
  }
  listPointers(): PointerRow[] {
    return this.rows.snapshot().pointers;
  }
  listPurchases(): PurchaseRow[] {
    return structuredClone([...this.purchases.values()]);
  }
  putPurchase(row: PurchaseRow): void {
    this.purchases.set(row.id, structuredClone(row));
  }
  clearRows(): void {
    this.rows.restore({ adds: [], items: [], pointers: [], stores: [], keys: [] });
    this.purchases = new Map();
  }

  getEpoch(): string {
    return this.epoch;
  }
  setEpoch(epoch: string): void {
    this.epoch = epoch;
  }
  getCursor(): number {
    return this.cursor;
  }
  setCursor(cursor: number): void {
    this.cursor = cursor;
  }
  isInitialised(): boolean {
    return this.initialised;
  }
  setInitialised(value: boolean): void {
    this.initialised = value;
  }
  getClock(): ClockState {
    return this.clock;
  }
  setClock(clock: ClockState): void {
    this.clock = { ...clock };
  }

  getHouseholdId(): string {
    return this.householdId;
  }
  bindHousehold(id: string): void {
    this.householdId = id;
    this.queue = this.queue.map((entry) =>
      entry.householdId === "" ? { ...entry, householdId: id } : entry,
    );
  }
  resetForHousehold(id: string): void {
    this.clearRows();
    this.queue = [];
    this.marks = new Map();
    this.epoch = "";
    this.cursor = 0;
    this.initialised = false;
    this.status = "ok";
    this.householdId = id;
  }

  getQueue(): Op[] {
    return structuredClone(
      this.queue.filter((entry) => entry.householdId === this.householdId).map((entry) => entry.op),
    );
  }
  enqueue(op: Op): void {
    this.queue.push({ op: structuredClone(op), householdId: this.householdId });
  }
  removeFromQueue(opIds: string[]): void {
    const gone = new Set(opIds);
    this.queue = this.queue.filter((entry) => !gone.has(entry.op.id));
  }

  getMarks(): Mark[] {
    return structuredClone([...this.marks.values()]);
  }
  putMark(mark: Mark): void {
    this.marks.set(mark.opId, structuredClone(mark));
  }
  removeMark(opId: string): void {
    this.marks.delete(opId);
  }

  getStatus(): SyncStatus {
    return this.status;
  }
  setStatus(status: SyncStatus): void {
    this.status = status;
  }

  transaction<T>(fn: () => T): T {
    const before = this.capture();
    try {
      return fn();
    } catch (error) {
      this.rollback(before);
      throw error;
    }
  }

  private capture(): Captured {
    return {
      householdId: this.householdId,
      rows: this.rows.snapshot(),
      purchases: this.listPurchases(),
      cursor: this.cursor,
      epoch: this.epoch,
      initialised: this.initialised,
      clock: { ...this.clock },
      queue: structuredClone(this.queue),
      marks: this.getMarks(),
      status: this.status,
    };
  }

  private rollback(before: Captured): void {
    this.householdId = before.householdId;
    this.rows.restore(before.rows);
    this.purchases = new Map(before.purchases.map((row) => [row.id, row]));
    this.cursor = before.cursor;
    this.epoch = before.epoch;
    this.initialised = before.initialised;
    this.clock = before.clock;
    this.queue = before.queue;
    this.marks = new Map(before.marks.map((mark) => [mark.opId, mark]));
    this.status = before.status;
  }

  /** The server rows in a canonical order, for comparing with the server's. */
  snapshot(): ClientSnapshot {
    return {
      ...this.rows.snapshot(),
      purchases: this.listPurchases().sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
  }
}
