// The words and small rules of Settings → Connect Claude. The shared messages (a call that came to
// nothing, a call the server answered oddly, the daily limit) are the Household section's own, so
// the two read the same.
import { MCP_PATH } from "../../shared/connector-key.ts";

export {
  INVITE_LIMIT as KEY_LIMIT,
  LIST_NOT_REFRESHED as STATE_NOT_REFRESHED,
  SOMETHING_WENT_WRONG,
} from "./householdForms.ts";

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
