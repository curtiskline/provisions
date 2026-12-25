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
  table: "add" | "item" | "pointer";
  id: string;
}

interface Applied {
  /** "applied" when at least one stored row changed; otherwise "no-effect". */
  outcome: "applied" | "no-effect";
  /** Rows actually changed, in the order the operation named them. */
  changed: RowRef[];
}

/**
 * A rename that was not applied because another live item owns the new name's
 * key. Nothing was written. The phone can offer to combine with `ownerItemId`.
 */
interface NotApplied {
  outcome: "not-applied";
  changed: [];
  reason: "name-taken";
  ownerItemId: string;
}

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
