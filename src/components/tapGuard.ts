// A finger that taps twice quickly means the SAME thing twice (a double tap, a nervous second
// press), but after the first tap the screen may already have moved: a checked row left its place,
// a search result was replaced by the grid. This remembers when the person's own action last moved
// the screen, so a pointer tap a moment later can be ignored instead of landing on a neighbour.
//
// Keyboard (and assistive) activations carry no such risk and are never held back: a click with
// `detail === 0` is not a finger.

import { useCallback, useEffect, useRef } from "react";

/** How long after an action that moved the screen a finger's tap in the same place is ignored. */
export const TAP_GUARD_MS = 350;
/** Taps closer together than this count as the same place (about one row or tile). */
export const TAP_GUARD_PX = 48;

export interface TapGuard {
  /** The screen just moved because of the person's own action. */
  mark(): void;
  /** Should this activation be ignored? `pointer` is true for a finger or mouse click. */
  blocked(pointer: boolean): boolean;
}

type Point = { x: number; y: number };

/**
 * Only a second tap in the SAME PLACE is held back: someone checking off two different rows quickly
 * meant both. The place is where the finger last went down, read from the window so rows and tiles
 * need not pass coordinates around.
 */
export function useTapGuard(now: () => number): TapGuard {
  const last = useRef(Number.NEGATIVE_INFINITY);
  const down = useRef<Point>({ x: 0, y: 0 });
  const marked = useRef<Point>({ x: 0, y: 0 });

  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      down.current = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, []);

  const mark = useCallback(() => {
    last.current = now();
    marked.current = down.current;
  }, [now]);
  const blocked = useCallback(
    (pointer: boolean) => {
      if (!pointer) return false;
      const since = now() - last.current;
      if (since < 0 || since >= TAP_GUARD_MS) return false;
      const dx = down.current.x - marked.current.x;
      const dy = down.current.y - marked.current.y;
      return Math.hypot(dx, dy) < TAP_GUARD_PX;
    },
    [now],
  );
  return { mark, blocked };
}

/** A click from a finger or mouse has a positive `detail`; Enter and Space on a button give 0. */
export const isPointerClick = (event: { detail: number }): boolean => event.detail > 0;
