import { MAX_LIVE_STORES } from "../../shared/limits.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { BUILTIN_STORES, storeNameKey } from "../../shared/stores.ts";

/**
 * Conservative test for "this run contains a situation whose outcome may depend
 * on arrival order". True when any of these hold (anything else is order-independent):
 *  1. Two different item IDs claim the same match key: a proposed name (including the
 *     setup items) or a rename target. Covers duplicate creation, rename collisions, and
 *     a name freed by a rename and taken by someone else.
 *  2. Combine edges (source ID -> target ID) where some source has two edges, or the
 *     edges contain a cycle. Covers opposite combines and rival survivors.
 *  3. A rename aimed at an ID that shares a combine group (ignoring direction) with any
 *     combine edge: renames and combines on one item do not commute.
 *  4. Two different store IDs claim the same store name key: a store-add, a store-rename, or a
 *     built-in's own name (which stays claimed even after a rename: a name freed by a rename and
 *     taken by someone else is the same race). Whichever arrives first keeps the name.
 *  5. So many stores are added that the live cap could be reached.
 * Everything else about stores commutes: set-store and a removal are last-writer-wins or an
 * earliest-stamp minimum, and a rename of a removed store is still stored.
 */
export function orderSensitive(all: Op[]): boolean {
  const claimants = new Map<string, Set<string>>();
  const claim = (name: string, id: string) => {
    const key = matchKey(name);
    claimants.set(key, (claimants.get(key) ?? new Set()).add(id));
  };
  const edges: [string, string][] = [];
  for (const next of all) {
    if (next.type === "add" && next.name !== undefined) claim(next.name, next.itemId);
    if (next.type === "rename") claim(next.name, next.itemId);
    if (next.type === "combine") edges.push([next.sourceId, next.targetId]);
  }
  for (const ids of claimants.values()) if (ids.size > 1) return true;
  if (storeNamesClash(all)) return true;

  const outgoing = new Map<string, string[]>();
  for (const [from, to] of edges) outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
  for (const targets of outgoing.values()) if (targets.length > 1) return true;
  const visiting = new Set<string>();
  const done = new Set<string>();
  const cyclic = (id: string): boolean => {
    if (done.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    const found = (outgoing.get(id) ?? []).some(cyclic);
    visiting.delete(id);
    done.add(id);
    return found;
  };
  if ([...outgoing.keys()].some(cyclic)) return true;

  const grouped = new Set(edges.flat());
  return all.some((next) => next.type === "rename" && grouped.has(next.itemId));
}

function storeNamesClash(all: Op[]): boolean {
  const claimants = new Map<string, Set<string>>();
  const claim = (name: string, id: string) => {
    const key = storeNameKey(name.replace(/\s+/g, " ").trim());
    claimants.set(key, (claimants.get(key) ?? new Set()).add(id));
  };
  for (const builtin of BUILTIN_STORES) claim(builtin.name, builtin.id);
  const added = new Set<string>();
  for (const next of all) {
    if (next.type === "store-add") {
      claim(next.name, next.storeId);
      added.add(next.storeId);
    }
    if (next.type === "store-rename") claim(next.name, next.storeId);
  }
  if (added.size + BUILTIN_STORES.length >= MAX_LIVE_STORES) return true;
  return [...claimants.values()].some((ids) => ids.size > 1);
}
