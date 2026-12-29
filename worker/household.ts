// The household Durable Object: the one authority for the shared list. One named object per
// household (named by the household's id; the first household's is HOUSEHOLD_NAME), reached only
// through `householdStub` in worker/household-ref.ts, SQLite-backed. It holds no data in memory between calls: every call
// reads what it needs from SQL, so an eviction or restart loses nothing and nothing can go stale.
//
// Its RPC surface is reachable only through the Durable Object stub from Worker code:
//   sync(request, now, bodyBytes)  serve one sync round (called by worker/sync.ts)
//   adminStatus, adminCounts, adminInit, adminImportBegin, adminImportBatch, adminImportFinish, adminExportPage,
//   adminCheckPage, adminRekey, adminScheduleRestore, adminRestart, adminWake, adminNewEpoch,
//   destroy                        the admin routes (worker/admin.ts); they return a result
//                                  object instead of throwing, so a refusal or a stored row that
//                                  cannot be read is not an uncaught error
//   connectorAdd, connectorList, connectorFind
//                                  the Claude connector (worker/connector.ts); same convention:
//                                  a result object, "not_ready" unless the object is ready
//
// Logging: at most one line per sync, with counts, operation types, the cursor and truncated IDs.
// Never names, notes, addresses, codes or operations; errors are logged by name only.

import { DurableObject } from "cloudflare:workers";
import { parseImportBatch } from "../shared/export-format.ts";
import { FIRST_HOUSEHOLD_ID } from "../shared/household-rules.ts";
import { MAX_FIND_QUERIES, MAX_ITEMS_PER_ADD } from "../shared/limits.ts";
import type { SyncRequest, SyncResponse } from "../shared/protocol.ts";
import { applySync, notReady, type ObjectState } from "../shared/server-apply.ts";
import { isValidId } from "../shared/value-rules.ts";
import type { Env } from "./env.ts";
import {
  AdminSql,
  applyImportBatch,
  type BatchResult,
  type CheckCursor,
  type CheckPage,
  checkPage,
  type ExportCursor,
  type ExportPage,
  exportPage,
  type RekeyOutcome,
  rekeyAll,
  WIPE_ROWS_PER_CALL,
} from "./household-admin.ts";
import {
  type AddResult,
  addItems,
  type ConnectorFailure,
  type FoundForQuery,
  findItems,
  type ListedLine,
  type ListedStore,
  listOpenLines,
  type RequestedItem,
} from "./household-connector.ts";
import {
  isBookmark,
  isRefusal,
  isUnavailable,
  messageOf,
  type PitrStorage,
  pitrOf,
  RESTART_REASON,
  type Refusal,
  type RestoreTarget,
  type ScheduleAnswer,
} from "./household-restore.ts";
import { prepareSchema, SCHEMA_VERSION } from "./household-schema.ts";
import { HouseholdStore, StoredRowError } from "./household-store.ts";

export interface AdminStatus {
  state: ObjectState;
  epoch: string;
  sequence: number;
  hasData: boolean;
  /** A wipe was started and not finished: only begin-with-wipe is accepted. */
  wiping: boolean;
}

/** What `adminCounts` answers: numbers only. */
export interface HouseholdCounts {
  adds: number;
  items: number;
  stores: number;
  purchases: number;
  sequence: number;
  bytes: number;
}

export type ImportBeginResult =
  | { ok: true; state: "importing"; more?: boolean; deleted?: number }
  | { ok: false; error: "has_data" | "wipe_incomplete" | "unavailable" | "internal" };

/**
 * The name of the first household's object (FIRST_HOUSEHOLD_ID, the one the single-household Worker
 * used). Request code does not use it: it reaches an object through `householdStub`. Tests do.
 */
export const HOUSEHOLD_NAME = FIRST_HOUSEHOLD_ID;

const OP_TYPES = new Set([
  "add",
  "edit",
  "check",
  "uncheck",
  "remove",
  "rename",
  "combine",
  "dont-suggest",
  "set-store",
  "store-add",
  "store-rename",
  "store-remove",
]);

const shorten = (value: unknown): string => (typeof value === "string" ? value.slice(0, 8) : "");

/**
 * The one log line for a sync. Built only from fixed words, counts, the cursor and 8-character
 * prefixes of IDs. An operation's `type` is client-supplied, so unknown values collapse to "other".
 */
export function syncLogLine(request: SyncRequest, response: SyncResponse): Record<string, unknown> {
  const types: Record<string, number> = {};
  for (const op of request.operations) {
    const type = (op as { type?: unknown } | null)?.type;
    const name = typeof type === "string" && OP_TYPES.has(type) ? type : "other";
    types[name] = (types[name] ?? 0) + 1;
  }
  const line: Record<string, unknown> = {
    event: "sync",
    kind: response.kind,
    device: shorten(request.deviceId),
    ops: request.operations.length,
    types,
    cursorIn: request.cursor,
  };
  if (response.kind === "ok") {
    const outcomes: Record<string, number> = {};
    for (const outcome of response.outcomes) {
      outcomes[outcome.status] = (outcomes[outcome.status] ?? 0) + 1;
    }
    line.outcomes = outcomes;
    line.rows = response.rows.length;
    line.cursorOut = response.cursor;
    line.more = response.more;
    const lastOp = response.outcomes.at(-1);
    if (lastOp !== undefined) line.lastOp = shorten(lastOp.opId);
  } else if (response.kind === "server-problem") {
    line.reason = response.reason;
  }
  return line;
}

export class Household extends DurableObject<Env> {
  /** Exposed so the admin methods and the tests use the same store. */
  readonly store: HouseholdStore;
  private readonly admin: AdminSql;
  private compatible: boolean;
  /** The point-in-time-recovery calls (a test substitutes a fake). See adminScheduleRestore. */
  pitr: PitrStorage;
  /** Restarts this object (`ctx.abort`); a test substitutes a fake, because a real abort ends the test run. */
  restartSelf: () => void;
  /** Names this running instance: a restart makes a new one (see adminWake). */
  private readonly instanceId = crypto.randomUUID();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.pitr = pitrOf(ctx.storage);
    this.restartSelf = () => ctx.abort(RESTART_REASON);
    const transaction = <T>(fn: () => T): T => ctx.storage.transactionSync(fn);
    this.compatible = prepareSchema(ctx.storage.sql, transaction);
    this.store = new HouseholdStore(ctx.storage.sql, transaction);
    this.admin = new AdminSql(ctx.storage.sql);
  }

  /** True when the stored data is a layout this code understands. Reads `meta` only. */
  private usable(): boolean {
    return this.compatible && this.store.schemaVersion() <= SCHEMA_VERSION;
  }

  /** This object's name, which is its household's id, for log lines (the runtime provides it for an object reached by name). */
  private householdId(): string | undefined {
    return this.ctx.id.name;
  }

  /**
   * Serve one sync request. Protocol-level answers (including "server problem") are returned, not
   * thrown; a thrown error is an infrastructure failure and the Worker answers 500.
   */
  sync(request: SyncRequest, now: number, bodyBytes: number): SyncResponse {
    let response: SyncResponse;
    try {
      response = this.usable()
        ? applySync(this.store, request, { now, bodyBytes })
        : { kind: "server-problem", reason: "unavailable" };
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "sync.error",
          household: this.householdId(),
          error: error instanceof Error ? error.name : "unknown",
          ops: request.operations.length,
        }),
      );
      throw error;
    }
    // An idle poll (nothing pushed, nothing pulled) is the common case; logging it would bury the
    // lines that matter and use up the log quota.
    const idle =
      response.kind === "ok" && request.operations.length === 0 && response.rows.length === 0;
    if (!idle)
      console.log(
        JSON.stringify({ ...syncLogLine(request, response), household: this.householdId() }),
      );
    return response;
  }

  // ---- Admin routes ---------------------------------------------------------------------

  /**
   * Runs an admin call. An error (a stored row that cannot be read, a store failure) is not thrown
   * across the object boundary, where the runtime would log it as uncaught with whatever its message
   * says: it is answered as `failed` and logged as one line that names the action and, for a stored
   * row, the kind of row. Never the row, never an error message.
   */
  private attempt<T, F>(action: string, fn: () => T, failed: F): T | F {
    try {
      return fn();
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "admin.error",
          household: this.householdId(),
          action,
          what: error instanceof StoredRowError ? error.what : "other",
        }),
      );
      return failed;
    }
  }

  /** State, epoch, the row sequence, whether any row is held and whether a wipe is unfinished. Read-only. */
  adminStatus(): AdminStatus | { error: "unavailable" | "internal" } {
    if (!this.usable()) return { error: "unavailable" };
    return this.attempt<AdminStatus | { error: "unavailable" | "internal" }, { error: "internal" }>(
      "status",
      () => ({
        state: this.store.getState(),
        epoch: this.store.getEpoch(),
        sequence: this.admin.sequence(),
        hasData: this.admin.hasData(),
        wiping: this.store.isWiping(),
      }),
      { error: "internal" },
    );
  }

  /**
   * Counts only, for the operator's pages: row counts of adds, items, stores and purchases, the
   * sequence and the storage size. `COUNT(*)` never reads a row's content. An object that was never
   * set up answers zeros, as `adminStatus` answers its empty state (its tables exist from wake).
   */
  adminCounts(): HouseholdCounts | { error: "unavailable" | "internal" } {
    if (!this.usable()) return { error: "unavailable" };
    return this.attempt<
      HouseholdCounts | { error: "unavailable" | "internal" },
      { error: "internal" }
    >(
      "counts",
      () => ({
        ...this.admin.rowCounts(),
        sequence: this.admin.sequence(),
        bytes: this.ctx.storage.sql.databaseSize,
      }),
      { error: "internal" },
    );
  }

  /**
   * Make a fresh deployment ready with an empty list, in one transaction so it cannot stop between
   * a begin and a finish. Only an admin does this: a sync never makes an empty object ready, because
   * a deployment pointed at a new, empty object by mistake would tell every phone its history
   * changed. An object that is already ready is left exactly as it is (the setup script runs this
   * every time). Refused while importing, while a wipe is unfinished, and when rows are present.
   */
  adminInit():
    | { ok: true; created: boolean; epoch: string }
    | {
        ok: false;
        error: "importing" | "has_data" | "wipe_incomplete" | "unavailable" | "internal";
      } {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    return this.attempt<ReturnType<Household["adminInit"]>, { ok: false; error: "internal" }>(
      "init",
      () =>
        this.store.transaction((): ReturnType<Household["adminInit"]> => {
          if (this.store.isWiping()) return { ok: false, error: "wipe_incomplete" };
          const state = this.store.getState();
          if (state === "ready") return { ok: true, created: false, epoch: this.store.getEpoch() };
          if (state === "importing") return { ok: false, error: "importing" };
          if (this.admin.hasData()) return { ok: false, error: "has_data" };
          const epoch = crypto.randomUUID();
          this.store.setStateAndEpoch("ready", epoch);
          return { ok: true, created: true, epoch };
        }),
      { ok: false, error: "internal" },
    );
  }

  /**
   * Deletes everything this object stores (`deleteAll`), then prepares the schema again so the same
   * instance still answers: the next call finds an empty, valid household (state "empty", no epoch,
   * sequence 0), exactly as for an object nobody has used. This is the object half of deleting a
   * household (the Worker deletes the D1 rows after it succeeds). Running it again changes nothing.
   * It runs with other requests held back, so none can read the half-emptied storage. A failure is
   * answered, not thrown, and logged by name only.
   */
  async destroy(): Promise<{ ok: true } | { ok: false; error: "internal" }> {
    try {
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.ctx.storage.deleteAll();
        this.compatible = prepareSchema(this.ctx.storage.sql, (fn) =>
          this.ctx.storage.transactionSync(fn),
        );
      });
      return { ok: true };
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "admin.error",
          household: this.householdId(),
          action: "destroy",
          what: error instanceof Error ? error.name : "other",
        }),
      );
      return { ok: false, error: "internal" };
    }
  }

  /**
   * Begin an import.
   *
   * Without `wipe`: an empty object, or a ready one that holds no rows at all, becomes
   * "importing"; one already importing stays so (a run that stopped partway is repeated); any
   * object that holds rows is refused as "has_data"; while a wipe is unfinished it is refused as
   * "wipe_incomplete".
   *
   * With `wipe` (the ONLY way household rows are ever deleted): a ready object becomes "importing"
   * under a NEW epoch (so every phone is told its rows belong to another history and gets "server
   * problem" until finish), then up to WIPE_ROWS_PER_CALL rows are deleted per call. `wiping` is set
   * in the same transaction as the first deletion and cleared in the transaction of the call that
   * leaves nothing behind; `more: true` means call again. The sequence counter is never touched.
   */
  adminImportBegin(wipe: boolean): ImportBeginResult {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    return this.attempt<ImportBeginResult, ImportBeginResult>(
      "import-begin",
      () =>
        this.store.transaction((): ImportBeginResult => {
          const state = this.store.getState();
          if (!wipe) {
            if (this.store.isWiping()) return { ok: false, error: "wipe_incomplete" };
            // A list that was set up (init) and has never held a row may take a plain import: it
            // keeps its epoch now, and finish gives it a new one, so a phone that already synced
            // the empty list drops that copy, keeps its queue and pulls the imported rows.
            if (state === "importing") return { ok: true, state: "importing" };
            if (this.admin.hasData()) return { ok: false, error: "has_data" };
            this.store.setStateAndEpoch("importing", this.store.getEpoch());
            return { ok: true, state: "importing" };
          }
          if (state === "ready") this.store.setStateAndEpoch("importing", crypto.randomUUID());
          else if (state === "empty") {
            this.store.setStateAndEpoch("importing", this.store.getEpoch());
          }
          const { deleted, more } = this.admin.wipeSome(WIPE_ROWS_PER_CALL);
          if (deleted > 0) this.store.setWiping(true);
          if (!more) this.store.setWiping(false);
          return { ok: true, state: "importing", more, deleted };
        }),
      { ok: false, error: "internal" },
    );
  }

  /**
   * Apply one import batch (the raw JSON body). Refused unless the object is "importing" and no wipe
   * is unfinished. The batch is validated here, next to the write, so no caller can skip it; `now`
   * (ms) is the Worker's clock, passed in as sync passes it, and decides how far ahead a stamp may
   * be and what "tomorrow" is for a purchase date. See applyImportBatch.
   */
  adminImportBatch(
    body: unknown,
    now: number,
  ):
    | BatchResult
    | { ok: false; error: "not_importing" | "wipe_incomplete" | "unavailable" | "internal" } {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    return this.attempt<
      ReturnType<Household["adminImportBatch"]>,
      { ok: false; error: "internal" }
    >(
      "import-batch",
      () => {
        if (this.store.getState() !== "importing") return { ok: false, error: "not_importing" };
        if (this.store.isWiping()) return { ok: false, error: "wipe_incomplete" };
        const parsed = parseImportBatch(body, { now, stamps: "clamp" });
        if (!parsed.ok) return { ok: false, error: "invalid_batch" };
        return applyImportBatch(this.store, this.admin, parsed.value);
      },
      { ok: false, error: "internal" },
    );
  }

  /**
   * Finish an import: "importing" becomes "ready" under a NEW epoch, which tells every phone its
   * rows and cursor belong to a different history. The sequence counter is not touched. Refused
   * unless "importing", and while a wipe is unfinished.
   */
  adminImportFinish():
    | { ok: true; epoch: string }
    | { ok: false; error: "not_importing" | "wipe_incomplete" | "unavailable" | "internal" } {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    return this.attempt<
      ReturnType<Household["adminImportFinish"]>,
      { ok: false; error: "internal" }
    >(
      "import-finish",
      () =>
        this.store.transaction(() => {
          if (this.store.getState() !== "importing") {
            return { ok: false as const, error: "not_importing" as const };
          }
          if (this.store.isWiping()) {
            return { ok: false as const, error: "wipe_incomplete" as const };
          }
          const epoch = crypto.randomUUID();
          this.store.setStateAndEpoch("ready", epoch);
          return { ok: true as const, epoch };
        }),
      { ok: false, error: "internal" },
    );
  }

  /** One bounded page of one table, with the state, epoch and sequence at the time of the page. */
  adminExportPage(
    cursor: ExportCursor,
  ):
    | (ExportPage & { state: ObjectState; epoch: string; sequence: number })
    | { error: "unavailable" | "internal" } {
    if (!this.usable()) return { error: "unavailable" };
    return this.attempt<ReturnType<Household["adminExportPage"]>, { error: "internal" }>(
      "export",
      () => {
        const page = exportPage(this.admin, cursor);
        return {
          ...page,
          state: this.store.getState(),
          epoch: this.store.getEpoch(),
          sequence: this.admin.sequence(),
        };
      },
      { error: "internal" },
    );
  }

  /** One bounded, read-only page of the data check. */
  adminCheckPage(cursor: CheckCursor): CheckPage | { error: "unavailable" | "internal" } {
    if (!this.usable()) return { error: "unavailable" };
    return this.attempt<CheckPage | { error: "unavailable" | "internal" }, { error: "internal" }>(
      "check",
      () => checkPage(this.store, this.admin, cursor),
      { error: "internal" },
    );
  }

  /**
   * Re-key every item under the current matching rules (see rekeyAll). Refused unless "ready" and
   * no wipe is unfinished. One transaction: a clash, an empty key or a thrown error leaves every
   * table as it was. Safe to run again: the second run changes nothing. Logs counts or the kind of
   * refusal, never a name or a key.
   */
  adminRekey():
    | RekeyOutcome
    | {
        ok: false;
        error: "not_ready" | "wipe_incomplete" | "unavailable" | "internal";
        items?: undefined;
      } {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    return this.attempt<ReturnType<Household["adminRekey"]>, { ok: false; error: "internal" }>(
      "rekey",
      () => {
        const result = this.store.transaction(() => {
          if (this.store.getState() !== "ready")
            return { ok: false as const, error: "not_ready" as const };
          if (this.store.isWiping())
            return { ok: false as const, error: "wipe_incomplete" as const };
          return rekeyAll(this.store, this.admin);
        });
        console.log(
          JSON.stringify(
            result.ok
              ? {
                  event: "admin.rekey",
                  checked: result.checked,
                  changed: result.changed,
                  household: this.householdId(),
                }
              : { event: "admin.rekey", error: result.error, household: this.householdId() },
          ),
        );
        return result;
      },
      { ok: false, error: "internal" },
    );
  }

  // ---- Restore to an earlier moment ----------------------------------------------------------
  // Used only by the admin route household/restore-to (worker/admin.ts), in this order:
  // adminScheduleRestore, adminRestart, adminWake, adminNewEpoch, then the check pages. Cloudflare
  // replaces the whole object's storage with an earlier state when the object next starts; the
  // constructor then runs prepareSchema over that older storage, which brings an older schema
  // version forward exactly as it does for any older object.

  /**
   * Resolve the target (a time, or a bookmark taken as given) and schedule the restore for the
   * object's next start. Returns both bookmarks: `target` and `undo` (restoring to `undo` puts
   * back what the restore removes). Does not restart the object. `unavailable` when this runtime
   * keeps no durable log (local development, the test pool): nothing is scheduled then. Logs
   * the kind of failure only.
   */
  async adminScheduleRestore(target: RestoreTarget): Promise<ScheduleAnswer> {
    const valid =
      "bookmark" in target
        ? isBookmark(target.bookmark)
        : "time" in target && Number.isFinite(target.time);
    if (!valid) return { ok: false, error: "internal" };
    // Until the second call is made nothing is scheduled, so a failure of the first is a plain
    // failure; a failure of the second leaves it unknown whether a restore is now waiting.
    let bookmark: string;
    try {
      bookmark =
        "bookmark" in target ? target.bookmark : await this.pitr.getBookmarkForTime(target.time);
    } catch (error) {
      return { ok: false, error: this.scheduleFailure(error, "internal", "before-history") };
    }
    try {
      const undo = await this.pitr.onNextSessionRestoreBookmark(bookmark);
      return { ok: true, target: bookmark, undo, instance: this.instanceId };
    } catch (error) {
      return { ok: false, error: this.scheduleFailure(error, "unknown", "bookmark-refused") };
    }
  }

  /**
   * Logs the failure (its kind and the platform's message) and says what it means: "no recovery on
   * this runtime", or the one refusal this call is known to give (see BEFORE_HISTORY_MESSAGE and
   * BOOKMARK_REFUSED_MESSAGE), or else `otherwise`. The message is Cloudflare's own words about a
   * storage call, cut to 300 characters; it holds nothing of the household's.
   */
  private scheduleFailure(error: unknown, otherwise: "internal" | "unknown", refusal: Refusal) {
    if (isUnavailable(error)) return "unavailable" as const;
    const message = messageOf(error);
    console.error(
      JSON.stringify({
        event: "admin.error",
        household: this.householdId(),
        action: "restore-schedule",
        what: error instanceof Error ? error.name : "other",
        ...(message === undefined ? {} : { message }),
      }),
    );
    return isRefusal(error, refusal) ? refusal : otherwise;
  }

  /** Restart this object so a scheduled restore happens. The caller expects this call to fail. */
  adminRestart(): void {
    this.restartSelf();
  }

  /** Reach the object (starting it, and so restoring it) and name the running instance. */
  adminWake(): { ok: true; instance: string } | { ok: false; error: "unavailable" } {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    return { ok: true, instance: this.instanceId };
  }

  /**
   * A NEW epoch for a ready list, so every phone is told its rows and cursor belong to another
   * history (the same signal an import's finish gives). The state, rows and sequence are not touched.
   * Refused unless "ready" and no wipe is unfinished: a list restored to a point before it was set
   * up, or in the middle of an import, is not given an epoch.
   */
  adminNewEpoch():
    | { ok: true; epoch: string }
    | { ok: false; error: "not_ready" | "wipe_incomplete" | "unavailable" | "internal" } {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    return this.attempt<ReturnType<Household["adminNewEpoch"]>, { ok: false; error: "internal" }>(
      "new-epoch",
      () =>
        this.store.transaction(() => {
          if (this.store.getState() !== "ready") {
            return { ok: false as const, error: "not_ready" as const };
          }
          if (this.store.isWiping()) {
            return { ok: false as const, error: "wipe_incomplete" as const };
          }
          const epoch = crypto.randomUUID();
          this.store.setStateAndEpoch("ready", epoch);
          return { ok: true as const, epoch };
        }),
      { ok: false, error: "internal" },
    );
  }

  // ---- Claude connector -----------------------------------------------------------------

  /**
   * Runs a connector call. Answers `not_ready` unless the object is ready (the same states a sync
   * refuses), `unavailable` for a stored layout this code cannot read, and `internal` when the call
   * threw. The error is logged by name only: never an item, a note, an address or a key.
   */
  // (Not built on attempt(): that logs an admin event naming an action and a row kind, and this one
  // must also answer not_ready; the two would need more parameters than they save.)
  private serveConnector<T>(tool: string, fn: () => T): T | ConnectorFailure {
    if (!this.usable()) return { ok: false, error: "unavailable" };
    try {
      if (notReady(this.store.getState()) !== null) return { ok: false, error: "not_ready" };
      return fn();
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "connector.error",
          household: this.householdId(),
          tool,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
      return { ok: false, error: "internal" };
    }
  }

  /**
   * Put items on the list for the connector, through the same apply path a phone's sync uses. At
   * most MAX_ITEMS_PER_ADD entries; `deviceId` names the connector's key (see worker/connector.ts).
   * Entries that cannot be added are reported one by one, the rest go on.
   */
  connectorAdd(
    items: RequestedItem[],
    now: number,
    deviceId: string,
  ): { ok: true; results: AddResult[] } | ConnectorFailure {
    if (!Array.isArray(items) || items.length > MAX_ITEMS_PER_ADD || !isValidId(deviceId)) {
      return { ok: false, error: "internal" };
    }
    return this.serveConnector("add_items", () => ({
      ok: true as const,
      results: addItems(this.store, this.admin, items, now, deviceId),
    }));
  }

  /** The lines still to buy, in the order the list shows them. */
  connectorList(
    now: number,
  ): { ok: true; items: ListedLine[]; stores: ListedStore[] } | ConnectorFailure {
    return this.serveConnector("get_list", () => ({
      ok: true as const,
      ...listOpenLines(this.admin, now),
    }));
  }

  /**
   * Known item names that match each query, each with whether it is on the list now. The rows are
   * read once for all the queries.
   */
  connectorFind(
    queries: string[],
    limit: number,
    now: number,
  ): { ok: true; results: FoundForQuery[] } | ConnectorFailure {
    if (
      !Array.isArray(queries) ||
      queries.length > MAX_FIND_QUERIES ||
      !queries.every((query) => typeof query === "string")
    ) {
      return { ok: false, error: "internal" };
    }
    return this.serveConnector("find_items", () => ({
      ok: true as const,
      results: findItems(this.admin, now, queries, limit),
    }));
  }
}
