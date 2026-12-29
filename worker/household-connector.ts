// What the Claude connector does to the list, as plain functions over the household's store. Called
// by the Household object (the only place that holds a store); the Worker side is worker/connector.ts.
//
// There is one definition of "what is on the list" and of "what matches a search": the shared views
// (listView, searchView), the same ones the phone shows. They work over rows held in memory, so each
// call here reads every row of the household once. That is acceptable at this scale (tens of
// thousands of rows and a few calls a day) and keeps the connector from growing a second, divergent
// idea of the list. The phone itself does the same thing on every screen.
//
// An add goes through applySync, the same server apply path a phone's sync uses: the operation log,
// the sequence numbers, the idempotency records and the change index are written exactly as for a
// phone, and phones receive the rows on their next sync.
//
// Nothing here logs. Names and notes never leave these functions except in the results returned to
// the caller.

import { INITIAL_CLOCK, issueStamp } from "../shared/clock.ts";
import { cleanName } from "../shared/items.ts";
import {
  MAX_FIND_PER_QUERY,
  MAX_OPEN_LINES_FOR_CONNECTOR,
  MAX_RAW_NAME_LENGTH,
  REQUESTED_SHOWN,
} from "../shared/limits.ts";
import {
  MAX_NAME_LENGTH,
  MAX_NOTE_LENGTH,
  matchKey,
  validateLengths,
} from "../shared/normalize.ts";
import type { AddOp } from "../shared/ops.ts";
import { parseEntry } from "../shared/parse-entry.ts";
import { PROTOCOL_VERSION } from "../shared/protocol.ts";
import { applySync, type ServerStore } from "../shared/server-apply.ts";
import {
  cleanStoreName,
  DEFAULT_STORE_ID,
  type LiveStore,
  liveStores,
  MAX_STORE_NAME_LENGTH,
  storeIdOf,
  storeNameKey,
} from "../shared/stores.ts";
import { cleanNoteText, replaceControlCharacters } from "../shared/value-rules.ts";
import { listView, searchView, type ViewInput, type ViewTime } from "../shared/views.ts";
import type { AdminSql } from "./household-admin.ts";

/** What a call to the household object answers when it cannot serve. */
export type ConnectorFailure = {
  ok: false;
  error: "not_ready" | "unavailable" | "internal";
};

export interface RequestedItem {
  name: string;
  note?: string;
  /** A store NAME, matched against the live stores. Optional. */
  store?: string;
}

export type AddStatus = "added" | "already_on_list" | "invalid";

export interface AddResult {
  /** The text asked for, cut to a short length. */
  requested: string;
  status: AddStatus;
  /** The item's name as the list shows it (the household's own spelling wins). */
  name: string;
  /** The note on the line now (for an item already on the list, all of its notes). */
  note?: string;
  /** Why an entry was refused. Present only for "invalid". */
  reason?: string;
  /** Only when a `store` was asked for: the store the item is under now (a live store's name). */
  store?: string;
  /** The item was already known under another store than the one asked for; it stayed there. */
  keptStore?: string;
  /** The store name asked for matched no live store; the item is under the default store. */
  storeNotFound?: string;
}

export interface ListedLine {
  name: string;
  note: string;
  urgent: boolean;
  /** The current name of the store the line is under. */
  store: string;
}

export interface ListedStore {
  name: string;
  isDefault: boolean;
}

export interface FoundItem {
  name: string;
  onList: boolean;
}

export interface FoundForQuery {
  query: string;
  matches: FoundItem[];
}

/** "Open lines" never depend on a time zone (only the hiding of checked lines does), so UTC is used. */
const viewTime = (now: number): ViewTime => ({ nowMs: now, utcOffsetMinutes: 0 });

/** Every row of the household as the shared views take them. Purchases only when the caller ranks. */
export function loadView(admin: AdminSql, withPurchases: boolean): ViewInput {
  return {
    items: admin.allItems(),
    pointers: admin.allPointers(),
    adds: admin.allAdds(),
    importedPurchases: withPurchases ? admin.purchaseDays() : [],
  };
}

function openLines(view: ViewInput, now: number) {
  const open = [];
  for (const line of listView(view, viewTime(now))) if (line.kind === "open") open.push(line);
  return open;
}

/** The open lines, in the order the list screen shows them, each with its store's current name. */
export function listOpenLines(
  admin: AdminSql,
  now: number,
): { items: ListedLine[]; stores: ListedStore[] } {
  const view = loadView(admin, false);
  const live = liveStores(admin.allStores());
  const nameById = new Map(live.map((s) => [s.id, s.name]));
  const itemsById = new Map(view.items.map((item) => [item.id, item]));
  return {
    items: openLines(view, now).map((line) => ({
      name: line.name,
      note: line.note,
      urgent: line.urgent,
      store: nameById.get(storeIdOf(itemsById.get(line.itemId), live)) ?? "",
    })),
    stores: live.map((s) => ({ name: s.name, isDefault: s.id === DEFAULT_STORE_ID })),
  };
}

/**
 * Known item names matching each query, as the Add screen's search ranks them. The rows are read
 * once for all the queries.
 */
export function findItems(
  admin: AdminSql,
  now: number,
  queries: readonly string[],
  limit: number,
): FoundForQuery[] {
  const view = loadView(admin, true);
  const most = Math.max(1, Math.min(limit, MAX_FIND_PER_QUERY));
  return queries.map((query) => ({
    query,
    matches: searchView(view, viewTime(now), query, most).results.map((result) => ({
      name: result.item.name,
      onList: result.selected,
    })),
  }));
}

// ---- add ---------------------------------------------------------------------------------------

interface Planned {
  /** Position in the request. */
  index: number;
  op: AddOp;
  /** The match key of the item, to find the entries that depend on this one. */
  key: string;
  /** What to report once the operation was applied. */
  name: string;
  note: string;
}

/** The note of a line, as the list joins them. */
const joinNotes = (notes: string[]): string => notes.join("; ");

/**
 * What an entry means once cleaned: the item name and note, or the reason it cannot be added. Uses
 * the rules the app and the server already apply: the same cleaning, the same length limits, and
 * (with no note given) the same split of "2 cups flour" into "flour" and "2 cups" that pasting does.
 * Text that is far too long is refused FIRST, before any cleaning or matching touches it.
 */
function interpret(
  raw: RequestedItem,
  store: ServerStore,
):
  | { ok: true; name: string; key: string; note: string; wantedStore: string | undefined }
  | { ok: false; reason: string } {
  if (typeof raw.name !== "string" || (raw.note !== undefined && typeof raw.note !== "string")) {
    return { ok: false, reason: "name and note must be text" };
  }
  // The store is checked before any matching: an unusable one makes the entry invalid.
  let wantedStore: string | undefined;
  if (raw.store !== undefined) {
    const cleaned =
      typeof raw.store === "string" && raw.store.length <= MAX_RAW_NAME_LENGTH
        ? cleanStoreName(raw.store)
        : null;
    if (cleaned === null) {
      return {
        ok: false,
        reason: `the store must be a name of 1 to ${MAX_STORE_NAME_LENGTH} characters with a letter or digit`,
      };
    }
    wantedStore = cleaned;
  }
  if (raw.name.length > MAX_RAW_NAME_LENGTH) {
    return { ok: false, reason: `the name is longer than ${MAX_NAME_LENGTH} characters` };
  }
  if ((raw.note ?? "").length > MAX_NOTE_LENGTH) {
    return { ok: false, reason: `the note is longer than ${MAX_NOTE_LENGTH} characters` };
  }
  const given = cleanNoteText(raw.note ?? "").trim();
  const text = cleanName(replaceControlCharacters(raw.name));
  let name = text;
  let note = given;
  let key = matchKey(name);
  if (given === "") {
    const parsed = parseEntry(text, (candidate) => store.getKeyOwner(candidate) !== undefined);
    if (parsed === null) return { ok: false, reason: "the name has no letters or digits" };
    ({ name, note, key } = parsed);
  }
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, reason: `the name is longer than ${MAX_NAME_LENGTH} characters` };
  }
  const lengths = validateLengths(name, note);
  if (!lengths.ok) {
    return {
      ok: false,
      reason: lengths.field === "name" ? "the name is empty" : "the note is too long",
    };
  }
  if (key === "") return { ok: false, reason: "the name has no letters or digits" };
  return { ok: true, name, key, note, wantedStore };
}

/** The live store a typed name means (ignoring case and invisible characters), if any. */
const findLiveStore = (live: readonly LiveStore[], name: string): LiveStore | undefined => {
  const key = storeNameKey(name);
  return live.find((s) => s.nameKey === key);
};

const NOT_TAKEN = "the list could not take this entry";

/**
 * Settles the reports once the operations have been tried. `applied[i]` says whether the i-th
 * planned operation took. An operation that did not take makes the report for its entry, and for
 * every later entry in the call about the same item, "invalid": nothing the call said about that
 * item can be relied on after that point. Pure, so it can be tested without forcing a failure.
 *
 * `keys[i]` is the match key of entry i (undefined for an entry refused before planning).
 */
export function settleResults(
  results: readonly AddResult[],
  keys: readonly (string | undefined)[],
  planned: readonly { index: number; key: string; note: string }[],
  applied: readonly boolean[],
): AddResult[] {
  const failedFrom = new Map<string, number>();
  planned.forEach((entry, position) => {
    if (applied[position] === true) return;
    const first = failedFrom.get(entry.key);
    if (first === undefined || entry.index < first) failedFrom.set(entry.key, entry.index);
  });
  const noteOf = new Map(planned.map((entry) => [entry.index, entry.note]));
  return results.map((result, index) => {
    const key = keys[index];
    const from = key === undefined ? undefined : failedFrom.get(key);
    if (from !== undefined && index >= from) {
      return {
        requested: result.requested,
        status: "invalid",
        name: result.name,
        reason: NOT_TAKEN,
      };
    }
    const note = noteOf.get(index);
    return result.status === "added" && note !== undefined && note !== ""
      ? { ...result, note }
      : result;
  });
}

/**
 * Put items on the list, in order. Entries that cannot be added are reported and the others go on.
 * An item already on the list is not added again, except that a note it does not yet carry is added
 * as the Add screen does (a second add; the list joins distinct notes with "; "). Once
 * MAX_OPEN_LINES_FOR_CONNECTOR lines are open, entries that would open another are refused. The
 * caller has checked the object is ready.
 */
export function addItems(
  store: ServerStore,
  admin: AdminSql,
  items: readonly RequestedItem[],
  now: number,
  deviceId: string,
): AddResult[] {
  const view = loadView(admin, false);
  // Open lines now: the item ID to the notes on it and the name shown.
  const onList = new Map<string, { name: string; notes: string[] }>();
  for (const line of openLines(view, now)) {
    onList.set(line.itemId, { name: line.name, notes: line.notes });
  }
  // Items this call is creating, by match key (their IDs are not in the store until applied).
  const created = new Map<string, { name: string; notes: string[] }>();
  // The store (ID) each of those was filed under.
  const createdStore = new Map<string, string>();
  const live = liveStores(admin.allStores());
  const liveById = new Map(live.map((s) => [s.id, s]));
  let open = onList.size;

  const results: AddResult[] = [];
  const keys: (string | undefined)[] = [];
  const planned: Planned[] = [];
  let clock = INITIAL_CLOCK;

  items.forEach((raw, index) => {
    // Cut before anything else looks at it: a name can be far longer than the limit here.
    const shownName = String(raw?.name ?? "").slice(0, REQUESTED_SHOWN);
    const requested = shownName;
    const meaning = interpret(raw, store);
    if (!meaning.ok) {
      results[index] = {
        requested,
        status: "invalid",
        name: cleanName(replaceControlCharacters(shownName)).slice(0, MAX_NAME_LENGTH),
        reason: meaning.reason,
      };
      return;
    }
    const { name, key, note, wantedStore } = meaning;
    keys[index] = key;
    const ownerId = store.getKeyOwner(key);
    const existing = ownerId === undefined ? created.get(key) : onList.get(ownerId);
    const shown = ownerId === undefined ? name : (store.getItem(ownerId)?.name ?? name);

    // The store asked for (by name), and what to say about it. Only a brand-new item takes it.
    const asked = wantedStore === undefined ? undefined : findLiveStore(live, wantedStore);
    const isNew = ownerId === undefined && !created.has(key);
    const filedUnder = isNew
      ? (asked?.id ?? DEFAULT_STORE_ID)
      : ownerId === undefined
        ? (createdStore.get(key) ?? DEFAULT_STORE_ID)
        : storeIdOf(store.getItem(ownerId), live);
    const storeReport: Pick<AddResult, "store" | "keptStore" | "storeNotFound"> =
      wantedStore === undefined
        ? {}
        : {
            store: liveById.get(filedUnder)?.name ?? "",
            ...(asked !== undefined && !isNew && asked.id !== filedUnder
              ? { keptStore: liveById.get(filedUnder)?.name ?? "" }
              : {}),
            ...(asked === undefined ? { storeNotFound: wantedStore } : {}),
          };

    // Notes are compared trimmed: a phone may have stored " 2 boxes ".
    if (existing !== undefined && (note === "" || existing.notes.some((n) => n.trim() === note))) {
      results[index] = {
        requested,
        status: "already_on_list",
        name: existing.name,
        ...(existing.notes.length > 0 ? { note: joinNotes(existing.notes) } : {}),
        ...storeReport,
      };
      return;
    }
    if (existing === undefined) {
      if (open >= MAX_OPEN_LINES_FOR_CONNECTOR) {
        results[index] = { requested, status: "invalid", name: shown, reason: "the list is full" };
        return;
      }
      open += 1;
    }

    const issued = issueStamp(clock, now, deviceId);
    clock = issued.state;
    const op: AddOp = {
      type: "add",
      id: crypto.randomUUID(),
      deviceId,
      stamp: issued.stamp,
      deviceTime: now,
      protocol: PROTOCOL_VERSION,
      addId: crypto.randomUUID(),
      itemId: ownerId ?? crypto.randomUUID(),
      // Typed text that matched no item proposes a new one; a known item is named by its ID.
      ...(ownerId === undefined ? { name } : {}),
      ...(isNew && asked !== undefined ? { storeId: asked.id } : {}),
      note,
      urgent: false,
    };
    const line = existing ?? { name: shown, notes: [] };
    if (note !== "") line.notes.push(note);
    if (ownerId === undefined) {
      created.set(key, line);
      if (isNew) createdStore.set(key, filedUnder);
    } else onList.set(ownerId, line);
    planned.push({ index, op, key, name: line.name, note: joinNotes(line.notes) });
    results[index] = { requested, status: "added", name: line.name, ...storeReport };
  });

  if (planned.length === 0) return results;

  const response = applySync(
    store,
    {
      protocol: PROTOCOL_VERSION,
      epoch: store.getEpoch(),
      deviceId,
      // Applied inside the household's own object, never over the wire: the Worker's household
      // check (worker/sync.ts) is what the id is for, and it does not apply here.
      householdId: "",
      operations: planned.map((entry) => entry.op),
      // Nothing is pulled: the cursor is past every row.
      cursor: Number.MAX_SAFE_INTEGER,
      pageSize: 1,
    },
    { now },
  );
  if (response.kind !== "ok") throw new Error(`add refused: ${response.kind}`);

  const applied = planned.map((_, position) => {
    const outcome = response.outcomes[position];
    return (
      outcome !== undefined &&
      (outcome.status === "applied" ||
        (outcome.status === "already-applied" && outcome.original.status === "applied"))
    );
  });
  return settleResults(results, keys, planned, applied);
}
