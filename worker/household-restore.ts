// Restoring one household's object to an earlier moment (the admin route household/restore-to).
//
// Pure helpers with no Cloudflare imports, so they run in a plain test: validating what the operator
// asked for, the seam over the three point-in-time-recovery calls of `ctx.storage`, and the
// orchestration of the steps in their one safe order. Nothing here reaches an object by itself: the
// route builds `RestoreSteps` from the household's stub, so the order and every failure path can be
// tested with fakes.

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

/** The exact wording the local runtime and the test pool throw for these calls. */
export const LOCAL_RUNTIME_MESSAGE = "storage back-end does not implement point-in-time recovery";

/**
 * Two other messages of Cloudflare's own, seen on a real deployment (a staging copy, 2026-12-29), both
 * thrown as a plain `Error`, and matched with `includes` on the message text:
 * - `getBookmarkForTime` for a time shortly after a household was made, although the household had been
 *   made and written to about a minute before that time. A new household's restore history can start
 *   a few minutes after it is made; a time two minutes later worked.
 * - `onNextSessionRestoreBookmark` given a bookmark printed for ANOTHER household. Nothing was restored.
 */
export const BEFORE_HISTORY_MESSAGE = "Requested time is before this database existed.";
export const BOOKMARK_REFUSED_MESSAGE = "Bookmark is not valid for this object.";

/** What the object answers for each of the two recognised refusals, and the message that means it. */
export const REFUSAL_MESSAGES = {
  "before-history": BEFORE_HISTORY_MESSAGE,
  "bookmark-refused": BOOKMARK_REFUSED_MESSAGE,
} as const;
export type Refusal = keyof typeof REFUSAL_MESSAGES;

/** True when the error is an `Error` whose message holds the platform's wording for this refusal. */
export const isRefusal = (error: unknown, refusal: Refusal): boolean =>
  error instanceof Error && error.message.includes(REFUSAL_MESSAGES[refusal]);

/** An error's message cut to 300 characters, for a log line about a platform call. */
export const messageOf = (error: unknown): string | undefined =>
  error instanceof Error ? error.message.slice(0, 300) : undefined;

/**
 * True only for the local runtime's own message for these calls, or this file's own error. A real
 * Cloudflare error that merely says "not available" or "not supported" is a failure of the call.
 */
export function isUnavailable(error: unknown): boolean {
  if (error instanceof PitrUnavailable) return true;
  return error instanceof Error && error.message.includes(LOCAL_RUNTIME_MESSAGE);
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

// ---- the orchestration ------------------------------------------------------------------------------

export type ScheduleAnswer =
  | { ok: true; target: string; undo: string; instance: string }
  /** `unknown`: a storage call threw after the restore may have been scheduled. */
  | { ok: false; error: "unavailable" | "internal" | "unknown" | Refusal };

export type EpochAnswer =
  | { ok: true; epoch: string }
  | { ok: false; error: "not_ready" | "wipe_incomplete" | "unavailable" | "internal" };

/** The waits before the three more tries of the wake, in milliseconds. */
export const WAKE_RETRY_DELAYS_MS = [250, 500, 1000] as const;

/** One call per step; the route builds these from the household's stub. */
export interface RestoreSteps {
  /** Resolve the target bookmark and schedule the restore for the object's next start. */
  schedule(target: RestoreTarget): Promise<ScheduleAnswer>;
  /** Called as soon as both bookmarks exist, so a request that dies later still leaves them in the logs. */
  scheduled(target: string, undo: string): void;
  /** Restart the object. Expected to reject with the abort; resolving or another error is no proof. */
  restart(): Promise<unknown>;
  /** Wait. Injected so tests do not sleep. */
  sleep(ms: number): Promise<void>;
  /** Reach the object again (through a fresh stub) so it starts and restores. `instance` names the running object. */
  wake(): Promise<{ ok: true; instance: string } | { ok: false; error: string }>;
  /** Give the household a new epoch. */
  newEpoch(): Promise<EpochAnswer>;
}

export type FailedStep = "restart" | "wake" | "epoch";

export type RestoreOutcome =
  | { kind: "unavailable" }
  /** The object answered that it did not schedule: nothing changed. */
  | { kind: "not-scheduled" }
  /** Cloudflare refused the time (before this household's history starts): nothing changed. */
  | { kind: "before-history" }
  /** Cloudflare refused the bookmark (not this household's): nothing changed. */
  | { kind: "bookmark-refused" }
  /** The schedule call threw, or its answer was lost: a restore may be waiting, with no undo known. */
  | { kind: "schedule-unknown" }
  | { kind: "done"; target: string; undo: string; epoch: string }
  /** The restore was scheduled; a later step failed. `undo` is always carried. */
  | {
      kind: "partial";
      failed: FailedStep;
      reason?: string;
      /** The platform's own words for the error that was thrown, cut to 300 characters; for the log only. */
      message?: string;
      target: string;
      undo: string;
    };

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/**
 * The one safe order: schedule, restart, wake, new epoch. Once the restore is scheduled every outcome
 * carries `undo`. The restart is judged by the object itself: the object that answers the wake must
 * be a different running instance than the one that took the schedule, whatever message the abort
 * produced. A wake that throws or names the same instance is tried again after 250, 500 and 1000 ms.
 */
export async function runRestore(
  steps: RestoreSteps,
  target: RestoreTarget,
): Promise<RestoreOutcome> {
  let scheduled: ScheduleAnswer;
  try {
    scheduled = await steps.schedule(target);
  } catch {
    return { kind: "schedule-unknown" };
  }
  if (!scheduled.ok) {
    if (scheduled.error === "unavailable") return { kind: "unavailable" };
    if (scheduled.error === "before-history") return { kind: "before-history" };
    if (scheduled.error === "bookmark-refused") return { kind: "bookmark-refused" };
    return scheduled.error === "unknown" ? { kind: "schedule-unknown" } : { kind: "not-scheduled" };
  }
  const { target: resolved, undo, instance } = scheduled;
  try {
    steps.scheduled(resolved, undo);
  } catch {
    // Logging must never stop a restore that is already scheduled.
  }
  const partial = (failed: FailedStep, reason?: string, message?: string): RestoreOutcome => ({
    kind: "partial",
    failed,
    ...(reason === undefined ? {} : { reason }),
    ...(message === undefined ? {} : { message }),
    target: resolved,
    undo,
  });

  let restartError: unknown;
  try {
    await steps.restart();
  } catch (error) {
    restartError = error;
  }

  let lastReason = restartError === undefined ? "not-restarted" : nameOf(restartError);
  let lastMessage = messageOf(restartError);
  let restarted = false;
  for (let attempt = 0; attempt <= WAKE_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await steps.sleep(WAKE_RETRY_DELAYS_MS[attempt - 1] as number);
    try {
      const woke = await steps.wake();
      if (!woke.ok) return partial("wake", woke.error);
      if (woke.instance !== instance) {
        restarted = true;
        break;
      }
      lastReason = "same-instance";
    } catch (error) {
      lastReason = nameOf(error);
      lastMessage = messageOf(error);
    }
  }
  if (!restarted) {
    // The object never answered as a new instance: the restore may still be waiting.
    return partial("restart", lastReason, lastMessage);
  }

  let epoch: EpochAnswer;
  try {
    epoch = await steps.newEpoch();
  } catch (error) {
    return partial("epoch", nameOf(error), messageOf(error));
  }
  if (!epoch.ok) return partial("epoch", epoch.error);
  return { kind: "done", target: resolved, undo, epoch: epoch.epoch };
}
