import {
  applyCombine,
  applyDontSuggest,
  applyRename,
  checkProposal,
  resolveItem,
  routeProposal,
} from "./items.ts";
import type { AddRow, Check } from "./model.ts";
import { MAX_NOTE_LENGTH, validateLengths } from "./normalize.ts";
import {
  type AddOp,
  type CheckOp,
  type EditOp,
  MAX_CHECKS_PER_TARGET,
  MAX_IDS_PER_OP,
  type Op,
  type RemoveOp,
  type UncheckOp,
} from "./ops.ts";
import { type ApplyResult, fail, isString, type RowRef, result } from "./result.ts";
import type { Store } from "./store.ts";
import { applySetStore, applyStoreAdd, applyStoreRemove, applyStoreRename } from "./store-rules.ts";
import { cleanNoteText, isRealDate, isValidId, isValidStamp } from "./value-rules.ts";

export { type ApplyResult, InvalidOperationError, type RowRef } from "./result.ts";

function checkIds(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0) fail(`${what} must be a non-empty list`);
  if (value.length > MAX_IDS_PER_OP) fail(`${what} has more than ${MAX_IDS_PER_OP} entries`);
  if (!value.every(isString)) fail(`${what} must contain non-empty strings`);
  return [...new Set(value as string[])];
}

function checkNote(note: unknown): string {
  if (typeof note !== "string") fail("note must be a string");
  if (!validateLengths("x", note).ok) fail(`note is longer than ${MAX_NOTE_LENGTH}`);
  // Stored cleaned, on the server and in the phone's replay alike (this is the one place).
  return cleanNoteText(note);
}

function validateEnvelope(op: Op): void {
  if (typeof op !== "object" || op === null) fail("operation must be an object");
  if (!isString(op.id)) fail("operation id is required");
  if (!isString(op.deviceId)) fail("deviceId is required");
  if (!isValidStamp(op.stamp)) fail("stamp is malformed");
  if (typeof op.deviceTime !== "number" || !Number.isFinite(op.deviceTime)) {
    fail("deviceTime must be a number");
  }
  if (!Number.isInteger(op.protocol)) fail("protocol must be an integer");
}

function insertSorted<T>(list: T[], value: T, key: (item: T) => string): T[] {
  const k = key(value);
  if (list.some((existing) => key(existing) === k)) return list;
  return [...list, value].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function sameRow(a: AddRow, b: AddRow): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Store `next` only if it differs from `prev`; report whether it did. */
function save(store: Store, prev: AddRow, next: AddRow, changed: RowRef[]): void {
  if (sameRow(prev, next)) return;
  store.putAdd(next);
  changed.push({ table: "add", id: next.id });
}

function applyAdd(store: Store, op: AddOp, changed: RowRef[]): void {
  if (!isValidId(op.addId)) fail("addId is required and must be a plain ID");
  if (!isValidId(op.itemId)) fail("itemId is required and must be a plain ID");
  const note = checkNote(op.note);
  if (typeof op.urgent !== "boolean") fail("urgent must be a boolean");
  // Checked before any write, and whether or not the add ends up creating the item.
  if (op.storeId !== undefined && !isValidId(op.storeId)) fail("storeId must be a plain ID");
  const proposal = checkProposal(op);
  if (store.getAdd(op.addId) !== undefined) return;
  if (proposal !== null) routeProposal(store, op, proposal, changed);
  // A tap on a tile names an item that must already exist (after a wipe or a
  // restore it may not); storing the add anyway would leave a row that points
  // nowhere and that no export can hold.
  else if (resolveItem(store, op.itemId) === undefined) fail("itemId names no item");
  const row: AddRow = {
    id: op.addId,
    itemId: op.itemId,
    note,
    urgent: op.urgent,
    stamp: op.stamp,
    deviceTime: op.deviceTime,
    checks: [],
    cancelled: [],
    removedStamp: null,
    noteStamp: op.stamp,
    urgentStamp: op.stamp,
  };
  store.putAdd(row);
  changed.push({ table: "add", id: row.id });
}

function applyEdit(store: Store, op: EditOp, changed: RowRef[]): void {
  const addIds = checkIds(op.addIds, "addIds");
  const hasNote = op.note !== undefined;
  const hasUrgent = op.urgent !== undefined;
  if (!hasNote && !hasUrgent) fail("edit must set note or urgent");
  const note = hasNote ? checkNote(op.note) : undefined;
  if (hasUrgent && typeof op.urgent !== "boolean") fail("urgent must be a boolean");
  for (const id of addIds) {
    const prev = store.getAdd(id);
    if (prev === undefined) continue;
    const next = { ...prev };
    if (note !== undefined && op.stamp > prev.noteStamp) {
      next.note = note;
      next.noteStamp = op.stamp;
    }
    if (hasUrgent && op.stamp > prev.urgentStamp) {
      next.urgent = op.urgent as boolean;
      next.urgentStamp = op.stamp;
    }
    save(store, prev, next, changed);
  }
}

function applyCheck(store: Store, op: CheckOp, changed: RowRef[]): void {
  const addIds = checkIds(op.addIds, "addIds");
  // The operation's own ID becomes the check's ID, so it must be one a backup can hold.
  if (!isValidId(op.id)) fail("a check needs a plain operation ID");
  if (typeof op.date !== "string" || !isRealDate(op.date)) fail("date must be a real YYYY-MM-DD");
  const check: Check = { id: op.id, stamp: op.stamp, deviceTime: op.deviceTime, date: op.date };
  for (const id of addIds) {
    const prev = store.getAdd(id);
    if (prev === undefined) continue;
    // First writer for a check ID wins, so a re-applied op with another stamp changes nothing.
    if (prev.checks.some((existing) => existing.id === check.id)) continue;
    const checks = [...prev.checks, check].sort((a, b) =>
      a.stamp !== b.stamp ? (a.stamp < b.stamp ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    save(store, prev, { ...prev, checks }, changed);
  }
}

function applyUncheck(store: Store, op: UncheckOp, changed: RowRef[]): void {
  if (!Array.isArray(op.targets) || op.targets.length === 0)
    fail("targets must be a non-empty list");
  if (op.targets.length > MAX_IDS_PER_OP) fail(`targets has more than ${MAX_IDS_PER_OP} entries`);
  for (const target of op.targets) {
    if (typeof target !== "object" || target === null || !isString(target.addId)) {
      fail("each target needs an addId");
    }
    if (!Array.isArray(target.checks) || target.checks.length === 0) {
      fail("each target needs a non-empty list of checks");
    }
    if (target.checks.length > MAX_CHECKS_PER_TARGET) fail("too many checks in one target");
    if (!target.checks.every(isValidId)) {
      fail("check IDs must be plain IDs");
    }
  }
  for (const target of op.targets) {
    const prev = store.getAdd(target.addId);
    if (prev === undefined) continue;
    let cancelled = prev.cancelled;
    for (const checkId of target.checks) cancelled = insertSorted(cancelled, checkId, (s) => s);
    save(store, prev, { ...prev, cancelled }, changed);
  }
}

function applyRemove(store: Store, op: RemoveOp, changed: RowRef[]): void {
  const addIds = checkIds(op.addIds, "addIds");
  for (const id of addIds) {
    const prev = store.getAdd(id);
    if (prev === undefined) continue;
    // Keep the earliest removal stamp: min is order-independent.
    if (prev.removedStamp !== null && prev.removedStamp <= op.stamp) continue;
    save(store, prev, { ...prev, removedStamp: op.stamp }, changed);
  }
}

/**
 * Apply one operation through the store. Pure given the store: no clock, no
 * randomness. Operations record facts and never branch on an add's status.
 * Throws InvalidOperationError for a malformed operation (nothing is written
 * in that case, because all validation happens before the first write).
 */
export function applyOp(store: Store, op: Op): ApplyResult {
  validateEnvelope(op);
  if (op.type === "rename") return applyRename(store, op);
  if (op.type === "combine") return applyCombine(store, op);
  if (op.type === "dont-suggest") return applyDontSuggest(store, op);
  if (op.type === "set-store") return applySetStore(store, op);
  if (op.type === "store-add") return applyStoreAdd(store, op);
  if (op.type === "store-rename") return applyStoreRename(store, op);
  if (op.type === "store-remove") return applyStoreRemove(store, op);
  const changed: RowRef[] = [];
  switch (op.type) {
    case "add":
      applyAdd(store, op, changed);
      break;
    case "edit":
      applyEdit(store, op, changed);
      break;
    case "check":
      applyCheck(store, op, changed);
      break;
    case "uncheck":
      applyUncheck(store, op, changed);
      break;
    case "remove":
      applyRemove(store, op, changed);
      break;
    default:
      fail(`unknown operation type`);
  }
  return result(changed);
}
