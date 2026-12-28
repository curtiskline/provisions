// Shared by the reducer and the item rules: the error for a malformed
// operation and the plain, serialisable value every applied operation returns.

/** A single operation is malformed. Callers quarantine it; unknown targets are NOT invalid. */
export class InvalidOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOperationError";
  }
}

export interface RowRef {
  /**
   * "pointer" rows are item pointers. A pointer row appearing for an ID means
   * that ID no longer names a live item: any item row held for it is gone.
   */
  table: "add" | "item" | "pointer" | "store";
  id: string;
}

interface Applied {
  /** "applied" when at least one stored row changed; otherwise "no-effect". */
  outcome: "applied" | "no-effect";
  /** Rows actually changed, in the order the operation named them. */
  changed: RowRef[];
}

/**
 * An operation that was not applied. Nothing was written. Why:
 *  - "name-taken": a rename whose new name's key another live item owns; the phone can offer to
 *    combine with `ownerItemId`;
 *  - "store-name-taken": a store added or renamed to a name another live store has;
 *  - "store-limit": adding a store would pass a limit (shared/limits.ts). `limit` says which:
 *    "live" (too many stores at once) or "rows" (too many custom store rows kept).
 */
export type NotAppliedReason =
  | { reason: "name-taken"; ownerItemId: string }
  | { reason: "store-name-taken"; ownerStoreId: string }
  | { reason: "store-limit"; limit: "live" | "rows" };

type NotApplied = { outcome: "not-applied"; changed: [] } & NotAppliedReason;

// A Record over every reason: adding a reason to NotAppliedReason makes this fail to compile until
// it is listed here.
const NOT_APPLIED_REASON_SET: Record<NotAppliedReason["reason"], true> = {
  "name-taken": true,
  "store-name-taken": true,
  "store-limit": true,
};

export const NOT_APPLIED_REASONS = Object.keys(
  NOT_APPLIED_REASON_SET,
) as readonly NotAppliedReason["reason"][];

export type ApplyResult = Applied | NotApplied;

export function fail(message: string): never {
  throw new InvalidOperationError(message);
}

export function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function result(changed: RowRef[]): ApplyResult {
  return { outcome: changed.length > 0 ? "applied" : "no-effect", changed };
}
