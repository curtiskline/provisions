// The words and small rules of Settings → Connect Claude. The shared messages (a call that came to
// nothing, a call the server answered oddly, the daily limit) are the Household section's own, so
// the two read the same.
import { MCP_PATH } from "../../shared/connector-key.ts";

export { SOMETHING_WENT_WRONG } from "./householdForms.ts";

/** The daily limit is a rolling 24 hours, so the message says so. */
export const KEY_LIMIT = "That's the limit for now. Try again in 24 hours.";
/** The key's dates could not be read again after a change. */
export const STATE_NOT_REFRESHED = "The key's details could not be refreshed.";
/** A make or replace got no answer: a key may exist that this phone never saw. */
export const KEY_UNCONFIRMED =
  "No answer came back, so we can't tell whether a new key was made. An earlier key may have stopped working. If this page now shows a key you haven't seen, replace it.";
/** Read again after KEY_UNCONFIRMED: there was no key and still is none. */
export const KEY_REREAD_NO_NEW_KEY = "No new key was made.";
/** Read again after KEY_UNCONFIRMED: the key is the same one as before. */
export const KEY_REREAD_OLD_STILL_WORKS = "No new key was made. Your earlier key still works.";
/** Read again after KEY_UNCONFIRMED: a key was made that nobody saw. */
export const KEY_REREAD_NEW_KEY =
  "A new key was made, but it could not be shown. Any earlier key has stopped working. Tap Replace key to make one you can see.";
/** Back, Escape or closing Settings was tried while the new key was still on screen. */
export const KEY_LEAVE_WARNING =
  "This key can't be shown again. Copy it first, then choose Done. Going back again leaves without it.";

/** A call could not be made. The Household section says the same about itself. */
export const NEEDS_CONNECTION = "Connecting Claude needs a connection.";
/** What a person is told the moment a key is shown. */
export const KEY_ONCE = "This key can't be shown again. Copy it now and paste it into Claude.";
export const COPIED = "Copied.";
export const COPY_REFUSED = "Your phone would not copy it. The key is selected: copy it by hand.";
export const KEY_MADE = "New key made. It is shown below, once.";
export const KEY_REPLACED = "New key made. The old key no longer works. It is shown below, once.";
export const KEY_REVOKED = "Key revoked. Claude can no longer use it.";

/** The address Claude is given to call: this deployment's connector route. */
export const connectorAddress = (origin: string): string => `${origin}${MCP_PATH}`;

/** A day as the person's phone writes it. */
export function dayText(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });
}
