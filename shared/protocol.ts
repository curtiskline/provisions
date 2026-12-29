// Wire types for one sync round, plain JSON all the way. A request carries the
// phone's queued operations and where its pull stopped; a response carries one
// outcome per operation, a page of changed rows and the next cursor.
//
// PROTOCOL_VERSION stands for everything two phones and the server must agree
// on for stored facts to mean the same thing:
//  - the shape of rows and operations (shared/model.ts, shared/ops.ts),
//  - the reducer's rules (shared/reducer.ts, shared/items.ts),
//  - the match-key rules (NORMALIZE_VERSION in shared/normalize.ts): two
//    versions that key names differently would split one item in two.
// Bump it, and raise MIN_SUPPORTED_PROTOCOL when old phones can no longer take
// part, whenever any of those change. A phone below the floor is told to update
// and keeps its queue. test/shared/server-apply.test.ts pins NORMALIZE_VERSION
// to a literal, so a normalisation change cannot ship without a deliberate
// decision here.
//
// History: version 2 changed the match-key rules (kiwi and kiwis, quiche and quiches now share a
// key). A phone on version 1 keys those names differently, so the floor went up with it, and keys
// already stored on a server are brought up to date with `rekey` (shared/rekey.ts).
//
// Version 3 added stores (shared/stores.ts): rows in a "store" table, an optional `storeId` and
// `storeStamp` on an item, four new operations and two new reasons an operation is not applied. A
// phone on version 2 could not show or keep store rows, so the floor went up with it; it is told to
// update and keeps its queue. The gate is per request: operations queued under version 2 and sent
// inside a version 3 request are applied like any other.
//
// Version 4 binds a phone to its household. Every request carries `householdId`, the household its
// local data and queue belong to, and the Worker answers "wrong-household" (applying nothing) when
// that is not the caller's own. Without it, a phone that held one household's unsent operations and
// was then signed in as a member of another would resend them there. A phone on version 3 does not
// know which household its data belongs to, so the floor went up with it; it is told to update and
// keeps its queue, which the update then stamps (src/data/db.ts, IndexedDB version 3).
//
// How versions meet:
//  - An older phone that gets a row of a kind, or an outcome of a status, it
//    does not know changes nothing, keeps its queue and asks for an update
//    (shared/client-merge.ts).
//  - An older server that gets a request from a newer phone applies nothing,
//    logs nothing and answers "server-problem", so the phone keeps its queue
//    and tries again later (shared/server-apply.ts).
//  - Adding a new kind of row, outcome or operation is therefore safe without
//    raising MIN_SUPPORTED_PROTOCOL. Changing what an EXISTING operation or row
//    means is not: both sides would apply it differently, so raise
//    MIN_SUPPORTED_PROTOCOL.

import { isHouseholdId } from "./household-rules.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "./model.ts";
import type { Op } from "./ops.ts";
import type { NotAppliedReason } from "./result.ts";

export const PROTOCOL_VERSION = 4;
/** The oldest protocol the server still serves. */
export const MIN_SUPPORTED_PROTOCOL = 4;

export type WireTable = "add" | "item" | "pointer" | "purchase" | "store";

/**
 * One stored row on the wire. A "pointer" row for ID X REPLACES any "item" row
 * held for X: X stopped being an item (it was combined away). Nothing else is
 * ever deleted.
 */
export type WireRow =
  | { table: "add"; row: AddRow }
  | { table: "item"; row: ItemRow }
  | { table: "pointer"; row: PointerRow }
  | { table: "purchase"; row: PurchaseRow }
  | { table: "store"; row: StoreRow };

export interface SyncRequest {
  protocol: number;
  /** The epoch the phone's rows and cursor belong to; "" before it has met the server. */
  epoch: string;
  deviceId: string;
  /**
   * The household the phone's rows, cursor and queue belong to; "" before the phone has learned its
   * household. The Worker compares it with the caller's own before it reaches any object.
   */
  householdId: string;
  /** Queued operations, oldest first. The server applies them in this order. */
  operations: Op[];
  /** Highest row sequence the phone already holds (0 on a first pull). */
  cursor: number;
  /** How many rows the phone would like in the page; the server keeps it in range. */
  pageSize?: number;
}

/** Why an operation was set aside. Short codes only: no content. */
export type QuarantineCode = "too-large" | "too-many-ids" | "invalid" | "failed";

/** What happened to an operation the first time the server saw it. */
export type StoredOutcome =
  | { status: "applied" }
  | ({ status: "not-applied" } & NotAppliedReason)
  | { status: "quarantined"; code: QuarantineCode };

/**
 * One outcome per operation, in request order. "already-applied" carries the
 * outcome logged the first time, so a retried rename collision still names the
 * owner and a retried quarantine is still reported.
 */
export type OpOutcome = { opId: string } & (
  | StoredOutcome
  | { status: "already-applied"; original: StoredOutcome }
);

/** The outcome that counts for an answer, looking through "already-applied". */
export function effectiveOutcome(outcome: OpOutcome): StoredOutcome {
  if (outcome.status === "already-applied") return outcome.original;
  return outcome as StoredOutcome;
}

export interface SyncOk {
  kind: "ok";
  epoch: string;
  /** The cursor the request carried. A phone applies the response only if this is still its cursor. */
  baseCursor: number;
  outcomes: OpOutcome[];
  /** Rows changed after `baseCursor`, in sequence order, at most one page. */
  rows: WireRow[];
  /** Pass this as `cursor` next time. */
  cursor: number;
  /** More rows remain after this page. */
  more: boolean;
  /** A stamp for the server's clock; phones fold it into theirs. */
  serverStamp: string;
}

export interface EpochChanged {
  kind: "epoch-changed";
  epoch: string;
}

/**
 * The request named a household that is not the caller's own (or none). Nothing was applied and no
 * object was reached. `householdId` is the caller's own: the phone binds to it, or, if it held data
 * of another household, starts over.
 */
export interface WrongHousehold {
  kind: "wrong-household";
  householdId: string;
}

export interface UpdateRequired {
  kind: "update-required";
  minProtocol: number;
}

export type ServerProblemReason = "empty" | "importing" | "unavailable";

export interface ServerProblem {
  kind: "server-problem";
  reason: ServerProblemReason;
}

export interface TooLarge {
  kind: "too-large";
  maxBodyBytes: number;
}

export interface TooManyOperations {
  kind: "too-many-operations";
  maxOperations: number;
}

/** Everything but "ok" applied nothing. */
export type SyncResponse =
  | SyncOk
  | EpochChanged
  | WrongHousehold
  | UpdateRequired
  | ServerProblem
  | TooLarge
  | TooManyOperations;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Shape check for a parsed request body: the envelope only. Each operation is
 * validated by the reducer (a bad one is quarantined, not a reason to refuse the
 * request). Null means answer 400.
 */
export function parseSyncRequest(value: unknown): SyncRequest | null {
  if (!isRecord(value)) return null;
  const { protocol, epoch, deviceId, householdId, operations, cursor, pageSize } = value;
  if (!Number.isInteger(protocol)) return null;
  if (typeof epoch !== "string" || typeof deviceId !== "string" || deviceId === "") return null;
  // Empty is a shape the server answers ("wrong-household"); anything else must look like an id.
  if (typeof householdId !== "string" || (householdId !== "" && !isHouseholdId(householdId))) {
    return null;
  }
  if (!Array.isArray(operations)) return null;
  if (!Number.isInteger(cursor) || (cursor as number) < 0) return null;
  if (pageSize !== undefined && !Number.isInteger(pageSize)) return null;
  return value as unknown as SyncRequest;
}
