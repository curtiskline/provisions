// Restoring one household's object to an earlier moment (the admin route household/restore-to).
//
// Pure helpers with no Cloudflare imports, so they run in a plain test: validating what the operator
// asked for, the seam over the three point-in-time-recovery calls of `ctx.storage`, and the
// orchestration of the steps in their one safe order. Nothing here reaches an object by itself: the
// route builds `RestoreSteps` from the household's stub, so the order and every failure path can be
// tested with fakes.

import type { CheckCursor, CheckPage } from "./household-admin.ts";

/** Cloudflare keeps 30 days of point-in-time recovery for an object. */
export const RESTORE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** How far ahead of this clock a requested time may be (clocks differ a little). */
export const CLOCK_SLACK_MS = 60_000;
/** The message the object aborts itself with, so the caller can tell the expected abort apart. */
export const RESTART_REASON = "restore-restart";

// ---- the storage seam -------------------------------------------------------------------------------

/**
 * The three calls of `ctx.storage` that recover a SQLite-backed object. The object takes them from
 * its storage by default; a test substitutes a fake. They do not exist in local development or in
 * the Vitest worker pool, where no durable log is kept.
 */
export interface PitrStorage {
  getCurrentBookmark(): Promise<string>;
  getBookmarkForTime(time: number | Date): Promise<string>;
  /** On the object's NEXT start its storage is restored to the bookmark. Returns the undo bookmark. */
  onNextSessionRestoreBookmark(bookmark: string): Promise<string>;
}

/** Thrown by the default seam, and recognised from the runtime, when recovery cannot work here. */
export class PitrUnavailable extends Error {
  constructor() {
    super("point-in-time recovery is not available");
    this.name = "PitrUnavailable";
  }
}

/** True for the error that means "this runtime has no durable log" rather than "the call failed". */
export function isUnavailable(error: unknown): boolean {
  if (error instanceof PitrUnavailable) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : "";
  return /does not implement|not (yet )?(supported|implemented|available)|unsupported/i.test(text);
}

/** The storage's own three calls, or ones that say "unavailable" when the runtime lacks them. */
export function pitrOf(storage: object): PitrStorage {
  const s = storage as Record<string, unknown>;
  const call = <T>(name: string, ...args: unknown[]): Promise<T> => {
    const fn = s[name];
    if (typeof fn !== "function") return Promise.reject(new PitrUnavailable());
    return Promise.resolve((fn as (...a: unknown[]) => Promise<T>).apply(storage, args));
  };
  return {
    getCurrentBookmark: () => call<string>("getCurrentBookmark"),
    getBookmarkForTime: (time) => call<string>("getBookmarkForTime", time),
    onNextSessionRestoreBookmark: (bookmark) =>
      call<string>("onNextSessionRestoreBookmark", bookmark),
  };
}

// ---- validating the request -------------------------------------------------------------------------

/** A bookmark: hex groups joined by dashes, nothing else, a sane length. */
export const BOOKMARK_PATTERN = /^[0-9a-f]+(?:-[0-9a-f]+){1,7}$/i;
export const isBookmark = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 16 &&
  value.length <= 128 &&
  BOOKMARK_PATTERN.test(value);

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):(\d{2}))$/i;

/**
 * An ISO 8601 date and time WITH an offset (or Z), as milliseconds since the epoch, or null. A time
 * without an offset is refused: nothing here guesses a time zone. Impossible dates (30 February)
 * and times (25:00) are refused, not rolled over.
 */
export function parseIsoWithOffset(text: unknown): number | null {
  if (typeof text !== "string" || text.length > 64) return null;
  const m = ISO.exec(text);
  if (m === null) return null;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(
    Number,
  ) as [number, number, number, number, number, number];
  const offsetHours = m[9] === undefined ? 0 : Number(m[9]);
  const offsetMinutes = m[10] === undefined ? 0 : Number(m[10]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    return null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export type RestoreTarget = { time: number } | { bookmark: string };

export type RestoreRequest =
  | { ok: true; target: RestoreTarget }
  | {
      ok: false;
      error:
        | "bad_request"
        | "target_required"
        | "invalid_time"
        | "time_in_future"
        | "time_too_old"
        | "invalid_bookmark";
    };

/**
 * Exactly one of `time` and `bookmark`; a time must parse, must not be ahead of `now` by more than
 * the clock slack (a time a little ahead is moved back to `now`), and must lie within the 30 days.
 * Any other key is refused: this route replaces a household's whole list.
 */
export function parseRestoreRequest(body: Record<string, unknown>, now: number): RestoreRequest {
  for (const key of Object.keys(body)) {
    if (key !== "time" && key !== "bookmark" && key !== "confirm") {
      return { ok: false, error: "bad_request" };
    }
  }
  const hasTime = body.time !== undefined;
  const hasBookmark = body.bookmark !== undefined;
  if (hasTime === hasBookmark) return { ok: false, error: "target_required" };
  if (hasBookmark) {
    return isBookmark(body.bookmark)
      ? { ok: true, target: { bookmark: body.bookmark } }
      : { ok: false, error: "invalid_bookmark" };
  }
  const time = parseIsoWithOffset(body.time);
  if (time === null) return { ok: false, error: "invalid_time" };
  if (time > now + CLOCK_SLACK_MS) return { ok: false, error: "time_in_future" };
  if (time < now - RESTORE_WINDOW_MS) return { ok: false, error: "time_too_old" };
  return { ok: true, target: { time: Math.min(time, now) } };
}

// ---- the integrity check summary --------------------------------------------------------------------

export interface CheckSummary {
  checked: number;
  violations: number;
  counts: Record<string, number>;
}

/** The most pages the summary reads (a page is hundreds of rows). */
export const MAX_CHECK_PAGES = 10_000;

/** Runs the household's check to the end and totals it. Null when a page fails or the cursor loops. */
export async function summarizeCheck(
  page: (cursor: CheckCursor) => Promise<CheckPage | { error: string }>,
): Promise<CheckSummary | null> {
  const counts: Record<string, number> = {};
  let checked = 0;
  let cursor: CheckCursor = { phase: "items", after: "" };
  const seen = new Set<string>();
  for (let pages = 0; pages < MAX_CHECK_PAGES; pages++) {
    seen.add(JSON.stringify(cursor));
    const answer = await page(cursor);
    if ("error" in answer) return null;
    checked += answer.checked;
    for (const [kind, n] of Object.entries(answer.counts))
      counts[kind] = (counts[kind] ?? 0) + (n ?? 0);
    if (answer.next === null) {
      const violations = Object.values(counts).reduce((a, b) => a + b, 0);
      return { checked, violations, counts };
    }
    if (seen.has(JSON.stringify(answer.next))) return null;
    cursor = answer.next;
  }
  return null;
}

// ---- the orchestration ------------------------------------------------------------------------------

export type ScheduleAnswer =
  | { ok: true; target: string; undo: string; instance: string }
  | { ok: false; error: "unavailable" | "internal" };

export type EpochAnswer =
  | { ok: true; epoch: string }
  | { ok: false; error: "not_ready" | "wipe_incomplete" | "unavailable" | "internal" };

/** One call per step; the route builds these from the household's stub. */
export interface RestoreSteps {
  /** Resolve the target bookmark and schedule the restore for the object's next start. */
  schedule(target: RestoreTarget): Promise<ScheduleAnswer>;
  /** Restart the object. Expected to reject with the abort; resolving or another error is no proof. */
  restart(): Promise<unknown>;
  /** Reach the object again so it starts (and restores). `instance` names the running object. */
  wake(): Promise<{ ok: true; instance: string } | { ok: false; error: string }>;
  /** Give the household a new epoch. */
  newEpoch(): Promise<EpochAnswer>;
  /** The integrity check, totalled; null when it could not be completed. */
  check(): Promise<CheckSummary | null>;
}

export type FailedStep = "restart" | "wake" | "epoch" | "check";

export type RestoreOutcome =
  | { kind: "unavailable" }
  /** Nothing was scheduled, so nothing changed. */
  | { kind: "not-scheduled" }
  | { kind: "done"; target: string; undo: string; epoch: string; check: CheckSummary }
  /** The restore was scheduled; a later step failed. `undo` is always carried. */
  | {
      kind: "partial";
      failed: FailedStep;
      reason?: string;
      target: string;
      undo: string;
      epoch?: string;
    };

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/**
 * The one safe order: schedule, restart, wake, new epoch, check. Once the restore is scheduled every
 * outcome carries `undo`, because the operator needs it whatever fails next. The restart is judged
 * by the object itself: the object that answers the wake must be a different running instance than
 * the one that took the schedule, whatever message the abort produced.
 */
export async function runRestore(
  steps: RestoreSteps,
  target: RestoreTarget,
): Promise<RestoreOutcome> {
  let scheduled: ScheduleAnswer;
  try {
    scheduled = await steps.schedule(target);
  } catch {
    return { kind: "not-scheduled" };
  }
  if (!scheduled.ok) {
    return scheduled.error === "unavailable" ? { kind: "unavailable" } : { kind: "not-scheduled" };
  }
  const { target: resolved, undo, instance } = scheduled;
  const partial = (failed: FailedStep, reason?: string, epoch?: string): RestoreOutcome => ({
    kind: "partial",
    failed,
    ...(reason === undefined ? {} : { reason }),
    target: resolved,
    undo,
    ...(epoch === undefined ? {} : { epoch }),
  });

  let restartError: unknown;
  try {
    await steps.restart();
  } catch (error) {
    restartError = error;
  }
  let woke: Awaited<ReturnType<RestoreSteps["wake"]>>;
  try {
    woke = await steps.wake();
  } catch (error) {
    return partial("wake", nameOf(error));
  }
  if (!woke.ok) return partial("wake", woke.error);
  if (woke.instance === instance) {
    // The object never restarted, so the restore is still waiting for its next start.
    return partial("restart", restartError === undefined ? "not-restarted" : nameOf(restartError));
  }

  let epoch: EpochAnswer;
  try {
    epoch = await steps.newEpoch();
  } catch (error) {
    return partial("epoch", nameOf(error));
  }
  if (!epoch.ok) return partial("epoch", epoch.error);

  let summary: CheckSummary | null;
  try {
    summary = await steps.check();
  } catch {
    summary = null;
  }
  if (summary === null) return partial("check", undefined, epoch.epoch);
  return { kind: "done", target: resolved, undo, epoch: epoch.epoch, check: summary };
}
