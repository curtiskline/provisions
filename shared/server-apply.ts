// "Apply a batch": the server half of a sync round, as a pure function over a
// small synchronous store interface. The Durable Object implements ServerStore
// over SQLite (`transaction` is `transactionSync`); tests use an in-memory one.
// No clock and no randomness in here: the time is passed in.
//
// Per operation, in the order the phone sent them:
//  1. Its ID is already in the log: answer "already-applied" with the outcome
//     logged the first time. Nothing is reduced again. This is what makes
//     re-delivery safe, because the reducer alone is not idempotent for a
//     rename that was not applied and for a rename of an item combined away.
//  2. It breaks a limit, fails validation or makes the reducer throw: it is
//     quarantined. The log entry is written (without the content when it was
//     too large) and the batch goes on.
//  3. Otherwise its stamp is clamped, it is reduced, and the row changes, their
//     sequence numbers and the log entry are ONE atomic step (`transaction`).
//     An error from the store itself is never turned into a quarantine: it
//     propagates, the step rolls back, and the phone's retry applies the
//     operation.
//
// The pull page is built AFTER the batch, so it reflects the operations just
// applied and one round trip converges (the one exception: a catch-up of more
// than a page, where the phone's own newest rows arrive on the last page).

import { clampStamp, formatStamp } from "./clock.ts";
import {
  MAX_CLOCK_AHEAD_MS,
  operationLimitProblem,
  pageSizeFor,
  requestLimitRefusal,
} from "./limits.ts";
import type { PurchaseRow } from "./model.ts";
import type { Op } from "./ops.ts";
import {
  MIN_SUPPORTED_PROTOCOL,
  type OpOutcome,
  PROTOCOL_VERSION,
  type QuarantineCode,
  type StoredOutcome,
  type SyncRequest,
  type SyncResponse,
  type WireRow,
  type WireTable,
} from "./protocol.ts";
import { applyOp, InvalidOperationError } from "./reducer.ts";
import type { ApplyResult } from "./result.ts";
import type { Store } from "./store.ts";

export type ObjectState = "empty" | "importing" | "ready";

export interface LogEntry {
  opId: string;
  deviceId: string;
  /** The raw operation as received, or null when it was too large to keep. */
  op: Op | null;
  /** Position in the sequence: the last row the operation wrote, or a fresh number when it wrote none. */
  sequence: number;
  outcome: StoredOutcome;
}

export interface ChangedRow {
  sequence: number;
  row: WireRow;
}

/**
 * The reducer's Store plus what the server needs. Every row write takes the
 * next sequence number: strictly increasing, never reused for a committed
 * write, and owned by the store so it survives a wipe or restore.
 */
export interface ServerStore extends Store {
  getState(): ObjectState;
  getEpoch(): string;

  getLogEntry(opId: string): LogEntry | undefined;
  /** Throws for an operation ID that is already logged: an entry is never overwritten. */
  appendLog(entry: LogEntry): void;

  /** Take the next sequence number. */
  nextSequence(): number;
  /** Imported purchases are written by the import, then recorded like any row. */
  putPurchase(row: PurchaseRow): void;
  /**
   * Record that row (table, id) changed at `sequence`. A row has ONE entry:
   * recording it again moves it to the later sequence. Recording a "pointer"
   * change for an ID also drops that ID's "item" entry, so the index never
   * returns an item row for an ID that has become a pointer.
   */
  recordRowChange(table: WireTable, id: string, sequence: number): void;
  /** Up to `limit` rows whose entry is after `afterSequence`, in sequence order, as they are stored now. */
  readChanges(afterSequence: number, limit: number): ChangedRow[];

  /** Atomic: if `fn` throws, nothing it wrote (rows, entries, log, sequence) remains. Returns what `fn` returns. */
  transaction<T>(fn: () => T): T;
}

export interface ApplyContext {
  /** Server wall time, ms. */
  now: number;
  /** Raw body length when the caller knows it (the Worker checks it before parsing). */
  bodyBytes?: number;
}

/** The stamp the server hands out for its own clock. */
export function serverStampAt(now: number): string {
  return formatStamp(now, 0, "server");
}

/** Thrown inside a transaction to roll it back and quarantine the operation. */
class Rejected extends Error {
  code: QuarantineCode;
  constructor(code: QuarantineCode) {
    super(code);
    this.code = code;
  }
}

/** A Store that remembers whether one of its own methods threw, so store failures are not blamed on the operation. */
function watched(store: Store): { store: Store; failed: () => boolean } {
  let failed = false;
  const guard = <T>(call: () => T): T => {
    try {
      return call();
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  return {
    failed: () => failed,
    store: {
      getAdd: (id) => guard(() => store.getAdd(id)),
      putAdd: (row) => guard(() => store.putAdd(row)),
      getItem: (id) => guard(() => store.getItem(id)),
      putItem: (row) => guard(() => store.putItem(row)),
      removeItem: (id) => guard(() => store.removeItem(id)),
      getPointer: (id) => guard(() => store.getPointer(id)),
      putPointer: (row) => guard(() => store.putPointer(row)),
      pointersTo: (target) => guard(() => store.pointersTo(target)),
      getKeyOwner: (key) => guard(() => store.getKeyOwner(key)),
      getStore: (id) => guard(() => store.getStore(id)),
      putStore: (row) => guard(() => store.putStore(row)),
      listStores: () => guard(() => store.listStores()),
    },
  };
}

function storedOutcome(result: ApplyResult): StoredOutcome {
  if (result.outcome === "not-applied") {
    switch (result.reason) {
      case "name-taken":
        return { status: "not-applied", reason: result.reason, ownerItemId: result.ownerItemId };
      case "store-name-taken":
        return { status: "not-applied", reason: result.reason, ownerStoreId: result.ownerStoreId };
      case "store-limit":
        return { status: "not-applied", reason: result.reason, limit: result.limit };
    }
  }
  return { status: "applied" };
}

function opIdOf(op: unknown): string {
  const id = (op as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : "";
}

function quarantine(
  store: ServerStore,
  deviceId: string,
  op: Op | null,
  opId: string,
  code: QuarantineCode,
): OpOutcome {
  const outcome: StoredOutcome = { status: "quarantined", code };
  const kept = op;
  store.transaction(() => {
    store.appendLog({ opId, deviceId, op: kept, sequence: store.nextSequence(), outcome });
  });
  return { opId, ...outcome };
}

function applyOne(
  store: ServerStore,
  deviceId: string,
  op: Op,
  now: number,
  position: number,
): OpOutcome {
  const opId = opIdOf(op);
  // An operation with no usable ID cannot be logged or answered by ID.
  if (opId === "") return { opId, status: "quarantined", code: "invalid" };

  const prior = store.getLogEntry(opId);
  if (prior !== undefined) return { opId, status: "already-applied", original: prior.outcome };

  let problem: QuarantineCode | null;
  try {
    problem = operationLimitProblem(op);
  } catch {
    // Not JSON-serialisable, so it cannot be logged either.
    return quarantine(store, deviceId, null, opId, "invalid");
  }
  // A too-large operation is logged WITHOUT its content.
  if (problem !== null) {
    return quarantine(store, deviceId, problem === "too-large" ? null : op, opId, problem);
  }

  try {
    const outcome = store.transaction((): StoredOutcome => {
      const { store: guarded, failed } = watched(store);
      let result: ApplyResult;
      try {
        // Clamp BEFORE reducing, so a phone with a fast clock cannot win every
        // conflict. Identity of checks is the operation ID, so it survives this.
        const stamp =
          typeof op.stamp === "string"
            ? clampStamp(op.stamp, now, MAX_CLOCK_AHEAD_MS, position)
            : op.stamp;
        result = applyOp(guarded, { ...op, stamp });
      } catch (error) {
        if (failed()) throw error;
        throw new Rejected(error instanceof InvalidOperationError ? "invalid" : "failed");
      }
      let last = 0;
      const seen = new Set<string>();
      for (const ref of result.changed) {
        const key = `${ref.table}:${ref.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        last = store.nextSequence();
        store.recordRowChange(ref.table, ref.id, last);
      }
      const logged = storedOutcome(result);
      store.appendLog({
        opId,
        deviceId,
        op,
        sequence: last > 0 ? last : store.nextSequence(),
        outcome: logged,
      });
      return logged;
    });
    return { opId, ...outcome };
  } catch (error) {
    if (error instanceof Rejected) return quarantine(store, deviceId, op, opId, error.code);
    throw error;
  }
}

/** The answer when the object cannot serve a sync. Nothing is applied. */
export function notReady(state: ObjectState): SyncResponse | null {
  return state === "ready" ? null : { kind: "server-problem", reason: state };
}

/**
 * Serve one sync request: refuse it (applying nothing) or apply its operations
 * and return outcomes plus a page of rows. Store failures propagate; the phone
 * treats them as offline and retries.
 */
export function applySync(
  store: ServerStore,
  request: SyncRequest,
  context: ApplyContext,
): SyncResponse {
  if (request.protocol < MIN_SUPPORTED_PROTOCOL) {
    return { kind: "update-required", minProtocol: MIN_SUPPORTED_PROTOCOL };
  }
  // A newer phone talking to an older server (a rolled-back or half-finished
  // deploy): it may send operations this server cannot reduce, and an answer
  // of "invalid" would make the phone drop them for good. Apply and log
  // nothing; "server-problem" makes the phone keep its queue and retry.
  if (request.protocol > PROTOCOL_VERSION) {
    return { kind: "server-problem", reason: "unavailable" };
  }
  const notReadyResponse = notReady(store.getState());
  if (notReadyResponse !== null) return notReadyResponse;
  const refusal = requestLimitRefusal({
    ...(context.bodyBytes === undefined ? {} : { bodyBytes: context.bodyBytes }),
    operationCount: request.operations.length,
  });
  if (refusal !== null) return refusal;
  const epoch = store.getEpoch();
  if (request.epoch !== epoch) return { kind: "epoch-changed", epoch };

  const outcomes = request.operations.map((op, position) =>
    applyOne(store, request.deviceId, op, context.now, position),
  );

  const pageSize = pageSizeFor(request.pageSize);
  const found = store.readChanges(request.cursor, pageSize + 1);
  const more = found.length > pageSize;
  const page = more ? found.slice(0, pageSize) : found;
  const last = page[page.length - 1];
  return {
    kind: "ok",
    epoch,
    baseCursor: request.cursor,
    outcomes,
    rows: page.map((entry) => entry.row),
    cursor: last === undefined ? request.cursor : last.sequence,
    more,
    serverStamp: serverStampAt(context.now),
  };
}
