import { expect } from "vitest";
import { checkWholeSet, type InvariantLookups, type Violation } from "../../shared/invariants.ts";
import { resolveId } from "../../shared/items.ts";
import type { Snapshot } from "./memory-store.ts";

/** The lookups a snapshot offers: plain maps over its rows. */
function lookupsOf(state: Snapshot): InvariantLookups {
  const items = new Map(state.items.map((item) => [item.id, item]));
  const pointers = new Map(state.pointers.map((p) => [p.id, p.target]));
  const keys = new Map(state.keys);
  return {
    item: (id) => items.get(id),
    pointerTarget: (id) => pointers.get(id),
    keyOwner: (key) => keys.get(key),
    stores: () => state.stores,
  };
}

/**
 * Violations of the item invariants from the plan as {kind, ids} (none when the state is sound).
 * The checks themselves are in shared/invariants.ts, the same functions the Worker's data check runs.
 */
export function itemInvariantProblems(
  state: Snapshot,
  options: { addsResolve?: boolean } = {},
): Violation[] {
  return checkWholeSet(
    {
      items: state.items,
      pointers: state.pointers,
      adds: state.adds,
      stores: state.stores,
      keyEntries: state.keys.map(([key, itemId]) => ({ key, itemId })),
    },
    lookupsOf(state),
    { adds: options.addsResolve ?? true },
  );
}

/** The same violations as readable strings (none when the state is sound). */
export function itemInvariantViolations(
  state: Snapshot,
  options: { addsResolve?: boolean } = {},
): string[] {
  return itemInvariantProblems(state, options).map(
    (violation) => `${violation.kind}: ${violation.ids.join(", ")}`,
  );
}

export function assertItemInvariants(
  state: Snapshot,
  options: { addsResolve?: boolean } = {},
): void {
  expect(itemInvariantViolations(state, options)).toEqual([]);
}

/** The live item ID an ID stands for in a snapshot. */
export function resolvedIn(state: Snapshot, id: string): string | undefined {
  const pointers = new Map(state.pointers.map((p) => [p.id, p.target]));
  return resolveId(id, (pid) => pointers.get(pid));
}
