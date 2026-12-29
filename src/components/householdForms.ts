// What the household screen refuses at once. The name rule is the server's own
// (shared/household-rules.ts), so a refusal here is one the server would have made too.
import { cleanHouseholdName, MAX_HOUSEHOLD_NAME_LENGTH } from "../../shared/household-rules.ts";

export type HouseholdNameCheck = { ok: true; name: string } | { ok: false; error: string };

/** The one line under the section when a call could not be made. */
export const NEEDS_CONNECTION = "Household settings need a connection.";
/** A call was answered, but not in a way that means anything to the person (a 5xx, an unknown answer). */
export const SOMETHING_WENT_WRONG = "Something went wrong. Try again.";
/** The person's role changed since the view loaded (a 403 `forbidden`); the view is read again. */
export const ONLY_THE_OWNER = "Only the owner can do that.";
/** A change was made but the list could not be read again afterwards. */
export const LIST_NOT_REFRESHED = "The list could not be refreshed.";
/** After an invitation was accepted by the server: the same words whoever the address is. */
export const INVITE_SENT =
  "If that address can be invited, an email is on its way. They sign in with that address.";
export const INVITE_LIMIT = "That's the limit for now. Try again tomorrow.";
export const NAME_REFUSED = "That name can't be used. Use letters, numbers and spaces.";
export const OWNER_STAYS = "The owner can't be removed.";

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** Checks a typed household name: cleaned as the server cleans it, or why not. */
export function checkHouseholdName(typed: string): HouseholdNameCheck {
  const name = cleanHouseholdName(typed);
  if (name !== null) return { ok: true, name };
  const plain = collapse(typed);
  if (plain === "") return { ok: false, error: "Enter a name." };
  if (Array.from(plain).length > MAX_HOUSEHOLD_NAME_LENGTH) {
    return {
      ok: false,
      error: `Keep the name to ${MAX_HOUSEHOLD_NAME_LENGTH} characters or fewer.`,
    };
  }
  return { ok: false, error: NAME_REFUSED };
}
