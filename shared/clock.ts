// Ordering clock: a hybrid logical clock. A stamp is a plain string that
// orders correctly under ordinary string comparison (`a < b`), because every
// part before the device ID has a fixed width:
//
//   <physical ms, 15 decimal digits>.<counter, 12 hex digits>.<device ID>
//
// The clock state is a plain value the caller persists (highest physical time
// and counter issued or seen). There are no globals and no reads of the wall
// clock; the caller passes the current time in.

export interface ClockState {
  /** Highest physical milliseconds issued or absorbed. */
  ms: number;
  /** Logical counter within that millisecond. */
  counter: number;
}

export interface ParsedStamp {
  ms: number;
  counter: number;
  deviceId: string;
}

const MS_DIGITS = 15;
const COUNTER_DIGITS = 12;
const STAMP_PATTERN = /^(\d{15})\.([0-9a-f]{12})\.(.+)$/;

export const INITIAL_CLOCK: ClockState = { ms: 0, counter: 0 };

export function formatStamp(ms: number, counter: number, deviceId: string): string {
  return `${String(ms).padStart(MS_DIGITS, "0")}.${counter.toString(16).padStart(COUNTER_DIGITS, "0")}.${deviceId}`;
}

/** Null when the text is not a well-formed stamp. */
export function parseStamp(stamp: string): ParsedStamp | null {
  const match = STAMP_PATTERN.exec(stamp);
  if (match === null) return null;
  return {
    ms: Number(match[1]),
    counter: Number.parseInt(match[2] as string, 16),
    deviceId: match[3] as string,
  };
}

/**
 * Issue the next stamp. It is strictly greater than every stamp this state has
 * issued or absorbed, even if `now` went backwards.
 */
export function issueStamp(
  state: ClockState,
  now: number,
  deviceId: string,
): { stamp: string; state: ClockState } {
  const next: ClockState =
    now > state.ms ? { ms: now, counter: 0 } : { ms: state.ms, counter: state.counter + 1 };
  return { stamp: formatStamp(next.ms, next.counter, deviceId), state: next };
}

/** Fold a stamp seen from elsewhere into the state. Malformed stamps are ignored. */
export function absorbStamp(state: ClockState, remote: string): ClockState {
  const parsed = parseStamp(remote);
  if (parsed === null) return state;
  if (parsed.ms > state.ms || (parsed.ms === state.ms && parsed.counter > state.counter)) {
    return { ms: parsed.ms, counter: parsed.counter };
  }
  return state;
}

// Clamping keeps a device's own stamps in order by moving the amount cut from
// the physical part into the counter: counter' = excess * 2^20 + counter.
const CLAMP_COUNTER_BITS = 2 ** 20;
const MAX_CLAMP_EXCESS = 2 ** 27;

/**
 * Server helper: if the physical part is more than `maxAheadMs` after `now`,
 * pull it back to `now + maxAheadMs`. The amount cut is folded into the
 * counter, so two stamps from one device keep their order (a smaller counter
 * is never smaller than a larger cut). Device ID is unchanged.
 *
 * Order is kept exactly for excess below 2^27 ms (about 37 hours) and counters
 * below 2^20. From 2^27 ms on the excess no longer fits, so the counter becomes
 * 2^27 * 2^20 + `position`, where `position` is the operation's place in its
 * request: one request carries one device's operations oldest first and shares
 * one `now`, so the order inside it is kept, and every stamp of a saturated
 * operation sorts after every unsaturated one (an earlier operation of the same
 * device has the smaller excess). Across requests the physical part, now +
 * `maxAheadMs`, grows with the server's clock. The largest counter is a little
 * above 2^47, inside the 12 hex digits with room for a phone to add one.
 */
export function clampStamp(stamp: string, now: number, maxAheadMs: number, position = 0): string {
  const parsed = parseStamp(stamp);
  if (parsed === null) return stamp;
  const limit = now + maxAheadMs;
  if (parsed.ms <= limit) return stamp;
  const excess = parsed.ms - limit;
  const counter =
    excess >= MAX_CLAMP_EXCESS
      ? MAX_CLAMP_EXCESS * CLAMP_COUNTER_BITS + Math.min(position, CLAMP_COUNTER_BITS - 1)
      : excess * CLAMP_COUNTER_BITS + Math.min(parsed.counter, CLAMP_COUNTER_BITS - 1);
  return formatStamp(limit, counter, parsed.deviceId);
}
