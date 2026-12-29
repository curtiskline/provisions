// The list as the person sees it: a held copy of the store's list that does not move under a
// finger. It re-reads the store when the data changes, unless a pointer is down on the list (or was
// released a moment ago) or the sync engine is catching up; the re-read then happens as soon as
// that ends. The person's own action shows once it is on disk (`localAction`). The overnight clear at 04:00
// device-local time is picked up by a timer to the next boundary and when the page is shown again.

import { useCallback, useEffect, useRef, useState } from "react";
import type { GroupedLines } from "../../shared/stores.ts";
import { clearCutoff, type ListLine, type ViewTime } from "../../shared/views.ts";
import { useEngineSnapshot, useStore, useStoreSnapshot } from "../app-context.tsx";

export interface SteadyTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const defaultTimers: SteadyTimers = {
  set: (callback, ms) => window.setTimeout(callback, ms),
  clear: (handle) => window.clearTimeout(handle as number),
};

/** How long after a pointer is released the list stays put (a tap's click arrives after it). */
export const GRACE_MS = 300;
const HOUR_MS = 3_600_000;
const MAX_TIMER_MS = 2_000_000_000;
/** After a timer fires, the next one is never closer than this (no spin if a time zone surprises). */
export const MIN_RESCHEDULE_MS = 60_000;

/**
 * The next 04:00 device-local instant after `time.nowMs`. A day is not always 24 hours (clocks go
 * back or forward), so this does not add a day to the last cutoff: it asks `clearCutoff` at every
 * hour for the next 26 and takes the first value that is later than now. Some sample lands in the
 * hour after the boundary, and there `clearCutoff` IS that boundary.
 */
export function nextClearBoundary(time: ViewTime): number {
  let next = Number.POSITIVE_INFINITY;
  for (let hours = 1; hours <= 26; hours++) {
    const cutoff = clearCutoff({ ...time, nowMs: time.nowMs + hours * HOUR_MS });
    if (cutoff > time.nowMs && cutoff < next) next = cutoff;
  }
  return next;
}

export interface SteadyOptions {
  timers?: SteadyTimers;
  graceMs?: number;
}

export interface SteadyList {
  lines: ListLine[];
  /** The same lines in store sections, read together with them so the two never disagree. */
  grouped: GroupedLines;
  /** Call right after the person's own store action: shows the result immediately. */
  localAction(): void;
  /** Spread onto the element that wraps the list. */
  touchProps: { onPointerDown: () => void };
}

export function useSteadyList(options: SteadyOptions = {}): SteadyList {
  const store = useStore();
  const { dataVersion } = useStoreSnapshot();
  const { catchingUp } = useEngineSnapshot();
  const timers = options.timers ?? defaultTimers;
  const graceMs = options.graceMs ?? GRACE_MS;
  const timersRef = useRef(timers);
  timersRef.current = timers;

  // The lines and their store sections are read together, once per refresh (not per render).
  const read = useCallback(() => {
    const lines = store.getList();
    return { lines, grouped: store.groupLines(lines) };
  }, [store]);
  const [held, setHeld] = useState(() => ({ ...read(), version: dataVersion, tick: 0 }));
  // Bumped by the 04:00 timer and by the page becoming visible: the clock moved, not the data.
  const [tick, setTick] = useState(0);
  // True from pointerdown until a short while after pointerup/pointercancel.
  const [touching, setTouching] = useState(false);
  const graceTimer = useRef<unknown>(null);

  const clearGrace = useCallback(() => {
    if (graceTimer.current !== null) timersRef.current.clear(graceTimer.current);
    graceTimer.current = null;
  }, []);

  const onPointerDown = useCallback(() => {
    clearGrace();
    setTouching(true);
  }, [clearGrace]);

  useEffect(() => {
    const released = () => {
      clearGrace();
      graceTimer.current = timersRef.current.set(() => {
        graceTimer.current = null;
        setTouching(false);
      }, graceMs);
    };
    window.addEventListener("pointerup", released);
    window.addEventListener("pointercancel", released);
    return () => {
      window.removeEventListener("pointerup", released);
      window.removeEventListener("pointercancel", released);
      clearGrace();
    };
  }, [graceMs, clearGrace]);

  // The refresh: whenever the data or the clock moved and nothing holds the list.
  const holding = touching || catchingUp;
  useEffect(() => {
    if (holding) return;
    if (held.version === dataVersion && held.tick === tick) return;
    setHeld({ ...read(), version: dataVersion, tick });
  }, [holding, dataVersion, tick, held.version, held.tick, read]);

  // The overnight clear: a timer to the next 04:00 boundary, and a re-read on becoming visible.
  useEffect(() => {
    let handle: unknown = null;
    const schedule = (afterFire: boolean) => {
      if (handle !== null) timersRef.current.clear(handle);
      const time = store.viewTime();
      const wanted = nextClearBoundary(time) - time.nowMs;
      const floor = afterFire ? MIN_RESCHEDULE_MS : 1000;
      const delay = Math.min(
        Math.max(Number.isFinite(wanted) ? wanted : MAX_TIMER_MS, floor),
        MAX_TIMER_MS,
      );
      handle = timersRef.current.set(() => {
        handle = null;
        setTick((n) => n + 1);
        schedule(true);
      }, delay);
    };
    const shown = () => {
      if (document.visibilityState === "hidden") return;
      setTick((n) => n + 1);
      schedule(false);
    };
    schedule(false);
    document.addEventListener("visibilitychange", shown);
    return () => {
      document.removeEventListener("visibilitychange", shown);
      if (handle !== null) timersRef.current.clear(handle);
    };
  }, [store]);

  // The person's own action shows as soon as it is on disk (one commit, a few milliseconds), never
  // before: what the screen shows is what a reload would show.
  const localAction = useCallback(() => {
    const show = () => setHeld({ ...read(), version: store.getSnapshot().dataVersion, tick });
    store.whenPersisted().then(show, show);
  }, [store, tick, read]);

  return { lines: held.lines, grouped: held.grouped, localAction, touchProps: { onPointerDown } };
}
