// The phone's local store: a ClientState over IndexedDB, the cached view every screen reads, and
// the actions screens call.
//
// All state lives in memory after load. ClientState is synchronous, IndexedDB is not, so:
//  - a `transaction` runs against memory and records its writes; if it throws, memory is restored
//    exactly and nothing is persisted; if it succeeds, the writes go to disk as ONE IndexedDB
//    transaction, strictly in the order the transactions ran (a serial promise chain). A commit
//    that fails stops the chain, so disk is always the state after some prefix of the transactions.
//  - a failed commit puts the store in the error state (actions refused), re-reads memory from disk
//    so memory never claims what disk does not have, and tells subscribers. Nothing is deleted.
//  - `destroy()` is the only thing that deletes the database.

import {
  buildView,
  type ClientState,
  type HouseholdChange,
  learnHousehold,
  type Mark,
  type SyncStatus,
  type View,
} from "../../shared/client-merge.ts";
import { issueStamp } from "../../shared/clock.ts";
import { resolveItem } from "../../shared/items.ts";
import { jsonBytes, MAX_LIVE_STORES, MAX_OPERATION_BYTES } from "../../shared/limits.ts";
import { MAX_NOTE_LENGTH, matchKey, validateLengths } from "../../shared/normalize.ts";
import { MAX_IDS_PER_OP, type Op, type OpBase, type OpType } from "../../shared/ops.ts";
import { parseEntry } from "../../shared/parse-entry.ts";
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";
import {
  builtinStore,
  cleanStoreName,
  DEFAULT_STORE_ID,
  type GroupedLines,
  groupByStore,
  type LiveStore,
  liveStores,
  storeIdOf,
  storeNameKey,
} from "../../shared/stores.ts";
import { replaceControlCharacters } from "../../shared/value-rules.ts";
import {
  type CheckedLine,
  type GridEntry,
  gridView,
  type ListLine,
  listView,
  type OpenLine,
  type SearchView,
  searchView,
  type ViewInput,
  type ViewTime,
} from "../../shared/views.ts";
import {
  DB_NAME,
  type Disk,
  type DiskSnapshot,
  deleteDatabase,
  type OpenDisk,
  openDisk,
  SCHEMA_VERSION,
  StoreError,
  type Write,
} from "./db.ts";
import { type DeviceClock, localDateAt, randomId, systemClock, viewTimeOf } from "./device.ts";
import { JournaledState } from "./memory.ts";

export { StoreError } from "./db.ts";

/** "opening": not open yet, or opening; "loading": open but the first pull is not complete. */
export type Phase = "opening" | "loading" | "ready" | "error";

export interface StoreOptions {
  /** Database name. Default "provisions". */
  name?: string;
  /** Device time and time zone. Default: the real ones. */
  clock?: DeviceClock;
  /** Source of random IDs. Default crypto.randomUUID. */
  newId?: () => string;
  /** How to open the disk. Default: IndexedDB. Tests wrap it to fail or watch commits. */
  openDisk?: OpenDisk;
}

/** What a screen shows for an operation the server did not apply, resolved from the operation. */
export interface MarkNotice {
  mark: Mark;
  opType: OpType;
  /**
   * The item the operation was about, by name (null when no local row names it any more):
   * add: the typed name the operation carries, else the item its ID resolves to;
   * edit, check, remove: the item of the first of its adds that is still held;
   * uncheck: the same, over its targets;
   * rename: the item's current name; combine: the source's name; dont-suggest: the item's name;
   * set-store: the item's name; the store operations name no item.
   */
  itemName: string | null;
  /**
   * The store the operation was about, by its name now: set-store: the store asked for;
   * store-add: the name it asked for; store-rename and store-remove: the store's name now (a
   * removed built-in store keeps its built-in name). Null when no store of that ID is known.
   */
  storeName: string | null;
  /**
   * "store-name-taken" on a store this phone added: the items still filed under the refused store
   * (they read as the default store), which "Move them" can move to the store that holds the name.
   */
  movableItemIds: string[];
  /** "store-name-taken": the store that holds the name is live now (so items can be moved to it). */
  ownerStoreLive: boolean;
  /** rename: the name that was asked for; combine: the target's name. */
  requestedName: string | null;
  /** "not-applied" only: the name of the item (or, for a store name, the store) that already holds the name. */
  ownerName: string | null;
}

/** One value per change, for useSyncExternalStore: same object until something changes. */
export interface StoreSnapshot {
  /** Bumps on every change, including phase and status. */
  version: number;
  /**
   * Bumps only when rows, the queue or the marks change (what `getView()` depends on), and only
   * once that change is on disk: a screen that re-reads the store when this moves never shows
   * something a reload would lose.
   */
  dataVersion: number;
  phase: Phase;
  error: StoreError | null;
  status: SyncStatus;
  /** True once a complete first pull has happened. False with phase "loading" is NOT an empty list. */
  initialised: boolean;
  queueLength: number;
  marks: MarkNotice[];
}

export interface ActionResult {
  /** The operations this action queued, in order. */
  opIds: string[];
  /** Resolves when they are on disk; rejects if a commit failed. */
  persisted: Promise<void>;
}

export type AddTextResult =
  | ({
      kind: "added";
      itemId: string;
      /** The name to show: the existing item's, or the parsed name of the new one. */
      name: string;
      /** True when no local item matched and a new item was proposed. */
      isNew: boolean;
      note: string;
      addId: string;
    } & ActionResult)
  | { kind: "empty" }
  | { kind: "invalid"; field: "name" | "note"; max: number };

export interface LineOptions {
  note?: string;
  urgent?: boolean;
}

type WithoutBase<T> = T extends unknown ? Omit<T, keyof OpBase> : never;
type OpFields = WithoutBase<Op>;

const noop = () => undefined;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Room kept in an operation for everything but the list: its ID, device, stamp and the rest come to
 * about 250 bytes, and a little more is kept in hand.
 */
const OP_ENVELOPE_BYTES = 1024;

/**
 * Split un-check targets into groups whose operation stays under the server's size limit.
 * Each target names an add and the checks to cancel (about 100 bytes with one check), so the
 * count limit alone would allow about 20 KB; the size is measured instead.
 */
function chunksByBytes<T>(items: readonly T[]): T[][] {
  const budget = MAX_OPERATION_BYTES - OP_ENVELOPE_BYTES;
  const out: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = jsonBytes(item) + 1;
    if (current.length > 0 && (current.length >= MAX_IDS_PER_OP || bytes + size > budget)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export class LocalStore extends JournaledState implements ClientState {
  private readonly name: string;
  private readonly deviceClock: DeviceClock;
  private readonly newId: () => string;
  private readonly openDiskFn: OpenDisk;

  private disk: Disk | null = null;
  private openState: "closed" | "opening" | "open" = "closed";
  private error: StoreError | null = null;
  private opening: Promise<Phase> | null = null;

  /** Resolves when everything committed so far is on disk; rejected once a commit has failed. */
  private tail: Promise<void> = Promise.resolve();
  private recovery: Promise<void> = Promise.resolve();

  private version = 0;
  /** Counts every change to rows, queue or marks in memory (the view cache's key). */
  private dataVersion = 0;
  /** The `dataVersion` whose changes have all reached disk: what the snapshot publishes. */
  private shownVersion = 0;
  private snapshotCache: StoreSnapshot | null = null;
  private liveCache: { view: View; live: LiveStore[] } | null = null;
  private viewCache: { dataVersion: number; view: View; input: ViewInput } | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(options: StoreOptions = {}) {
    super();
    this.name = options.name ?? DB_NAME;
    this.deviceClock = options.clock ?? systemClock;
    this.newId = options.newId ?? randomId;
    this.openDiskFn = options.openDisk ?? openDisk;
    this.loadEmpty();
  }

  // ---------------------------------------------------------------- lifecycle

  get phase(): Phase {
    if (this.error !== null) return "error";
    if (this.openState !== "open") return "opening";
    return this.isInitialised() ? "ready" : "loading";
  }

  /**
   * Open the database and read everything into memory in one read transaction. Resolves with the
   * resulting phase and never rejects: a failure to open, or a database newer than this code, is
   * the "error" phase and nothing is written or deleted. Calling it again retries (or reopens after
   * the connection was closed).
   */
  open(): Promise<Phase> {
    if (this.opening === null) {
      this.opening = this.doOpen().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  private async doOpen(): Promise<Phase> {
    await this.tail.catch(noop);
    await this.recovery;
    this.disk?.close();
    this.disk = null;
    this.error = null;
    this.openState = "opening";
    this.emit();
    let disk: Disk | null = null;
    try {
      disk = await this.openDiskFn(this.name, {
        onVersionChange: () => this.closeForOtherTab(disk),
        onClose: () => this.closeForOtherTab(disk),
      });
      const snapshot = await disk.readAll();
      if (
        typeof snapshot.meta.schemaVersion === "number" &&
        snapshot.meta.schemaVersion > SCHEMA_VERSION
      ) {
        throw new StoreError("newer-schema");
      }
      const deviceId = await disk.ensureDeviceId(this.newId());
      this.loadSnapshot(snapshot, deviceId);
      this.disk = disk;
      this.openState = "open";
      this.tail = Promise.resolve();
      this.dataVersion += 1;
      this.shownVersion = this.dataVersion;
    } catch (error) {
      disk?.close();
      this.openState = "closed";
      this.error =
        error instanceof StoreError ? error : new StoreError("open-failed", { cause: error });
    }
    this.emit();
    return this.phase;
  }

  /** Another tab wants to upgrade or delete the database (or the browser dropped it): let go. */
  private closeForOtherTab(disk: Disk | null): void {
    if (disk === null) return;
    if (disk !== this.disk) {
      disk.close();
      return;
    }
    if (this.error === null) {
      this.error = new StoreError("closed");
      this.emit();
    }
    // Commits already queued still run (they were accepted); then the connection closes.
    void this.tail.catch(noop).then(() => disk.close());
  }

  /** Let go of the connection (after pending commits). Keeps all data on disk; reopen with open(). */
  async close(): Promise<void> {
    if (this.error === null) this.error = new StoreError("closed");
    await this.tail.catch(noop);
    await this.recovery;
    this.disk?.close();
    this.disk = null;
    this.openState = "closed";
    this.emit();
  }

  /**
   * Identifies the last commit queued so far: it changes whenever another commit is queued. A
   * caller that waits for `whenPersisted()` compares it before and after, and waits again if it moved.
   */
  commitTail(): Promise<void> {
    return this.tail;
  }

  /**
   * Resolves when nothing is queued any more: waits again for any commit queued while it waited.
   * Rejects if a commit failed.
   */
  async whenSettled(): Promise<void> {
    for (;;) {
      const tail = this.tail;
      await this.whenPersisted();
      if (this.tail === tail) return;
    }
  }

  /** Resolves when everything written so far is on disk. Rejects if a commit failed. */
  async whenPersisted(): Promise<void> {
    try {
      await this.tail;
    } finally {
      await this.recovery;
    }
  }

  /**
   * Replace memory with what is on disk (another tab changed it). Waits for this tab's own
   * commits first, and retries if more were made while reading.
   */
  async reloadFromDisk(): Promise<void> {
    for (;;) {
      this.assertOpen();
      const disk = this.disk as Disk;
      const tail = this.tail;
      await this.whenPersisted();
      if (this.tail !== tail) continue;
      const snapshot = await disk.readAll();
      if (this.tail !== tail) continue;
      this.replaceFromDisk(snapshot);
      return;
    }
  }

  /**
   * Make the phone's household `householdId` (the session or the server named it). A phone that was
   * unbound binds and keeps everything; one bound to another household starts from nothing, in one
   * transaction. Before that, memory is read from disk again, so a tab that finds another tab already
   * rebound the database just takes that over and wipes nothing. Resolves when it is on disk.
   */
  async learnHousehold(householdId: string): Promise<HouseholdChange> {
    this.assertOpen();
    await this.readHouseholdFromDisk(householdId);
    const change = learnHousehold(this, householdId);
    if (change !== "same") await this.whenPersisted();
    // A first binding stamped, on disk, operations another tab queued while unbound: read them in.
    if (change === "bound") await this.reloadFromDisk();
    return change;
  }

  /** Before anything is deleted for `householdId`: re-read disk if memory holds another household's data. */
  async readHouseholdFromDisk(householdId: string): Promise<void> {
    // Whenever memory differs from what was learned (an unbound one included): another tab may have
    // bound or rebound the disk, or queued work that memory has not read.
    if (this.getHouseholdId() !== householdId) await this.reloadFromDisk();
  }

  private replaceFromDisk(snapshot: DiskSnapshot): void {
    this.loadSnapshot(snapshot, this.getDeviceId(), true);
    this.dataVersion += 1;
    this.shownVersion = this.dataVersion;
    this.emit();
  }

  /**
   * Sign-out: close the connection and delete the database. The ONLY deletion. Pending commits are
   * let go first. Memory is cleared whether or not the delete succeeds. Reopen with open().
   */
  async destroy(): Promise<void> {
    this.error = new StoreError("closed");
    this.emit();
    await this.tail.catch(noop);
    await this.recovery;
    this.disk?.close();
    this.disk = null;
    this.openState = "closed";
    this.loadEmpty();
    this.dataVersion += 1;
    this.shownVersion = this.dataVersion;
    this.tail = Promise.resolve();
    this.emit();
    await deleteDatabase(this.name);
  }

  // ---------------------------------------------------------------- guards

  private assertOpen(): void {
    if (this.error !== null) throw this.error;
    if (this.openState !== "open") throw new StoreError("not-open");
  }

  protected assertWritable(): void {
    this.assertOpen();
  }

  // ---------------------------------------------------------------- commits

  protected onCommitted(writes: Write[], dataTouched: boolean, household: string): void {
    if (dataTouched) this.dataVersion += 1;
    const version = this.dataVersion;
    const disk = this.disk as Disk;
    this.tail = this.tail.then(async () => {
      try {
        // Disk must still belong to the household these writes were made under: another tab may
        // have rebound the database meanwhile, and nothing of the old household may land in it.
        await disk.commit(writes, household);
      } catch (cause) {
        // Another tab rebound the database: this tab's work was made for a household that is not the
        // disk's. It is dropped, and memory shows what the disk now holds. Not a storage failure.
        if (cause instanceof StoreError && cause.code === "household-changed") {
          // First binding made in another tab while this one was still unbound: the action is
          // this person's and belongs to the household the disk now holds, so it is kept.
          if (household === "" && (await this.reapplyUnderBound(disk, writes))) return;
          await this.reloadAfterHouseholdMoved(disk);
          return;
        }
        throw this.commitFailed(cause);
      }
      // On disk: now the screens may show it (a reload would show the same).
      if (version > this.shownVersion) {
        this.shownVersion = version;
        this.emit();
      }
    });
    // Handled here so a caller that never awaits it cannot cause an unhandled rejection.
    this.tail.catch(noop);
    this.emit();
  }

  /**
   * Write `writes` again under the household another tab bound the disk to, queue records stamped
   * with it, then show what is on disk. False (nothing written) if the disk is not bound, the writes
   * are not a plain user action, or the disk moved again.
   */
  private async reapplyUnderBound(disk: Disk, writes: Write[]): Promise<boolean> {
    try {
      const bound = (await disk.readAll()).meta.householdId;
      if (typeof bound !== "string" || bound === "") return false;
      const plain = writes.every(
        (write) =>
          write.kind !== "clear" &&
          write.kind !== "stamp-unbound" &&
          (write.kind !== "meta" || write.key === "clock"),
      );
      if (!plain) return false;
      const stamped = writes.map((write) =>
        write.kind === "put" && write.store === "queue"
          ? {
              ...write,
              value: { ...(write.value as object), householdId: bound } as typeof write.value,
            }
          : write,
      );
      try {
        await disk.commit(stamped, bound);
      } catch (cause) {
        if (cause instanceof StoreError && cause.code === "household-changed") return false;
        throw cause;
      }
      await this.reloadAfterHouseholdMoved(disk);
      return true;
    } catch (cause) {
      throw this.commitFailed(cause);
    }
  }

  private async reloadAfterHouseholdMoved(disk: Disk): Promise<void> {
    try {
      this.loadSnapshot(await disk.readAll(), this.getDeviceId(), true);
    } catch (cause) {
      throw this.commitFailed(cause);
    }
    this.dataVersion += 1;
    this.shownVersion = this.dataVersion;
    this.emit();
  }

  /** A commit did not land: stop accepting actions and make memory match disk again. */
  private commitFailed(cause: unknown): StoreError {
    if (this.error?.code === "commit-failed") return this.error;
    const error = new StoreError("commit-failed", { cause });
    this.error = error;
    this.emit();
    const disk = this.disk;
    this.recovery = (async () => {
      try {
        if (disk === null) throw new Error("no connection");
        this.loadSnapshot(await disk.readAll(), this.getDeviceId());
      } catch {
        error.reloadFailed = true;
      }
      this.dataVersion += 1;
      this.shownVersion = this.dataVersion;
      this.emit();
    })();
    return error;
  }

  // ---------------------------------------------------------------- subscription

  /** For useSyncExternalStore: stable between changes. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** For useSyncExternalStore: the same object until something changes. */
  getSnapshot = (): StoreSnapshot => {
    if (this.snapshotCache === null) {
      const marks = this.getMarks();
      this.snapshotCache = {
        version: this.version,
        dataVersion: this.shownVersion,
        phase: this.phase,
        error: this.error,
        status: this.getStatus(),
        initialised: this.isInitialised(),
        queueLength: this.getQueue().length,
        marks: marks.map((mark) => this.describeMark(mark)),
      };
    }
    return this.snapshotCache;
  };

  private emit(): void {
    this.version += 1;
    this.snapshotCache = null;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // one bad listener must not stop the others
      }
    }
  }

  // ---------------------------------------------------------------- the view

  /** Server rows with the queue replayed. Rebuilt only when rows, queue or marks change. */
  getView(): View {
    return this.currentView().view;
  }

  /** The view's rows in the shape the view functions take; cached with the view. */
  getViewInput(): ViewInput {
    return this.currentView().input;
  }

  private currentView(): { view: View; input: ViewInput } {
    // Inside a transaction the rows are in flux: never read the cache there (a second action of the
    // same transaction must see the first one's writes) and never cache what is built there.
    if (
      this.inTransaction() ||
      this.viewCache === null ||
      this.viewCache.dataVersion !== this.dataVersion
    ) {
      const view = buildView(this);
      const built = { dataVersion: this.dataVersion, view, input: view.input() };
      if (!this.inTransaction()) this.viewCache = built;
      return built;
    }
    return this.viewCache;
  }

  /**
   * The stores the household has, default first. The same array until the view is rebuilt, so a
   * screen can hold it without recomputing on every render.
   */
  getLiveStores(): readonly LiveStore[] {
    const { view } = this.currentView();
    if (this.liveCache?.view === view) return this.liveCache.live;
    const live = liveStores(view.store.listStores());
    if (!this.inTransaction()) this.liveCache = { view, live };
    return live;
  }

  /** The ID of the store an item is in now (the default store when it has none that is live). */
  storeIdOfItem(itemId: string): string {
    return storeIdOf(resolveItem(this.getView().store, itemId), this.getLiveStores());
  }

  /** The list's lines split into one section per store, from the rows the cached view holds. */
  groupLines(lines: readonly ListLine[]): GroupedLines {
    const { view, input } = this.currentView();
    return groupByStore(lines, input.items, view.store.listStores());
  }

  /** "Now" and the UTC offset, from the injectable clock. */
  viewTime(): ViewTime {
    return viewTimeOf(this.deviceClock);
  }

  getList(): ListLine[] {
    return listView(this.getViewInput(), this.viewTime());
  }

  getGrid(frozenOrder?: readonly string[]): GridEntry[] {
    return gridView(this.getViewInput(), this.viewTime(), frozenOrder);
  }

  search(query: string, limit?: number): SearchView {
    return searchView(this.getViewInput(), this.viewTime(), query, limit);
  }

  /** Resolve what a mark is about, for the "could not be saved" list. */
  describeMark(mark: Mark): MarkNotice {
    const store = this.getView().store;
    const nameOf = (id: string) => resolveItem(store, id)?.name ?? null;
    const nameOfAdds = (ids: readonly string[]) => {
      for (const id of ids) {
        const add = store.getAdd(id);
        if (add !== undefined) return nameOf(add.itemId);
      }
      return null;
    };
    const op = mark.op;
    const live = this.getLiveStores();
    const storeNameOf = (id: string) =>
      live.find((entry) => entry.id === id)?.name ?? builtinStore(id)?.name ?? null;
    let itemName: string | null = null;
    let requestedName: string | null = null;
    let storeName: string | null = null;
    switch (op.type) {
      case "add":
        itemName = op.name ?? nameOf(op.itemId);
        break;
      case "edit":
      case "check":
      case "remove":
        itemName = nameOfAdds(op.addIds);
        break;
      case "uncheck":
        itemName = nameOfAdds(op.targets.map((target) => target.addId));
        break;
      case "rename":
        itemName = nameOf(op.itemId);
        requestedName = op.name;
        break;
      case "combine":
        itemName = nameOf(op.sourceId);
        requestedName = nameOf(op.targetId);
        break;
      case "dont-suggest":
        itemName = nameOf(op.itemId);
        break;
      case "set-store":
        itemName = nameOf(op.itemId);
        storeName = storeNameOf(op.storeId);
        break;
      case "store-add":
        storeName = op.name;
        requestedName = op.name;
        break;
      case "store-rename":
        storeName = storeNameOf(op.storeId);
        requestedName = op.name;
        break;
      case "store-remove":
        storeName = storeNameOf(op.storeId);
        break;
    }
    let ownerName: string | null = null;
    let movableItemIds: string[] = [];
    let ownerStoreLive = false;
    if (mark.outcome === "not-applied") {
      if ("ownerItemId" in mark) ownerName = nameOf(mark.ownerItemId);
      else if (mark.reason === "store-name-taken") {
        ownerName = storeNameOf(mark.ownerStoreId);
        ownerStoreLive = live.some((entry) => entry.id === mark.ownerStoreId);
        if (op.type === "store-add") {
          movableItemIds = store
            .listItems()
            .filter((item) => item.storeId === op.storeId)
            .map((item) => item.id);
        }
      }
    }
    return {
      mark,
      opType: op.type,
      itemName,
      storeName,
      movableItemIds,
      ownerStoreLive,
      requestedName,
      ownerName,
    };
  }

  // ---------------------------------------------------------------- actions

  /** Queue operations made by `build`, all in one transaction. */
  private act<T extends object>(build: (issue: (fields: OpFields) => Op) => T): T & ActionResult {
    this.assertWritable();
    const now = this.deviceClock.now();
    const opIds: string[] = [];
    const extra = this.transaction(() => {
      const issue = (fields: OpFields): Op => {
        const deviceId = this.getDeviceId();
        const issued = issueStamp(this.getClock(), now, deviceId);
        this.setClock(issued.state);
        const op = {
          id: this.newId(),
          deviceId,
          stamp: issued.stamp,
          deviceTime: now,
          protocol: PROTOCOL_VERSION,
          ...fields,
        } as Op;
        this.enqueue(op);
        opIds.push(op.id);
        return op;
      };
      return build(issue);
    });
    return { ...extra, opIds, persisted: this.tail };
  }

  private invalid(): never {
    throw new StoreError("invalid");
  }

  private checkNote(note: string): void {
    if (note.length > MAX_NOTE_LENGTH) this.invalid();
  }

  /** Put an existing item on the list. */
  addItem(itemId: string, options: LineOptions = {}): ActionResult & { addId: string } {
    this.assertWritable();
    const note = options.note ?? "";
    this.checkNote(note);
    if (resolveItem(this.getView().store, itemId) === undefined) this.invalid();
    return this.act((issue) => {
      const addId = this.newId();
      issue({ type: "add", addId, itemId, note, urgent: options.urgent ?? false });
      return { addId };
    });
  }

  /**
   * Typed text: if a form of it matches an item here (singular or plural, with or without a leading
   * quantity), add that item with the parsed note; otherwise propose a new item under a fresh ID,
   * filed under `storeId` when one is given.
   */
  addText(text: string, options: { urgent?: boolean; storeId?: string } = {}): AddTextResult {
    this.assertWritable();
    const store = this.getView().store;
    const parsed = parseEntry(text, (key) => store.getKeyOwner(key) !== undefined);
    if (parsed === null) return { kind: "empty" };
    const lengths = validateLengths(parsed.name, parsed.note);
    if (!lengths.ok) return { kind: "invalid", field: lengths.field, max: lengths.max };
    const owner = store.getKeyOwner(parsed.key);
    const shown = owner === undefined ? undefined : store.getItem(owner)?.name;
    const itemId = owner ?? this.newId();
    const result = this.act((issue) => {
      const addId = this.newId();
      issue({
        type: "add",
        addId,
        itemId,
        ...(owner === undefined ? { name: parsed.name } : {}),
        note: parsed.note,
        urgent: options.urgent ?? false,
        // Only a new item takes a store; a known one keeps the store it has.
        ...(owner === undefined && options.storeId !== undefined
          ? { storeId: options.storeId }
          : {}),
      });
      return { addId };
    });
    return {
      kind: "added",
      itemId,
      name: shown ?? parsed.name,
      isNew: owner === undefined,
      note: parsed.note,
      ...result,
    };
  }

  private requireOpen(line: { kind: string }): void {
    this.assertWritable();
    if (line.kind !== "open") this.invalid();
  }

  /** Check off an open line: the adds it shows, dated by the device-local date. */
  checkLine(line: OpenLine): ActionResult {
    this.requireOpen(line);
    return this.act((issue) => {
      const now = this.deviceClock.now();
      const date = localDateAt(now, this.deviceClock.utcOffsetMinutes(now));
      for (const addIds of chunks(line.addIds, MAX_IDS_PER_OP)) {
        issue({ type: "check", addIds, date });
      }
      return {};
    });
  }

  /** Un-check a checked line: exactly the checks the line showed. */
  uncheckLine(line: CheckedLine): ActionResult {
    this.assertWritable();
    if (line.kind !== "checked") this.invalid();
    return this.act((issue) => {
      for (const targets of chunksByBytes(line.checks)) {
        issue({ type: "uncheck", targets: targets.map((t) => ({ ...t, checks: [...t.checks] })) });
      }
      return {};
    });
  }

  /** Set the note and/or urgent flag on the adds an open line shows. */
  editLine(line: OpenLine, changes: LineOptions): ActionResult {
    this.requireOpen(line);
    if (changes.note === undefined && changes.urgent === undefined) this.invalid();
    if (changes.note !== undefined) this.checkNote(changes.note);
    return this.act((issue) => {
      for (const addIds of chunks(line.addIds, MAX_IDS_PER_OP)) {
        issue({
          type: "edit",
          addIds,
          ...(changes.note === undefined ? {} : { note: changes.note }),
          ...(changes.urgent === undefined ? {} : { urgent: changes.urgent }),
        });
      }
      return {};
    });
  }

  /** Remove an open line: a removal of the adds it shows. */
  removeLine(line: OpenLine): ActionResult {
    this.requireOpen(line);
    return this.act((issue) => {
      for (const addIds of chunks(line.addIds, MAX_IDS_PER_OP)) issue({ type: "remove", addIds });
      return {};
    });
  }

  /**
   * "Change the name" on a line is not an operation: remove the adds shown, then add the typed
   * item with the line's note and urgent flag (a quantity typed with the new name replaces the
   * note). One transaction, so both land together or neither does.
   */
  replaceLineItem(line: OpenLine, text: string): AddTextResult {
    this.requireOpen(line);
    this.assertWritable();
    const store = this.getView().store;
    const parsed = parseEntry(text, (key) => store.getKeyOwner(key) !== undefined);
    if (parsed === null) return { kind: "empty" };
    const note = parsed.note !== "" ? parsed.note : line.note;
    const lengths = validateLengths(parsed.name, note);
    if (!lengths.ok) return { kind: "invalid", field: lengths.field, max: lengths.max };
    const owner = store.getKeyOwner(parsed.key);
    const shown = owner === undefined ? undefined : store.getItem(owner)?.name;
    const itemId = owner ?? this.newId();
    const result = this.act((issue) => {
      for (const addIds of chunks(line.addIds, MAX_IDS_PER_OP)) issue({ type: "remove", addIds });
      const addId = this.newId();
      issue({
        type: "add",
        addId,
        itemId,
        ...(owner === undefined ? { name: parsed.name } : {}),
        note,
        urgent: line.urgent,
      });
      return { addId };
    });
    return {
      kind: "added",
      itemId,
      name: shown ?? parsed.name,
      isNew: owner === undefined,
      note,
      ...result,
    };
  }

  /** Change an item's shown name. A name already taken is answered by the server (a mark). */
  renameItem(itemId: string, name: string): ActionResult {
    this.assertWritable();
    const clean = replaceControlCharacters(name).replace(/\s+/g, " ").trim();
    if (!validateLengths(clean).ok || matchKey(clean) === "") this.invalid();
    return this.act((issue) => {
      issue({ type: "rename", itemId, name: clean });
      return {};
    });
  }

  /** Combine `sourceId` into `targetId`, which survives with its name. */
  combineItems(sourceId: string, targetId: string): ActionResult {
    this.assertWritable();
    if (sourceId === targetId) this.invalid();
    return this.act((issue) => {
      issue({ type: "combine", sourceId, targetId });
      return {};
    });
  }

  /** Set or clear "don't suggest". */
  setDontSuggest(itemId: string, value: boolean): ActionResult {
    return this.act((issue) => {
      issue({ type: "dont-suggest", itemId, value });
      return {};
    });
  }

  /** Set the store an item is bought from. */
  setItemStore(itemId: string, storeId: string): ActionResult {
    this.assertWritable();
    if (resolveItem(this.getView().store, itemId) === undefined) this.invalid();
    return this.act((issue) => {
      issue({ type: "set-store", itemId, storeId });
      return {};
    });
  }

  /**
   * Add a store under a new ID, returned so a caller can use it at once; with `itemId`, the item is
   * put in it in the same transaction. A name that is not a name, or one a live store has, or
   * another store past the limit is refused here, and nothing is queued (the screens say why first).
   */
  addStore(name: string, options: { itemId?: string } = {}): ActionResult & { storeId: string } {
    this.assertWritable();
    const clean = cleanStoreName(name);
    const live = this.getLiveStores();
    if (
      clean === null ||
      live.length >= MAX_LIVE_STORES ||
      live.some((entry) => entry.nameKey === storeNameKey(clean))
    ) {
      this.invalid();
    }
    if (
      options.itemId !== undefined &&
      resolveItem(this.getView().store, options.itemId) === undefined
    ) {
      this.invalid();
    }
    const storeId = this.newId();
    const itemId = options.itemId;
    return this.act((issue) => {
      issue({ type: "store-add", storeId, name: clean });
      if (itemId !== undefined) issue({ type: "set-store", itemId, storeId });
      return { storeId };
    });
  }

  /** Change a store's name. A name another store has is refused here; the server may still refuse. */
  renameStore(storeId: string, name: string): ActionResult {
    this.assertWritable();
    const clean = cleanStoreName(name);
    const key = clean === null ? "" : storeNameKey(clean);
    const live = this.getLiveStores();
    if (
      clean === null ||
      !live.some((entry) => entry.id === storeId) ||
      live.some((entry) => entry.id !== storeId && entry.nameKey === key)
    ) {
      this.invalid();
    }
    return this.act((issue) => {
      issue({ type: "store-rename", storeId, name: clean });
      return {};
    });
  }

  /** Remove a store. Its items read as the default store at once. The default store stays. */
  removeStore(storeId: string): ActionResult {
    this.assertWritable();
    if (
      storeId === DEFAULT_STORE_ID ||
      !this.getLiveStores().some((entry) => entry.id === storeId)
    ) {
      this.invalid();
    }
    return this.act((issue) => {
      issue({ type: "store-remove", storeId });
      return {};
    });
  }

  /**
   * For a refused "store-name-taken" store-add: put each item still filed under the refused store
   * into the store that holds the name, and drop the notice. One transaction. Read at the moment of
   * the tap, so an item moved elsewhere since is left alone, and nothing left to move just drops the
   * notice. Throws `invalid` when the notice is gone or the owning store is not live any more.
   */
  moveItemsToOwnerStore(opId: string): ActionResult {
    this.assertWritable();
    const mark = this.getMarks().find((entry) => entry.opId === opId);
    if (
      mark === undefined ||
      mark.outcome !== "not-applied" ||
      !("reason" in mark) ||
      mark.reason !== "store-name-taken" ||
      mark.op.type !== "store-add"
    ) {
      this.invalid();
    }
    const ownerStoreId = mark.ownerStoreId;
    const refusedId = mark.op.storeId;
    if (!this.getLiveStores().some((entry) => entry.id === ownerStoreId)) this.invalid();
    return this.act((issue) => {
      for (const item of this.getView().store.listItems()) {
        if (item.storeId === refusedId) {
          issue({ type: "set-store", itemId: item.id, storeId: ownerStoreId });
        }
      }
      this.removeMark(opId);
      return {};
    });
  }

  /** Dismiss a "could not be saved" or "name taken" notice. Not an operation. */
  dismissMark(opId: string): ActionResult {
    this.assertWritable();
    this.removeMark(opId);
    return { opIds: [], persisted: this.tail };
  }
}
