// "Who may act" for the request paths: the allow-list is a secondary gate (`listPermits`), and the
// member row decides. Every lookup that can find nobody goes through `lookEnsureLook`, so a deployment
// upgraded from the single-household Worker gets its first household (from the allow-list) on the
// first request that needs it, and no path can forget to look again afterwards. Nothing here caches:
// every call reads D1.

import { listPermits } from "./allowlist.ts";
import type { AuthMembership } from "./auth.ts";
import {
  deleteOrphanAccount,
  ensureFirstHousehold,
  getMembership,
  hasUsableInvite,
  isMemberAddress,
  joinWithInvite,
  type Membership,
} from "./households.ts";

/**
 * Looks; if that finds nothing, runs the first-household step (one cheap read when there is nothing
 * to do) and looks once more. `look` returns null for "nobody found".
 */
export async function lookEnsureLook<T>(
  db: D1Database,
  rawAllowList: string | undefined | null,
  look: () => Promise<T | null>,
): Promise<T | null> {
  const found = await look();
  if (found !== null) return found;
  await ensureFirstHousehold(db, rawAllowList);
  return look();
}

/** The household a user belongs to, after the first-household step if they had none. */
export const membershipOf = (
  db: D1Database,
  rawAllowList: string | undefined | null,
  userId: string,
): Promise<Membership | null> => lookEnsureLook(db, rawAllowList, () => getMembership(db, userId));

/** The membership of the `user` row with this address (normalised by the caller), through its member row. */
async function membershipOfAddressNow(db: D1Database, email: string): Promise<Membership | null> {
  const row = await db
    .prepare(
      `SELECT m."household_id", m."role" FROM "user" u JOIN "member" m ON m."user_id" = u."id"
       WHERE lower(u."email") = ?1 LIMIT 1`,
    )
    .bind(email.trim().toLowerCase())
    .first<{ household_id: string; role: Membership["role"] }>();
  return row === null ? null : { householdId: row.household_id, role: row.role };
}

/** The membership of the account with this address, after the first-household step. Null: nobody. */
export const membershipOfAddress = (
  db: D1Database,
  rawAllowList: string | undefined | null,
  email: string,
): Promise<Membership | null> =>
  lookEnsureLook(db, rawAllowList, () => membershipOfAddressNow(db, email));

/**
 * Whether an address may be sent a sign-in code or be given an account: the allow-list permits it
 * AND it is a member's address or has a usable invitation (after the first-household step).
 */
export async function mayStartSignIn(
  db: D1Database,
  rawAllowList: string | undefined | null,
  email: string,
): Promise<boolean> {
  if (!listPermits(rawAllowList, email)) return false;
  const known = await lookEnsureLook(db, rawAllowList, async () =>
    (await isMemberAddress(db, email)) || (await hasUsableInvite(db, email)) ? true : null,
  );
  return known === true;
}

/** The real `AuthMembership` for a request, over D1. */
export function authMembership(
  db: D1Database,
  rawAllowList: string | undefined | null,
): AuthMembership {
  return {
    mayStartSignIn: (email) => mayStartSignIn(db, rawAllowList, email),
    membershipOf: (userId) => membershipOf(db, rawAllowList, userId),
    join: (userId, email) => joinWithInvite(db, userId, email),
    deleteOrphan: (userId) => deleteOrphanAccount(db, userId),
  };
}
