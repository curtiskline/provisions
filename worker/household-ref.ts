// The one way to reach a household's Durable Object. `householdStub` is the ONLY place in worker/
// that touches `env.HOUSEHOLD` (a test greps for it), and it takes a `HouseholdId`, a branded string
// that can be made only here and only from something that was checked:
//
//   householdIdOfMember   a member row (the session check, and the connector's key resolution, which
//                         reaches the household through the key holder's member row)
//   householdIdOfRow      a `household` row just read from D1 (the admin pages' counts)
//   existingHouseholdId   the admin tool's household parameter, checked against the `household` table
//                         in D1 BEFORE any object is reached (`getByName` on an unknown name would
//                         create an empty object)
//
// The first household's id is FIRST_HOUSEHOLD_ID, which is the name the single-household Worker's one
// object already has, so nothing about its data moves.

import { isHouseholdId } from "../shared/household-rules.ts";
import type { Env } from "./env.ts";
import type { Household } from "./household.ts";
import { getHousehold, type Membership } from "./households.ts";

declare const householdIdBrand: unique symbol;
/** The id of a household that exists, in a form only this file can produce. */
export type HouseholdId = string & { readonly [householdIdBrand]: true };

/** The household a member row names. The row is the proof: callers never pass an id a client chose. */
export function householdIdOfMember(membership: Pick<Membership, "householdId">): HouseholdId {
  return membership.householdId as HouseholdId;
}

/** The household a `household` row read from D1 names (the admin pages, which pass rows they just read). */
export function householdIdOfRow(row: { id: string }): HouseholdId {
  return row.id as HouseholdId;
}

/** The id as an id of a household that exists in D1, or null (malformed, or no such household). */
export async function existingHouseholdId(
  db: D1Database,
  raw: unknown,
): Promise<HouseholdId | null> {
  if (typeof raw !== "string" || !isHouseholdId(raw)) return null;
  return (await getHousehold(db, raw)) === null ? null : (raw as HouseholdId);
}

/** What `householdStub` needs of the environment. */
export type HouseholdBinding = Pick<Env, "HOUSEHOLD">;

export type HouseholdStub = DurableObjectStub<Household>;

/** The household's object. The id's name is the object's name. */
export function householdStub(env: HouseholdBinding, id: HouseholdId): HouseholdStub {
  return env.HOUSEHOLD.getByName(id);
}
