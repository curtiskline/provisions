// IndexedDB, raw: opening, schema, versioning, one read of everything and one atomic write.
// No wrapper library; a few promise helpers over the platform API.
//
// Schema version 3 (the IndexedDB database version IS the stored schema version; it is also
// written to the "meta" store so a mismatch is visible in the data):
//   adds, items, pointers, purchases, stores, marks
//                                             keyPath "id" / "opId" (marks); `stores` came in
//                                             version 2 (store rows, see shared/stores.ts)
//   queue                                     keyPath "key": `${stamp}|${seq}|${opId}` so the
//                                             queue reads back in the order it was made; each
//                                             record also holds the household it was made under
//   meta                                      out-of-line keys: schemaVersion, deviceId, epoch,
//                                             cursor, initialised, clock, status, householdId
//                                             ("" until the phone learns its household; version 3)
// There are no indexes: the key index is derived in memory from the item rows.
//
// Nothing in this file deletes a database except `deleteDatabase`, which only the store's
// explicit destroy() calls.

import type { Mark } from "../../shared/client-merge.ts";
import { FIRST_HOUSEHOLD_ID } from "../../shared/household-rules.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "../../shared/model.ts";
import type { Op } from "../../shared/ops.ts";

export const DB_NAME = "provisions";
export const SCHEMA_VERSION = 3;

export type StoreName =
  "adds" | "items" | "pointers" | "purchases" | "stores" | "queue" | "marks" | "meta";
export type MetaKey =
  | "schemaVersion"
  | "deviceId"
  | "epoch"
  | "cursor"
  | "initialised"
  | "clock"
  | "status"
  | "householdId";

const KEY_PATHS: Record<Exclude<StoreName, "meta">, string> = {
  adds: "id",
  items: "id",
  pointers: "id",
  purchases: "id",
  stores: "id",
  queue: "key",
  marks: "opId",
};
const ALL_STORES: StoreName[] = [...(Object.keys(KEY_PATHS) as StoreName[]), "meta"];
/** The object stores version 1 created. Version 1 is frozen: new ones go in their own step. */
const VERSION_1_STORES: StoreName[] = ["adds", "items", "pointers", "purchases", "queue", "marks"];

/** A queued operation as stored. `key` orders the queue. */
export interface QueueRecord {
  key: string;
  op: Op;
  /** The household the operation was made under; "" while the phone was not yet bound. */
  householdId: string;
}

/** One change to disk. A transaction's writes go to disk together or not at all. */
export type Write =
  | { kind: "put"; store: Exclude<StoreName, "meta">; value: unknown }
  | { kind: "delete"; store: Exclude<StoreName, "meta">; key: string }
  | { kind: "clear"; store: Exclude<StoreName, "meta"> }
  /** Stamp EVERY queue record on disk that has no household yet (not only those this tab knows). */
  | { kind: "stamp-unbound"; householdId: string }
  | { kind: "meta"; key: MetaKey; value: unknown };

/** Everything the phone keeps, as read from disk. */
export interface DiskSnapshot {
  adds: AddRow[];
  items: ItemRow[];
  pointers: PointerRow[];
  purchases: PurchaseRow[];
  stores: StoreRow[];
  queue: QueueRecord[];
  marks: Mark[];
  meta: Partial<Record<MetaKey, unknown>>;
}

export type StoreErrorCode =
  | "not-open"
  | "open-failed"
  | "newer-schema"
  | "commit-failed"
  /** A commit was refused because another tab rebound the database to another household. */
  | "household-changed"
  | "closed"
  | "invalid";

/** Typed error with a short code. The message never carries item names, notes or operations. */
export class StoreError extends Error {
  readonly code: StoreErrorCode;
  /** True when the store could not re-read the disk after a failed commit. */
  reloadFailed = false;
  constructor(code: StoreErrorCode, options?: { cause?: unknown; message?: string }) {
    super(
      options?.message ?? code,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "StoreError";
    this.code = code;
  }
}

/** What the store needs from the disk. Tests wrap it to fail or observe commits. */
export interface Disk {
  readAll(): Promise<DiskSnapshot>;
  /**
   * All writes in ONE readwrite transaction with strict durability; rejects if it aborts. With
   * `household`, the transaction first checks that the database still belongs to that household
   * (another tab may have rebound it since this tab read it) and aborts, writing nothing, if not.
   */
  commit(writes: readonly Write[], household?: string): Promise<void>;
  /** Read the device ID, or store `candidate` if there is none yet (one transaction); returns the ID. */
  ensureDeviceId(candidate: string): Promise<string>;
  close(): void;
}

export interface OpenHandlers {
  /** Another tab wants to upgrade or delete the database: close the connection. */
  onVersionChange(): void;
  /** The browser closed the connection (for example, storage was cleared). */
  onClose(): void;
}

export type OpenDisk = (name: string, handlers: OpenHandlers) => Promise<Disk>;

// ---------------------------------------------------------------- promise helpers

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });
}

// ---------------------------------------------------------------- opening

/** Create the stores for a database that is new, or step an older one forward. Never removes data. */
function upgrade(db: IDBDatabase, oldVersion: number, tx: IDBTransaction): void {
  if (oldVersion < 1) {
    for (const name of VERSION_1_STORES) {
      db.createObjectStore(name, { keyPath: KEY_PATHS[name as Exclude<StoreName, "meta">] });
    }
    db.createObjectStore("meta");
  }
  // Version 2: store rows. Only adds an object store; every row and the queue stay as they are.
  if (oldVersion < 2) db.createObjectStore("stores", { keyPath: KEY_PATHS.stores });
  // Version 3: the phone is bound to a household. A database that holds an epoch or any queued
  // operation is stamped with the first household (the only object such data can have come from);
  // an empty one stays unbound ("") and binds when the phone first learns its household. Rows and
  // the queue keep their places; the queue records gain a household.
  if (oldVersion >= 1 && oldVersion < 3) stampExistingData(tx);
  // Later versions add steps here, each guarded by `oldVersion < n`, and only ever add.

  // After every step, whatever the starting point: the stored version always follows the database
  // version, so a step added above cannot forget it.
  tx.objectStore("meta").put(SCHEMA_VERSION, "schemaVersion");
}

/** The version 3 step for a database that existed before it: see `upgrade`. */
function stampExistingData(tx: IDBTransaction): void {
  const queue = tx.objectStore("queue");
  const meta = tx.objectStore("meta");
  const records = queue.getAll();
  const epoch = meta.get("epoch");
  let pending = 2;
  const finish = () => {
    pending -= 1;
    if (pending > 0) return;
    const held =
      (records.result as unknown[]).length > 0 ||
      (typeof epoch.result === "string" && epoch.result !== "");
    // Before households there was one object, named FIRST_HOUSEHOLD_ID: the only place held data can
    // have come from. No guessing by address.
    const householdId = held ? FIRST_HOUSEHOLD_ID : "";
    for (const record of records.result as Array<Record<string, unknown>>) {
      queue.put({ ...record, householdId });
    }
    meta.put(householdId, "householdId");
  };
  records.onsuccess = finish;
  epoch.onsuccess = finish;
}

function openRequest(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(name, SCHEMA_VERSION);
    } catch (error) {
      reject(new StoreError("open-failed", { cause: error }));
      return;
    }
    req.onupgradeneeded = (event) => {
      const tx = req.transaction;
      if (tx === null) return;
      try {
        upgrade(req.result, event.oldVersion, tx);
      } catch (error) {
        tx.abort();
        reject(new StoreError("open-failed", { cause: error }));
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      const error = req.error;
      // The database on disk is at a higher version than this code: leave it alone.
      if (error?.name === "VersionError") reject(new StoreError("newer-schema", { cause: error }));
      else reject(new StoreError("open-failed", { cause: error }));
    };
    // `blocked` (another tab holds an older version open during an upgrade) just means wait.
  });
}

async function readSnapshot(db: IDBDatabase): Promise<DiskSnapshot> {
  const tx = db.transaction(ALL_STORES, "readonly");
  const done = transactionDone(tx);
  const get = (name: StoreName) => request(tx.objectStore(name).getAll());
  const metaStore = tx.objectStore("meta");
  const [adds, items, pointers, purchases, stores, queue, marks, metaKeys, metaValues] =
    await Promise.all([
      get("adds"),
      get("items"),
      get("pointers"),
      get("purchases"),
      get("stores"),
      get("queue"),
      get("marks"),
      request(metaStore.getAllKeys()),
      request(metaStore.getAll()),
    ]);
  await done;
  const meta: Partial<Record<MetaKey, unknown>> = {};
  (metaKeys as string[]).forEach((key, index) => {
    meta[key as MetaKey] = (metaValues as unknown[])[index];
  });
  return {
    adds: adds as AddRow[],
    items: items as ItemRow[],
    pointers: pointers as PointerRow[],
    purchases: purchases as PurchaseRow[],
    stores: stores as StoreRow[],
    queue: queue as QueueRecord[],
    marks: marks as Mark[],
    meta,
  };
}

/** Is clock `a` ahead of clock `b`? (Anything that is not a clock loses.) */
function clockAhead(a: unknown, b: unknown): boolean {
  const ok = (v: unknown): v is { ms: number; counter: number } =>
    typeof v === "object" &&
    v !== null &&
    typeof (v as { ms?: unknown }).ms === "number" &&
    typeof (v as { counter?: unknown }).counter === "number";
  if (!ok(a)) return false;
  if (!ok(b)) return true;
  return a.ms > b.ms || (a.ms === b.ms && a.counter > b.counter);
}

function applyWrite(tx: IDBTransaction, write: Write): void {
  switch (write.kind) {
    case "put":
      tx.objectStore(write.store).put(write.value);
      break;
    case "delete":
      tx.objectStore(write.store).delete(write.key);
      break;
    case "clear":
      tx.objectStore(write.store).clear();
      break;
    case "stamp-unbound": {
      const queue = tx.objectStore("queue");
      const all = queue.getAll();
      all.onsuccess = () => {
        for (const record of all.result as Array<Record<string, unknown>>) {
          if (record.householdId === undefined || record.householdId === "") {
            queue.put({ ...record, householdId: write.householdId });
          }
        }
      };
      break;
    }
    case "meta":
      if (write.key === "clock") {
        // Another tab may have moved the clock on since this one read it: the stored clock never
        // goes backwards. Read and write inside this same transaction, so nothing can slip between.
        const meta = tx.objectStore("meta");
        const read = meta.get("clock");
        read.onsuccess = () => {
          meta.put(clockAhead(read.result, write.value) ? read.result : write.value, "clock");
        };
      } else {
        tx.objectStore("meta").put(write.value, write.key);
      }
      break;
  }
}

async function commitWrites(
  db: IDBDatabase,
  writes: readonly Write[],
  household?: string,
): Promise<void> {
  if (writes.length === 0) return;
  const names = new Set(
    writes.map((write) =>
      write.kind === "meta" ? "meta" : write.kind === "stamp-unbound" ? "queue" : write.store,
    ),
  );
  if (household !== undefined) names.add("meta");
  const tx = db.transaction([...names], "readwrite", { durability: "strict" });
  const done = transactionDone(tx);
  let moved = false;
  try {
    if (household !== undefined) {
      // Read in the same transaction as the writes, so nothing can slip between: if another tab
      // rebound the database since this tab read it, none of these writes may land.
      const stored = tx.objectStore("meta").get("householdId");
      stored.onsuccess = () => {
        const current = typeof stored.result === "string" ? stored.result : "";
        if (current !== household) {
          moved = true;
          tx.abort();
        }
      };
    }
    for (const write of writes) applyWrite(tx, write);
  } catch (error) {
    // A write the database refused: nothing of this transaction may land.
    try {
      tx.abort();
    } catch {
      // already finished
    }
    await done.catch(() => undefined);
    throw error;
  }
  try {
    await done;
  } catch (error) {
    if (moved) throw new StoreError("household-changed", { cause: error });
    throw error;
  }
}

async function ensureDevice(db: IDBDatabase, candidate: string): Promise<string> {
  const tx = db.transaction("meta", "readwrite", { durability: "strict" });
  const done = transactionDone(tx);
  const store = tx.objectStore("meta");
  const existing = await request(store.get("deviceId"));
  if (typeof existing === "string" && existing !== "") {
    await done;
    return existing;
  }
  store.put(candidate, "deviceId");
  await done;
  return candidate;
}

/**
 * Open (creating or stepping forward) the database. Rejects with StoreError "newer-schema" when the
 * database was written by newer code, or "open-failed". Neither touches or deletes anything.
 */
export const openDisk: OpenDisk = async (name, handlers) => {
  const db = await openRequest(name);
  db.onversionchange = () => handlers.onVersionChange();
  db.onclose = () => handlers.onClose();
  return {
    readAll: () => readSnapshot(db),
    commit: (writes, household) => commitWrites(db, writes, household),
    ensureDeviceId: (candidate) => ensureDevice(db, candidate),
    close: () => db.close(),
  };
};

/** The ONLY deletion of a database. Waits (without giving up) while other tabs close their connections. */
export function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error("delete failed"));
  });
}
