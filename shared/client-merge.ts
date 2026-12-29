// The phone's half of a sync round, as pure functions over a small synchronous
// state interface. The app implements ClientState over IndexedDB (rows held in
// memory, `transaction` = one IndexedDB transaction); tests use a memory one.
//
//  - buildRequest: the next request from the state, inside the per-request limits.
//  - mergeResponse: applies a response in ONE transaction, and only if it is
//    still current (same epoch, same base cursor).
//  - buildView: the rows every screen reads: server rows with the queued
//    operations replayed on top, without touching the server rows.
//
// Replay and "applied but not yet acknowledged": a phone's request always
// carries every queued operation up to the limit, and a response is applied
// whole (rows, cursor and removal of answered operations together). So the
// rows the phone holds never include the effect of an operation that is still
// in its queue. The reducer is also safe if that ever happened (see the notes in
// client-merge.test.ts for each operation type, and the two known exceptions).

import { absorbStamp, type ClockState } from "./clock.ts";
import {
  jsonBytes,
  MAX_OPERATIONS_PER_REQUEST,
  MAX_REQUEST_BYTES,
  REQUEST_OVERHEAD_BYTES,
} from "./limits.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow } from "./model.ts";
import type { Op } from "./ops.ts";
import { type ListableStore, OverlayStore } from "./overlay-store.ts";
import {
  effectiveOutcome,
  PROTOCOL_VERSION,
  type QuarantineCode,
  type StoredOutcome,
  type SyncOk,
  type SyncRequest,
  type SyncResponse,
  type WireRow,
} from "./protocol.ts";
import { applyOp } from "./reducer.ts";
import { NOT_APPLIED_REASONS } from "./result.ts";

/** The server rows the phone holds, in memory. */
export interface ClientRows extends ListableStore {
  listPurchases(): PurchaseRow[];
  putPurchase(row: PurchaseRow): void;
  /** Drop every server row and the key index (an epoch change). The queue is not rows. */
  clearRows(): void;
}

/**
 * An operation the server did not apply, kept so the screen can say so. A refused rename names the
 * item that owns the name; a refused store name or limit (which carry a `reason`) name the store.
 * Item name-taken marks have no `reason` key because marks already stored on phones lack it, which
 * is why code tells them apart with `"ownerItemId" in mark`.
 */
export type Mark = {
  opId: string;
  op: Op;
} & (
  | { outcome: "not-applied"; ownerItemId: string }
  | { outcome: "not-applied"; reason: "store-name-taken"; ownerStoreId: string }
  | { outcome: "not-applied"; reason: "store-limit"; limit: "live" | "rows" }
  | { outcome: "quarantined"; code: QuarantineCode }
);

export type SyncStatus = "ok" | "update-required" | "server-problem";

export interface ClientState extends ClientRows {
  /** "" until the phone has met the server. */
  getEpoch(): string;
  setEpoch(epoch: string): void;
  getCursor(): number;
  setCursor(cursor: number): void;
  /** True once a first pull has reported no more rows. */
  isInitialised(): boolean;
  setInitialised(value: boolean): void;
  getClock(): ClockState;
  setClock(clock: ClockState): void;

  /**
   * The household the rows, cursor and queue belong to; "" until the phone has learned its own.
   * Never set directly: `bindHousehold` and `resetForHousehold` are the only ways it changes.
   */
  getHouseholdId(): string;
  /**
   * First binding (the id was ""): record `id`, stamp the operations made while unbound with it,
   * keep everything else.
   */
  bindHousehold(id: string): void;
  /**
   * Rebinding (the id was another one): in the caller's transaction, delete every row, the whole
   * queue and every notice, reset epoch, cursor and "initialised", and record `id`. Nothing of the
   * old household remains readable. Device identity and clock are kept.
   */
  resetForHousehold(id: string): void;

  /**
   * Operations not yet answered, oldest first. Never changed once written. Only operations made
   * under the household the phone is bound to now; none of any other is ever returned.
   */
  getQueue(): Op[];
  enqueue(op: Op): void;
  removeFromQueue(opIds: string[]): void;

  getMarks(): Mark[];
  /** One mark per operation ID: putting the same ID again replaces it. */
  putMark(mark: Mark): void;
  removeMark(opId: string): void;

  getStatus(): SyncStatus;
  setStatus(status: SyncStatus): void;

  /** Atomic: if `fn` throws, none of its writes remain. */
  transaction<T>(fn: () => T): T;
}

export interface RequestOptions {
  deviceId: string;
  pageSize?: number;
  /** Lower than the default after a "too-many-operations" answer; 0 pulls without pushing. */
  maxOperations?: number;
  maxBodyBytes?: number;
}

/** The next request: the oldest queued operations that fit the limits, and the pull cursor. */
export function buildRequest(state: ClientState, options: RequestOptions): SyncRequest {
  const maxOperations = options.maxOperations ?? MAX_OPERATIONS_PER_REQUEST;
  const budget = (options.maxBodyBytes ?? MAX_REQUEST_BYTES) - REQUEST_OVERHEAD_BYTES;
  const operations: Op[] = [];
  let bytes = 0;
  for (const op of state.getQueue()) {
    if (operations.length >= maxOperations) break;
    const size = jsonBytes(op) + 1;
    // The first operation always goes, so one big operation cannot block the queue.
    if (operations.length > 0 && bytes + size > budget) break;
    operations.push(op);
    bytes += size;
  }
  return {
    protocol: PROTOCOL_VERSION,
    epoch: state.getEpoch(),
    deviceId: options.deviceId,
    householdId: state.getHouseholdId(),
    operations,
    cursor: state.getCursor(),
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
  };
}

export type MergeResult =
  | { kind: "ok"; more: boolean; marks: Mark[]; answered: number }
  /** Not current (other epoch or cursor): nothing was changed. */
  | { kind: "stale" }
  | { kind: "epoch-changed" }
  /**
   * The server named the household this caller belongs to. `change` says what the phone did about
   * it: "bound" (it had none; everything kept), "rebound" (it held another household's data, which
   * is now gone) or "same" (it already is bound to it, so the request was out of date).
   */
  | { kind: "wrong-household"; householdId: string; change: HouseholdChange }
  | { kind: "update-required" }
  | { kind: "server-problem" }
  | { kind: "too-large"; maxBodyBytes: number }
  | { kind: "too-many-operations"; maxOperations: number };

export type HouseholdChange = "bound" | "rebound" | "same";

/**
 * The phone has learned which household its caller belongs to (from the session answer or from a
 * "wrong-household" answer). One transaction: nothing, a first binding that keeps everything, or a
 * start from nothing that deletes everything of the old household, queue included.
 */
export function learnHousehold(state: ClientState, householdId: string): HouseholdChange {
  const current = state.getHouseholdId();
  // The server never names no household; an empty id is not something to bind to.
  if (householdId === "" || current === householdId) return "same";
  return state.transaction((): HouseholdChange => {
    if (current === "") {
      state.bindHousehold(householdId);
      return "bound";
    }
    state.resetForHousehold(householdId);
    return "rebound";
  });
}

/** Put one pulled row where it belongs. A pointer row replaces any item row for its ID. */
function storeRow(state: ClientRows, wire: WireRow): void {
  switch (wire.table) {
    case "add":
      state.putAdd(wire.row);
      break;
    case "item":
      state.putItem(wire.row);
      break;
    case "pointer":
      state.removeItem(wire.row.id);
      state.putPointer(wire.row);
      break;
    case "purchase":
      state.putPurchase(wire.row);
      break;
    case "store":
      state.putStore(wire.row);
      break;
  }
}

function stampsOf(wire: WireRow): string[] {
  switch (wire.table) {
    case "add":
      return [
        wire.row.stamp,
        wire.row.noteStamp,
        wire.row.urgentStamp,
        wire.row.removedStamp ?? "",
        ...wire.row.checks.map((check) => check.stamp),
      ];
    case "item":
      return [wire.row.nameStamp, wire.row.dontSuggestStamp, wire.row.storeStamp ?? ""];
    case "store":
      return [wire.row.nameStamp, wire.row.removedStamp ?? ""];
    default:
      return [];
  }
}

/**
 * Fold the server's stamp, and the highest stamp on any pulled row, into the
 * clock, so what this phone does next orders after everything it has seen.
 * (The server clamps stamps at five minutes ahead, so a bad clock elsewhere
 * cannot drag this one far.)
 */
function absorbAll(clock: ClockState, response: SyncOk): ClockState {
  let next = absorbStamp(clock, response.serverStamp);
  let highest = "";
  for (const wire of response.rows) {
    for (const stamp of stampsOf(wire)) if (stamp > highest) highest = stamp;
  }
  if (highest !== "") next = absorbStamp(next, highest);
  return next;
}

const KNOWN_TABLES: ReadonlySet<string> = new Set(["add", "item", "pointer", "purchase", "store"]);
const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  "applied",
  "not-applied",
  "quarantined",
  "already-applied",
]);

/**
 * Whether every row and outcome is of a kind this version understands. A newer
 * server may send a new kind of row or outcome; storing or answering it as if
 * it were known would drop it for good (the cursor moves on, the operation
 * leaves the queue). One pass over the response, no allocation.
 */
function understands(response: SyncOk): boolean {
  for (const wire of response.rows) if (!KNOWN_TABLES.has(wire.table)) return false;
  for (const outcome of response.outcomes) {
    if (!KNOWN_STATUSES.has(outcome.status)) return false;
    // Look through "already-applied": what it wraps must be a status this version knows too.
    const effective = outcome.status === "already-applied" ? outcome.original : outcome;
    if (!KNOWN_STATUSES.has(effective?.status as string)) return false;
    if (effective.status === "not-applied") {
      // A newer server may give a refusal a reason this version has no word for. An outcome with
      // no reason at all is an item name-taken refusal logged before reasons existed (as on main).
      const reason = (effective as { reason?: string }).reason;
      if (reason !== undefined && !(NOT_APPLIED_REASONS as readonly string[]).includes(reason)) {
        return false;
      }
    }
  }
  return true;
}

function notAppliedMark(op: Op, outcome: Extract<StoredOutcome, { status: "not-applied" }>): Mark {
  // `reason` is read loosely: an outcome logged before reasons existed has none, and is an item
  // name-taken refusal (understands() has already refused any reason this version does not know).
  if (outcome.reason === "store-name-taken") {
    return {
      opId: op.id,
      op,
      outcome: "not-applied",
      reason: "store-name-taken",
      ownerStoreId: outcome.ownerStoreId,
    };
  }
  if (outcome.reason === "store-limit") {
    return { opId: op.id, op, outcome: "not-applied", reason: "store-limit", limit: outcome.limit };
  }
  return { opId: op.id, op, outcome: "not-applied", ownerItemId: outcome.ownerItemId };
}

function mergeOk(state: ClientState, response: SyncOk): MergeResult {
  if (response.epoch !== state.getEpoch() || response.baseCursor !== state.getCursor()) {
    return { kind: "stale" };
  }
  // Change nothing: the phone keeps its cursor and its queue, and asks for an update.
  if (!understands(response)) {
    state.setStatus("update-required");
    return { kind: "update-required" };
  }
  return state.transaction((): MergeResult => {
    for (const wire of response.rows) storeRow(state, wire);
    state.setCursor(response.cursor);
    state.setClock(absorbAll(state.getClock(), response));

    const queued = new Map(state.getQueue().map((op) => [op.id, op]));
    const answered: string[] = [];
    const marks: Mark[] = [];
    for (const outcome of response.outcomes) {
      const op = queued.get(outcome.opId);
      if (op === undefined) continue;
      answered.push(outcome.opId);
      const effective = effectiveOutcome(outcome);
      if (effective.status === "not-applied") {
        marks.push(notAppliedMark(op, effective));
      } else if (effective.status === "quarantined") {
        marks.push({ opId: op.id, op, outcome: "quarantined", code: effective.code });
      }
    }
    for (const mark of marks) state.putMark(mark);
    state.removeFromQueue(answered);
    if (!response.more) state.setInitialised(true);
    state.setStatus("ok");
    return { kind: "ok", more: response.more, marks, answered: answered.length };
  });
}

/**
 * Apply a response. Only an "ok" whose epoch and base cursor are still the
 * stored ones is applied; anything else that carries rows is ignored, so a
 * slow response can never roll the phone back. The queue is kept in every case
 * except for the operations an applied response answered.
 */
export function mergeResponse(state: ClientState, response: SyncResponse): MergeResult {
  switch (response.kind) {
    case "ok":
      return mergeOk(state, response);
    case "epoch-changed": {
      if (response.epoch === state.getEpoch()) return { kind: "stale" };
      // New data: drop what the old data left here and pull from the start. The
      // queue is kept and goes to the new data; marks are about operations, so they stay.
      state.transaction(() => {
        state.clearRows();
        state.setCursor(0);
        state.setInitialised(false);
        state.setEpoch(response.epoch);
        state.setStatus("ok");
      });
      return { kind: "epoch-changed" };
    }
    case "wrong-household": {
      // Not the epoch-changed path: that one KEEPS the queue for the new data, and this queue
      // belongs to another household.
      const change = learnHousehold(state, response.householdId);
      return { kind: "wrong-household", householdId: response.householdId, change };
    }
    case "update-required":
      state.setStatus("update-required");
      return { kind: "update-required" };
    case "server-problem":
      state.setStatus("server-problem");
      return { kind: "server-problem" };
    case "too-large":
      return { kind: "too-large", maxBodyBytes: response.maxBodyBytes };
    case "too-many-operations":
      return { kind: "too-many-operations", maxOperations: response.maxOperations };
  }
}

export interface SkippedOp {
  opId: string;
  /** What made the reducer refuse it. Never shown with content. */
  message: string;
}

/** What the screens read: server rows with the queue replayed on top. */
export interface View {
  /** Read through this (an overlay: the server rows are not changed). */
  store: OverlayStore;
  /** Queued operations the reducer refused in replay; the rest of the view still renders. */
  skipped: SkippedOp[];
  /** The rows in the shape the view functions take. */
  input(): {
    adds: AddRow[];
    items: ItemRow[];
    pointers: PointerRow[];
    importedPurchases: PurchaseRow[];
  };
}

/**
 * Server rows with the queued operations replayed in order through the same
 * reducer the server uses. An operation that makes the reducer throw is
 * skipped (and any half-written change undone) so the rest still renders.
 */
export function buildView(state: ClientState): View {
  const store = new OverlayStore(state);
  const skipped: SkippedOp[] = [];
  for (const op of state.getQueue()) {
    const saved = store.save();
    try {
      applyOp(store, op);
    } catch (error) {
      store.restore(saved);
      skipped.push({ opId: op.id, message: error instanceof Error ? error.message : "failed" });
    }
  }
  return {
    store,
    skipped,
    input: () => ({
      adds: store.listAdds(),
      items: store.listItems(),
      pointers: store.listPointers(),
      importedPurchases: state.listPurchases(),
    }),
  };
}
