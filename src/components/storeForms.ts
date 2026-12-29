// What the store forms refuse at once, before any operation is queued. The same rules the server
// applies (shared/store-rules.ts), so a refusal here is one the server would have made too.
import { MAX_LIVE_STORES } from "../../shared/limits.ts";
import {
  cleanStoreName,
  type LiveStore,
  MAX_STORE_NAME_LENGTH,
  storeNameKey,
} from "../../shared/stores.ts";

export type StoreNameCheck = { ok: true; name: string } | { ok: false; error: string };

/** The one line shown when a change to stores could not be queued. */
export const SAVE_FAILED = "Couldn't save that. Try again.";
export const NAME_TAKEN = "A store with that name already exists. Choose another name.";
/** Added to a server notice about a taken name when there is no "Move them" button. */
export const USE_ANOTHER_NAME = "Use another name.";
export const STORE_LIMIT = `You have ${MAX_LIVE_STORES} stores, the most allowed. Remove one first.`;

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Checks a typed store name. `renaming` is the store being renamed (it may keep its own name, in
 * any case); leave it out when adding, which is also the only case the limit on stores applies to.
 */
export function checkStoreName(
  typed: string,
  live: readonly LiveStore[],
  renaming?: string,
): StoreNameCheck {
  const name = cleanStoreName(typed);
  if (name === null) {
    const plain = collapse(typed);
    if (plain === "") return { ok: false, error: "Enter a name." };
    if (plain.length > MAX_STORE_NAME_LENGTH) {
      return { ok: false, error: `Keep the name to ${MAX_STORE_NAME_LENGTH} characters or fewer.` };
    }
    return { ok: false, error: "Use at least one letter or number." };
  }
  const key = storeNameKey(name);
  if (live.some((store) => store.id !== renaming && store.nameKey === key)) {
    return { ok: false, error: NAME_TAKEN };
  }
  if (renaming === undefined && live.length >= MAX_LIVE_STORES) {
    return { ok: false, error: STORE_LIMIT };
  }
  return { ok: true, name };
}
