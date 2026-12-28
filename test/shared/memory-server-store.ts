import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "../../shared/model.ts";
import type { WireRow, WireTable } from "../../shared/protocol.ts";
import type { ChangedRow, LogEntry, ObjectState, ServerStore } from "../../shared/server-apply.ts";
import { MemoryStore, type Snapshot } from "./memory-store.ts";

interface Captured {
  rows: Snapshot;
  purchases: PurchaseRow[];
  changes: [string, { sequence: number; table: WireTable; id: string }][];
  log: LogEntry[];
  sequence: number;
}

export interface ServerSnapshot extends Snapshot {
  purchases: PurchaseRow[];
}

/** In-memory ServerStore for tests, with a hook to fail the log write. */
export class MemoryServerStore implements ServerStore {
  readonly rows = new MemoryStore();
  state: ObjectState = "ready";
  epoch = "epoch-1";
  /** Called inside appendLog before it writes; throw from it to fail an atomic step. */
  beforeAppendLog: ((entry: LogEntry) => void) | undefined;
  private purchases = new Map<string, PurchaseRow>();
  private changes = new Map<string, { sequence: number; table: WireTable; id: string }>();
  private log = new Map<string, LogEntry>();
  private sequence = 0;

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

  getState(): ObjectState {
    return this.state;
  }
  getEpoch(): string {
    return this.epoch;
  }

  getLogEntry(opId: string): LogEntry | undefined {
    const entry = this.log.get(opId);
    return entry === undefined ? undefined : structuredClone(entry);
  }
  appendLog(entry: LogEntry): void {
    this.beforeAppendLog?.(entry);
    if (this.log.has(entry.opId)) throw new Error("operation already logged");
    this.log.set(entry.opId, structuredClone(entry));
  }

  nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }
  putPurchase(row: PurchaseRow): void {
    this.purchases.set(row.id, structuredClone(row));
  }
  recordRowChange(table: WireTable, id: string, sequence: number): void {
    if (table === "pointer") this.changes.delete(`item:${id}`);
    this.changes.set(`${table}:${id}`, { sequence, table, id });
  }
  readChanges(afterSequence: number, limit: number): ChangedRow[] {
    const found = [...this.changes.values()]
      .filter((entry) => entry.sequence > afterSequence)
      .sort((a, b) => a.sequence - b.sequence)
      .slice(0, limit);
    return found.map((entry) => ({ sequence: entry.sequence, row: this.wireRow(entry) }));
  }

  private wireRow(entry: { table: WireTable; id: string }): WireRow {
    const missing = () => new Error(`no ${entry.table} row ${entry.id} for a recorded change`);
    switch (entry.table) {
      case "add":
        return { table: "add", row: this.rows.getAdd(entry.id) ?? fail(missing()) };
      case "item":
        return { table: "item", row: this.rows.getItem(entry.id) ?? fail(missing()) };
      case "pointer":
        return { table: "pointer", row: this.rows.getPointer(entry.id) ?? fail(missing()) };
      case "purchase":
        return {
          table: "purchase",
          row: structuredClone(this.purchases.get(entry.id) ?? fail(missing())),
        };
      case "store":
        return { table: "store", row: this.rows.getStore(entry.id) ?? fail(missing()) };
    }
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
      rows: this.rows.snapshot(),
      purchases: structuredClone([...this.purchases.values()]),
      changes: structuredClone([...this.changes.entries()]),
      log: structuredClone([...this.log.values()]),
      sequence: this.sequence,
    };
  }

  private rollback(before: Captured): void {
    this.rows.restore(before.rows);
    this.purchases = new Map(before.purchases.map((row) => [row.id, row]));
    this.changes = new Map(before.changes);
    this.log = new Map(before.log.map((entry) => [entry.opId, entry]));
    this.sequence = before.sequence;
  }

  // Test-only helpers below; none are part of ServerStore.

  /** The highest sequence handed out. */
  head(): number {
    return this.sequence;
  }

  logEntries(): LogEntry[] {
    return [...this.log.values()].sort((a, b) => a.sequence - b.sequence);
  }

  /** Write an imported purchase the way the import does. */
  importPurchase(row: PurchaseRow): void {
    this.putPurchase(row);
    this.recordRowChange("purchase", row.id, this.nextSequence());
  }

  /**
   * A wipe or restore as the admin tools do it: every household row and the log
   * go, a new epoch starts, and the sequence carries on from where it was.
   */
  wipe(newEpoch: string): void {
    this.rows.restore({ adds: [], items: [], pointers: [], stores: [], keys: [] });
    this.purchases = new Map();
    this.changes = new Map();
    this.log = new Map();
    this.epoch = newEpoch;
  }

  snapshot(): ServerSnapshot {
    return {
      ...this.rows.snapshot(),
      purchases: [...this.purchases.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
  }
}

function fail(error: Error): never {
  throw error;
}
