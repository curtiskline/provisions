// Device facts: the random device ID, device time, the device-local date and the UTC offset.
// Time is injectable (DeviceClock) so tests control it. Nothing here touches storage.

import type { ViewTime } from "../../shared/views.ts";

export interface DeviceClock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Minutes EAST of UTC at the given time (UTC+2 is 120). */
  utcOffsetMinutes(ms: number): number;
}

/** The real clock and the time zone of the phone. */
export const systemClock: DeviceClock = {
  now: () => Date.now(),
  // getTimezoneOffset is minutes WEST of UTC, and takes daylight saving into account for that date.
  utcOffsetMinutes: (ms) => -new Date(ms).getTimezoneOffset() || 0,
};

/** A random ID (operation, add, item or device). */
export function randomId(): string {
  return crypto.randomUUID();
}

/** The device-local date, YYYY-MM-DD, at `ms`. */
export function localDateAt(ms: number, utcOffsetMinutes: number): string {
  return new Date(ms + utcOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** "Now" and the time zone, in the form the view functions take. */
export function viewTimeOf(clock: DeviceClock): ViewTime {
  return { nowMs: clock.now(), utcOffsetMinutes: (ms) => clock.utcOffsetMinutes(ms) };
}

/**
 * Ask the browser to keep this site's storage. Called by the app shell after first sign-in, never
 * by the store itself. False when the browser says no or has no such call.
 */
export async function requestPersistence(): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || navigator.storage?.persist === undefined) return false;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
