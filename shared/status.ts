import type { AddRow, Check } from "./model.ts";

export type AddStatus = "checked" | "removed" | "open";

/** The uncancelled checks, in (stamp, id) order (earliest first). */
export function standingChecks(add: AddRow): Check[] {
  return add.checks.filter((check) => !add.cancelled.includes(check.id));
}

/** Checked while any check stands; otherwise removed if removed; otherwise open. */
export function status(add: AddRow): AddStatus {
  if (standingChecks(add).length > 0) return "checked";
  if (add.removedStamp !== null) return "removed";
  return "open";
}

export interface Purchase {
  itemId: string;
  /** Device-local date of the earliest standing check. */
  date: string;
  /** Device time (ms) of that check, for the overnight-hide rule. */
  deviceTime: number;
}

/** The purchase this add stands for, or null unless the add is checked. */
export function purchase(add: AddRow): Purchase | null {
  const first = standingChecks(add)[0];
  if (first === undefined) return null;
  return { itemId: add.itemId, date: first.date, deviceTime: first.deviceTime };
}
