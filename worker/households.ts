// Every rule about who belongs to which household, in one place. Nothing else writes the household,
// member, invite or deployment_state tables.
//
// How it stays correct under races: a change that touches more than one row or table is ONE
// `db.batch` (a D1 batch is a transaction, run in order), and every limit or guard sits inside the
// statement that writes, so two requests cannot both take the last slot (the pattern of
// code-limit.ts). Outcomes are read from `meta.changes`. A few functions read afterwards to explain
// a refusal, never to decide one. D1 failures throw: callers fail closed. This module logs nothing.
//
// Addresses are normalised again at the top of each function (a value that is not a string is simply
// not a valid address). Times are milliseconds.

import {
  cleanHouseholdName,
  FIRST_HOUSEHOLD_ID,
  type HouseholdRole,
  INVITE_RETENTION_MS,
  INVITE_TTL_MS,
  isInvitableAddress,
  MAX_INVITES_PER_DEPLOYMENT_PER_DAY,
  MAX_INVITES_PER_HOUSEHOLD_PER_DAY,
  MAX_MEMBERS_PER_HOUSEHOLD,
  MAX_PENDING_INVITES_PER_HOUSEHOLD,
  normalizeAddress,
} from "../shared/household-rules.ts";
import { parseAllowList } from "./allowlist.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** What `invite.invited_by` holds after the member who sent the invitation was removed (never a real id, never NULL). */
const REMOVED_INVITER = "removed";
/**
 * What `invite.email` holds after the person the invitation was for was removed. The row is kept
 * because it still counts toward the daily limits. Rows with this value are always used or cancelled,
 * so they are never in the one-usable-invitation-per-address index.
 */
const REMOVED_ADDRESS = "removed";
const DEFAULT_FIRST_HOUSEHOLD_NAME = "Household";

export interface Membership {
  householdId: string;
  role: HouseholdRole;
}

export interface HouseholdRow {
  id: string;
  name: string;
  createdAt: number;
}

const newId = (): string => crypto.randomUUID();

/**
 * A prepared statement bound to the first values it needs. D1 insists on exactly as many bindings
 * as the highest numbered parameter in the SQL, so one list of values can serve statements that use
 * different amounts of it.
 */
function prepareBound(db: D1Database, sql: string, values: unknown[]): D1PreparedStatement {
  let highest = 0;
  for (const match of sql.matchAll(/\?(\d+)/g)) highest = Math.max(highest, Number(match[1]));
  return db.prepare(sql).bind(...values.slice(0, highest));
}

// ---- Lookups -----------------------------------------------------------------------------------

/** The household a user belongs to, or null. */
export async function getMembership(db: D1Database, userId: string): Promise<Membership | null> {
  const row = await db
    .prepare('SELECT "household_id", "role" FROM "member" WHERE "user_id" = ?1')
    .bind(userId)
    .first<{ household_id: string; role: HouseholdRole }>();
  return row === null ? null : { householdId: row.household_id, role: row.role };
}

/** Whether a `user` row for the address has a `member` row. */
export async function isMemberAddress(db: D1Database, email: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS found FROM "user" u JOIN "member" m ON m."user_id" = u."id"
       WHERE lower(u."email") = ?1 LIMIT 1`,
    )
    .bind(normalizeAddress(email))
    .first();
  return row !== null;
}

/** Whether the address has an invitation that could be used right now. */
export async function hasUsableInvite(
  db: D1Database,
  email: string,
  now: number = Date.now(),
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS found FROM "invite"
       WHERE "email" = ?1 AND "used_at" IS NULL AND "cancelled_at" IS NULL AND "void" = 0
         AND ("expires_at" IS NULL OR "expires_at" > ?2) LIMIT 1`,
    )
    .bind(normalizeAddress(email), now)
    .first();
  return row !== null;
}

export async function getHousehold(db: D1Database, id: string): Promise<HouseholdRow | null> {
  const row = await db
    .prepare('SELECT "id", "name", "created_at" FROM "household" WHERE "id" = ?1')
    .bind(id)
    .first<{ id: string; name: string; created_at: number }>();
  return row === null ? null : { id: row.id, name: row.name, createdAt: row.created_at };
}

export async function countHouseholds(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM "household"').first<{ n: number }>();
  return row?.n ?? 0;
}

// ---- Join --------------------------------------------------------------------------------------

/**
 * Uses the address's invitation to make the user a member, for a user who has no member row (called
 * at sign-in). Atomic: one batch inserts the member row (only if a usable invitation for the user's
 * own address exists, its household still exists and, for a member-made one, the household is below
 * the member cap) and marks the invitation used. The user must exist with that address, so no one can
 * claim an invitation for an address that is not theirs. Two simultaneous calls make one row, and
 * both get the membership. The joiner's role is the invitation's, except that a joiner of a household
 * with no owner and no other usable owner invitation becomes its owner, decided in the same
 * statement (so two joins cannot both win). Returns it, or null when there was nothing to use. The caller must, on
 * null, refuse the sign-in (and may delete the orphan with `deleteOrphanAccount`).
 */
export async function joinWithInvite(
  db: D1Database,
  userId: string,
  email: string,
  now: number = Date.now(),
): Promise<Membership | null> {
  const address = normalizeAddress(email);
  await db.batch([
    db
      .prepare(
        `INSERT INTO "member" ("user_id", "household_id", "role", "joined_at")
         SELECT ?1, i."household_id",
                CASE
                  WHEN i."role" = 'owner' THEN 'owner'
                  WHEN NOT EXISTS (SELECT 1 FROM "member" om
                                    WHERE om."household_id" = i."household_id" AND om."role" = 'owner')
                   AND NOT EXISTS (SELECT 1 FROM "invite" oi
                                    WHERE oi."household_id" = i."household_id" AND oi."role" = 'owner'
                                      AND oi."used_at" IS NULL AND oi."cancelled_at" IS NULL
                                      AND oi."void" = 0
                                      AND (oi."expires_at" IS NULL OR oi."expires_at" > ?3))
                  THEN 'owner' ELSE 'member'
                END,
                ?3 FROM "invite" i
          WHERE i."email" = ?2 AND i."used_at" IS NULL AND i."cancelled_at" IS NULL AND i."void" = 0
            AND (i."expires_at" IS NULL OR i."expires_at" > ?3)
            AND EXISTS (SELECT 1 FROM "user" u WHERE u."id" = ?1 AND lower(u."email") = ?2)
            AND EXISTS (SELECT 1 FROM "household" h WHERE h."id" = i."household_id")
            AND (i."invited_by" IS NULL
                 OR (SELECT COUNT(*) FROM "member" m WHERE m."household_id" = i."household_id") < ?4)
          LIMIT 1
         ON CONFLICT ("user_id") DO NOTHING`,
      )
      .bind(userId, address, now, MAX_MEMBERS_PER_HOUSEHOLD),
    db
      .prepare(
        `UPDATE "invite" SET "used_at" = ?3
          WHERE "email" = ?2 AND "used_at" IS NULL AND "cancelled_at" IS NULL AND "void" = 0
            AND EXISTS (SELECT 1 FROM "member" m WHERE m."user_id" = ?1 AND m."joined_at" = ?3
                        AND m."household_id" = "invite"."household_id")`,
      )
      .bind(userId, address, now),
  ]);
  // The member row exists now if this call inserted it, if a racing call for the same user did, or
  // if the user already belonged (the first statement then changed nothing and the invitation stays
  // unused). Reading it back answers all three the same way.
  return getMembership(db, userId);
}

// ---- Account delete ----------------------------------------------------------------------------

/**
 * Deletes a user's sessions, accounts and the user row, but only while the user has no member row.
 * One batch; each statement carries the guard, so it cannot delete a member's account whatever the
 * caller passes. True when the user row was deleted. Never call Better Auth's own `deleteUser`.
 *
 * It deliberately keeps the address's `code_request` rows: they are what limits how many sign-in
 * codes an address can ask for, so deleting them here would let anyone reset that limit by signing
 * in and being turned away over and over.
 */
export async function deleteOrphanAccount(db: D1Database, userId: string): Promise<boolean> {
  const guard = 'NOT EXISTS (SELECT 1 FROM "member" WHERE "user_id" = ?1)';
  const results = await db.batch([
    // A key can only exist for a member, but both key tables are cleared here too (before the user
    // row goes, since the old table is found through the address).
    db.prepare(`DELETE FROM "connector_user_key" WHERE "user_id" = ?1 AND ${guard}`).bind(userId),
    db
      .prepare(`DELETE FROM "connector_key_request" WHERE "user_id" = ?1 AND ${guard}`)
      .bind(userId),
    db
      .prepare(
        `DELETE FROM "connector_key" WHERE ${guard}
           AND "email" IN (SELECT lower(u."email") FROM "user" u WHERE u."id" = ?1)`,
      )
      .bind(userId),
    db.prepare(`DELETE FROM "session" WHERE "userId" = ?1 AND ${guard}`).bind(userId),
    db.prepare(`DELETE FROM "account" WHERE "userId" = ?1 AND ${guard}`).bind(userId),
    db.prepare(`DELETE FROM "user" WHERE "id" = ?1 AND ${guard}`).bind(userId),
  ]);
  return (results[results.length - 1]?.meta.changes ?? 0) === 1;
}

// ---- Removing people ---------------------------------------------------------------------------

/**
 * The statements that remove every trace of the users `usersSql` selects (a query of user ids that
 * must read the member table, since the member rows are deleted last and every earlier statement
 * relies on them still being there). `nowRef` is the bound parameter holding the time. The user ids
 * and addresses come from subqueries, so nothing is read first.
 *
 * "Every trace" has one exception: invitations marked void that name the person's address, in any
 * household, are left completely alone. Changing or deleting them would change what other households
 * see (their pending list and counts), which would tell an inviter that the address was a member.
 * They expire on their own and are pruned later. The other invitations for the address (the one they
 * used, cancelled and expired ones) are kept too, because they count toward the daily limits, but
 * are cancelled if still unused and renamed to a constant so they name no one. They cannot clash
 * with the one-usable-invitation-per-address index: after the cancel none of them is usable.
 *
 * Better Auth stores a sign-in code under the identifier `sign-in-otp-<address>` with the address
 * lower-cased (`toOTPIdentifier` in plugins/email-otp/utils.mjs, and `ctx.body.email.toLowerCase()`
 * in routes.mjs, Better Auth 1.7.32). The other code kinds follow the same shape and are removed too.
 * The change-email kind is `change-email-otp-<user id>:<new address>`; its prefix is compared exactly,
 * because a user id may contain `_` or `%`, which LIKE would treat as wildcards.
 */
function removalStatements(usersSql: string, nowRef: string): string[] {
  const users = `SELECT "user_id" FROM "member" WHERE ${usersSql}`;
  const addresses = `SELECT lower(u."email") FROM "user" u WHERE u."id" IN (${users})`;
  const changeEmailPrefix = `'change-email-otp-' || u."id" || ':'`;
  return [
    // What they sent can no longer be used; the rows stay (they count toward the limits) but name
    // no one.
    `UPDATE "invite" SET "cancelled_at" = ${nowRef}
        WHERE "invited_by" IN (${users}) AND "used_at" IS NULL AND "cancelled_at" IS NULL`,
    `UPDATE "invite" SET "invited_by" = '${REMOVED_INVITER}' WHERE "invited_by" IN (${users})`,
    // What was sent to them: unusable, then nameless. Void rows are not touched (see above).
    `UPDATE "invite" SET "cancelled_at" = ${nowRef}
        WHERE "void" = 0 AND "email" IN (${addresses})
          AND "used_at" IS NULL AND "cancelled_at" IS NULL`,
    `UPDATE "invite" SET "email" = '${REMOVED_ADDRESS}'
        WHERE "void" = 0 AND "email" IN (${addresses})`,
    // The connector key and the creation count, from BOTH key tables (the old one is by address).
    `DELETE FROM "connector_user_key" WHERE "user_id" IN (${users})`,
    `DELETE FROM "connector_key_request" WHERE "user_id" IN (${users})`,
    `DELETE FROM "connector_key" WHERE "email" IN (${addresses})`,
    `DELETE FROM "verification" WHERE EXISTS (
         SELECT 1 FROM "user" u WHERE u."id" IN (${users}) AND (
           "verification"."identifier" IN ('sign-in-otp-' || lower(u."email"),
                                           'email-verification-otp-' || lower(u."email"),
                                           'forget-password-otp-' || lower(u."email"))
           OR substr("verification"."identifier", 1, length(${changeEmailPrefix})) = ${changeEmailPrefix}))`,
    `DELETE FROM "code_request" WHERE "email" IN (${addresses})`,
    `DELETE FROM "session" WHERE "userId" IN (${users})`,
    `DELETE FROM "account" WHERE "userId" IN (${users})`,
    `DELETE FROM "user" WHERE "id" IN (${users})`,
    // Last: everything above finds the users through their member rows.
    `DELETE FROM "member" WHERE ${usersSql}`,
  ];
}

/** Who is acting: a member who must still belong to the household (and be an owner, if `ownerOnly`) when the write happens. */
export interface HouseholdActor {
  userId: string;
  ownerOnly?: boolean;
}

/**
 * ` AND EXISTS (...)`: the actor has a member row in the household (as owner, if asked). It is part of
 * the writing statement, so someone removed a moment ago cannot act in their former household. Empty
 * when there is no actor (the operator). `actorRef` and `householdRef` are bound parameters.
 */
function actorGuard(actor: HouseholdActor | undefined, actorRef: string, householdRef: string) {
  if (actor === undefined) return "";
  return ` AND EXISTS (SELECT 1 FROM "member" am WHERE am."user_id" = ${actorRef}
                       AND am."household_id" = ${householdRef}${
                         actor.ownerOnly ? ` AND am."role" = 'owner'` : ""
                       })`;
}

export type RemoveMemberResult = "removed" | "not-found" | "is-owner";

/**
 * If the household has members but no owner, makes the longest-standing member (earliest `joined_at`,
 * then `user_id`) its owner. Nothing to do for an empty household or one that has an owner. It does
 * not depend on who asked: the actor may be the person who was just removed.
 */
const PROMOTE_OLDEST_MEMBER = `UPDATE "member" SET "role" = 'owner'
  WHERE "household_id" = ?2
    AND "user_id" = (SELECT "user_id" FROM "member" WHERE "household_id" = ?2
                      ORDER BY "joined_at", "user_id" LIMIT 1)
    AND NOT EXISTS (SELECT 1 FROM "member" WHERE "household_id" = ?2 AND "role" = 'owner')`;

/**
 * Removes a member and every row that refers to them or their address (except void invitations, see
 * `removalStatements`), in one batch. The member must be in `householdId`, or nothing happens
 * ("not-found"). With `refuseOwner` (a member-initiated removal) an owner is not removed
 * ("is-owner"); the operator does not set it. With `actor`, every statement also requires that the
 * actor still has a member row in that household (an owner, if `ownerOnly`), and a refusal for that
 * reason is "not-found", the same as a wrong id. The invitations the person sent are cancelled and
 * their `invited_by` set to a fixed tombstone. If that leaves members but no owner (only the
 * operator can remove an owner), the longest-standing member becomes the owner, in the same batch.
 * The caller must still end any live connection for that person (their session rows are gone, so
 * the next request fails).
 */
export async function removeMember(
  db: D1Database,
  householdId: string,
  userId: string,
  options: { refuseOwner?: boolean; now?: number; actor?: HouseholdActor } = {},
): Promise<RemoveMemberResult> {
  const now = options.now ?? Date.now();
  const guard = actorGuard(options.actor, "?4", "?2");
  const where = `"user_id" = ?1 AND "household_id" = ?2${
    options.refuseOwner ? ` AND "role" = 'member'` : ""
  }${guard}`;
  const values = [userId, householdId, now, options.actor?.userId];
  const removal = removalStatements(where, "?3");
  const statements = removal.map((sql) => prepareBound(db, sql, values));
  statements.push(prepareBound(db, PROMOTE_OLDEST_MEMBER, values));
  const results = await db.batch(statements);
  if ((results[removal.length - 1]?.meta.changes ?? 0) === 1) return "removed";
  if (options.refuseOwner) {
    // The actor check applies here too: someone who may not act learns nothing about the target.
    const row = await prepareBound(
      db,
      `SELECT "role" FROM "member" WHERE "user_id" = ?1 AND "household_id" = ?2${guard}`,
      values,
    ).first<{ role: string }>();
    if (row?.role === "owner") return "is-owner";
  }
  return "not-found";
}

/**
 * The D1 half of deleting a household (the caller clears the Durable Object first): every member as
 * in `removeMember`, every invitation of the household, then the household row, in one batch. Safe to
 * run twice. `deployment_state` is not touched.
 */
export async function deleteHouseholdRows(
  db: D1Database,
  householdId: string,
  now: number = Date.now(),
): Promise<{ householdDeleted: boolean; membersRemoved: number }> {
  const statements = removalStatements('"household_id" = ?1', "?2").map((sql) =>
    prepareBound(db, sql, [householdId, now]),
  );
  const memberDelete = statements.length - 1;
  statements.push(
    db.prepare('DELETE FROM "invite" WHERE "household_id" = ?1').bind(householdId),
    db.prepare('DELETE FROM "household" WHERE "id" = ?1').bind(householdId),
  );
  const results = await db.batch(statements);
  return {
    householdDeleted: (results[results.length - 1]?.meta.changes ?? 0) === 1,
    membersRemoved: results[memberDelete]?.meta.changes ?? 0,
  };
}

/**
 * Takes back a household that `createHousehold` made a moment ago and could not be finished (its
 * object would not become ready): `deleteHouseholdRows`, and, when it was the very first household,
 * the first-household marker too, so the next one made is again the first and gets the id
 * `household`. The marker goes only while no household exists. Leaves nothing of it behind. One
 * thing is not restored (accepted): an invitation a MEMBER made for one of the addresses, which
 * `createHousehold` cancelled so the operator's would be the usable one (a household made through an
 * invite link cancels none, so there is nothing to restore after one of those).
 */
export async function rollBackNewHousehold(
  db: D1Database,
  householdId: string,
  now: number = Date.now(),
): Promise<void> {
  await deleteHouseholdRows(db, householdId, now);
  if (householdId !== FIRST_HOUSEHOLD_ID) return;
  await db
    .prepare(
      'DELETE FROM "deployment_state" WHERE "id" = 1 AND NOT EXISTS (SELECT 1 FROM "household")',
    )
    .run();
}

// ---- Invitations -------------------------------------------------------------------------------

/** An invitation row that can still be used (the time check is the caller's `?now`). */
const USABLE = (alias: string, now: string) =>
  `${alias}."used_at" IS NULL AND ${alias}."cancelled_at" IS NULL AND ${alias}."void" = 0
   AND (${alias}."expires_at" IS NULL OR ${alias}."expires_at" > ${now})`;
/** Pending: not used, not cancelled, not expired. Void rows are pending too. */
export const PENDING = (alias: string, now: string) =>
  `${alias}."used_at" IS NULL AND ${alias}."cancelled_at" IS NULL
   AND (${alias}."expires_at" IS NULL OR ${alias}."expires_at" > ${now})`;

/**
 * Everything that must hold for an invitation to be written, evaluated inside the writing statement
 * (so concurrent invitations cannot overrun a limit) and BEFORE anything about the address.
 * Parameters: ?3 household, ?4 inviter or NULL (the operator), ?5 now, ?7 start of the 24 hours,
 * ?8 pending cap, ?9 household daily cap, ?10 deployment daily cap, ?11 member cap.
 * A member's invitation needs the household's limits, the deployment's daily limit and that the
 * inviter still belongs to it; the operator's needs only that the household exists: it is neither
 * limited by the deployment's daily cap nor counted by it (the cap counts member-made rows only, so
 * households inviting heavily cannot stop the operator onboarding anyone). Daily counts include every
 * member-made row, void and cancelled ones too, so invite-then-cancel cannot be used to dodge them.
 * A row is member-made when "invited_by" is not NULL (a removed inviter leaves a tombstone, not NULL)
 * and operator-made when it is NULL. Seats: members plus every pending invitation, void ones
 * included, so a known address holds a place exactly like an unknown one and the inviter cannot tell
 * them apart by when the household fills up.
 */
const INVITE_GATE = `
  EXISTS (SELECT 1 FROM "household" WHERE "id" = ?3)
  AND (?4 IS NULL OR (
    (SELECT COUNT(*) FROM "invite" WHERE "invited_by" IS NOT NULL AND "created_at" > ?7) < ?10
    AND (SELECT COUNT(*) FROM "invite" p WHERE p."household_id" = ?3 AND ${PENDING("p", "?5")}) < ?8
    AND (SELECT COUNT(*) FROM "invite" d WHERE d."household_id" = ?3 AND d."invited_by" IS NOT NULL
                                           AND d."created_at" > ?7) < ?9
    AND (SELECT COUNT(*) FROM "member" WHERE "household_id" = ?3)
        + (SELECT COUNT(*) FROM "invite" u WHERE u."household_id" = ?3 AND ${PENDING("u", "?5")}) < ?11
    AND EXISTS (SELECT 1 FROM "member" WHERE "user_id" = ?4 AND "household_id" = ?3)))`;

/** Whether the address belongs to a member. Parameter ?2 address. */
const MEMBER_ADDRESS = `
  EXISTS (SELECT 1 FROM "user" ku JOIN "member" km ON km."user_id" = ku."id"
          WHERE lower(ku."email") = ?2)`;

/** Whether the address is already a member, or has a usable invitation anywhere. Parameters ?2 address, ?5 now. */
const KNOWN_ADDRESS = `
  (${MEMBER_ADDRESS}
   OR EXISTS (SELECT 1 FROM "invite" ki WHERE ki."email" = ?2 AND ${USABLE("ki", "?5")}))`;

/** Cancels an expired invitation that would otherwise hold the address's one usable slot. */
const CANCEL_EXPIRED = `UPDATE "invite" SET "cancelled_at" = ?5
  WHERE "email" = ?2 AND "used_at" IS NULL AND "cancelled_at" IS NULL AND "void" = 0
    AND "expires_at" IS NOT NULL AND "expires_at" <= ?5`;

/**
 * The operator's invitation wins over a member's: a usable invitation a member made for the address
 * is cancelled so the operator's row is the usable one (otherwise the person would join the member's
 * household and the operator's new household might never get an owner). Not done for an address
 * that is already a member: there the operator's row is void anyway. A usable invitation the
 * operator (or the first-household step) made is left alone and makes the new row void.
 */
const CANCEL_MEMBER_MADE = `UPDATE "invite" SET "cancelled_at" = ?5
  WHERE "email" = ?2 AND "used_at" IS NULL AND "cancelled_at" IS NULL AND "void" = 0
    AND "invited_by" IS NOT NULL AND NOT ${MEMBER_ADDRESS}`;

/**
 * Housekeeping, run in every invitation batch whether or not the invitation is accepted: deletes
 * rows created more than INVITE_RETENTION_MS ago that are used, cancelled or expired (?2 is now,
 * ?1 the cut-off). Rows that never expire and were never used stay. Safe for every limit read in the
 * same batch: the daily limits count only rows created in the last 24 hours, which are never this
 * old, and the pending and seat counts count only rows that are not used, cancelled or expired at
 * `now`, which are exactly the rows this leaves alone.
 */
const PRUNE_OLD_INVITES = `DELETE FROM "invite" WHERE "created_at" < ?1
  AND ("used_at" IS NOT NULL OR "cancelled_at" IS NOT NULL
       OR ("expires_at" IS NOT NULL AND "expires_at" <= ?2))`;

export interface InviteEmail {
  address: string;
  householdName: string;
  /** The inviting member's address, or null for the operator. */
  inviterAddress: string | null;
}

export type InviteResult =
  | { outcome: "invalid-address" | "limit" | "not-a-member" | "no-household" }
  | {
      outcome: "invited";
      id: string;
      /**
       * SERVER ONLY. Never put this, or anything derived from it, in a response: the answer to a
       * client must be identical whether the address was known (a void row, no email) or not. It is
       * null for a void invitation and set for one that should be emailed.
       */
      serverOnlyEmailToSend: InviteEmail | null;
    };

/**
 * A member invites an address into their household. Atomic: the limits, the inviter's membership,
 * the household's existence and the void decision are all inside the one INSERT (after cancelling,
 * in the same batch, an expired invitation that holds the address's slot). A non-member gets
 * "not-a-member" whether or not the household exists or is full. Role is always `member`; expiry is
 * INVITE_TTL_MS. The caller must send the email only when `serverOnlyEmailToSend` is set, and must
 * answer clients identically either way. Throws a TypeError if `inviterId` is not a non-empty string
 * (so a missing session can never turn into the operator's unlimited invitation).
 */
export async function inviteAsMember(
  db: D1Database,
  householdId: string,
  rawAddress: unknown,
  inviterId: string,
  now: number = Date.now(),
): Promise<InviteResult> {
  if (typeof inviterId !== "string" || inviterId === "") {
    throw new TypeError("inviteAsMember needs the inviting member's user id");
  }
  return inviteImpl(db, householdId, rawAddress, inviterId, now);
}

/**
 * The operator invites an address into any household. No daily limit applies (the deployment's cap
 * counts only members' invitations). If a member's usable invitation for the address exists, it is
 * cancelled and this one is usable instead; an address that is already a member, or has a usable operator-made invitation, gets a
 * void row. "no-household" when the household does not exist.
 */
export async function inviteAsOperator(
  db: D1Database,
  householdId: string,
  rawAddress: unknown,
  now: number = Date.now(),
): Promise<InviteResult> {
  return inviteImpl(db, householdId, rawAddress, null, now);
}

/** The one implementation behind both, so the two can differ only by `inviterId` (null is the operator). */
async function inviteImpl(
  db: D1Database,
  householdId: string,
  rawAddress: unknown,
  inviterId: string | null,
  now: number,
): Promise<InviteResult> {
  const address = normalizeAddress(rawAddress);
  if (!isInvitableAddress(address)) return { outcome: "invalid-address" };
  const id = newId();
  const binds = [
    id,
    address,
    householdId,
    inviterId,
    now,
    now + INVITE_TTL_MS,
    now - DAY_MS,
    MAX_PENDING_INVITES_PER_HOUSEHOLD,
    MAX_INVITES_PER_HOUSEHOLD_PER_DAY,
    MAX_INVITES_PER_DEPLOYMENT_PER_DAY,
    MAX_MEMBERS_PER_HOUSEHOLD,
  ];
  // The cancels are gated like the insert, so a refused request writes no invitation (the prune
  // below is housekeeping and is not gated).
  const statements = [db.prepare(`${CANCEL_EXPIRED} AND ${INVITE_GATE}`).bind(...binds)];
  if (inviterId === null) {
    statements.push(db.prepare(`${CANCEL_MEMBER_MADE} AND ${INVITE_GATE}`).bind(...binds));
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at",
                               "expires_at", "used_at", "cancelled_at", "void")
         SELECT ?1, ?2, ?3, 'member', ?4, ?5, ?6, NULL, NULL,
                CASE WHEN ${KNOWN_ADDRESS} THEN 1 ELSE 0 END
          WHERE ${INVITE_GATE}`,
      )
      .bind(...binds),
    db.prepare(PRUNE_OLD_INVITES).bind(now - INVITE_RETENTION_MS, now),
    db
      .prepare(
        `SELECT i."void" AS void, h."name" AS name,
                (SELECT lower(u."email") FROM "user" u WHERE u."id" = i."invited_by") AS inviter
           FROM "invite" i JOIN "household" h ON h."id" = i."household_id" WHERE i."id" = ?1`,
      )
      .bind(id),
  );
  const results = await db.batch<{ void: number; name: string; inviter: string | null }>(
    statements,
  );
  const insert = results[statements.length - 3];
  const details = results[statements.length - 1];
  if ((insert?.meta.changes ?? 0) === 1) {
    const row = details?.results[0];
    return {
      outcome: "invited",
      id,
      serverOnlyEmailToSend:
        row === undefined || row.void === 1
          ? null
          : { address, householdName: row.name, inviterAddress: row.inviter },
    };
  }
  // Refused. Read why, only to answer the caller (the decision was made by the INSERT). A member is
  // asked about their own membership first, so a non-member learns nothing about the household.
  const why = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM "household" WHERE "id" = ?1) AS household,
              EXISTS (SELECT 1 FROM "member" WHERE "user_id" = ?2 AND "household_id" = ?1) AS member`,
    )
    .bind(householdId, inviterId)
    .first<{ household: number; member: number }>();
  if (inviterId !== null) {
    if (why?.member !== 1 || why?.household !== 1) return { outcome: "not-a-member" };
    return { outcome: "limit" };
  }
  if (why?.household === 0) return { outcome: "no-household" };
  return { outcome: "limit" };
}

/**
 * Cancels a pending invitation (void ones too) of that household. True when a row changed; another
 * household's invitation, a nonexistent id and (with `actor`) an actor who no longer belongs to the
 * household, or is not an owner when `ownerOnly` is set, all give the same false. Cancelling twice
 * is harmless.
 */
export async function cancelInvite(
  db: D1Database,
  householdId: string,
  inviteId: string,
  now: number = Date.now(),
  actor?: HouseholdActor,
): Promise<boolean> {
  const result = await prepareBound(
    db,
    `UPDATE "invite" SET "cancelled_at" = ?3
      WHERE "id" = ?1 AND "household_id" = ?2 AND "used_at" IS NULL AND "cancelled_at" IS NULL${actorGuard(
        actor,
        "?4",
        "?2",
      )}`,
    [inviteId, householdId, now, actor?.userId],
  ).run();
  return (result.meta.changes ?? 0) === 1;
}

// ---- Lists -------------------------------------------------------------------------------------

export interface MemberListing {
  userId: string;
  email: string;
  role: HouseholdRole;
  joinedAt: number;
}

/** A household's members: owners first, then by when they joined. */
export async function listMembers(db: D1Database, householdId: string): Promise<MemberListing[]> {
  const { results } = await db
    .prepare(
      `SELECT m."user_id", COALESCE(lower(u."email"), '') AS email, m."role", m."joined_at"
         FROM "member" m LEFT JOIN "user" u ON u."id" = m."user_id"
        WHERE m."household_id" = ?1
        ORDER BY CASE m."role" WHEN 'owner' THEN 0 ELSE 1 END, m."joined_at", m."user_id"`,
    )
    .bind(householdId)
    .all<{ user_id: string; email: string; role: HouseholdRole; joined_at: number }>();
  return results.map((r) => ({
    userId: r.user_id,
    email: r.email,
    role: r.role,
    joinedAt: r.joined_at,
  }));
}

export interface PendingInvite {
  id: string;
  email: string;
  createdAt: number;
  expiresAt: number | null;
}

/**
 * A household's pending invitations, oldest first. Void ones are included and look like any other
 * (so an inviter cannot tell a known address from an unknown one); used, cancelled and expired ones
 * are not.
 */
export async function listPendingInvites(
  db: D1Database,
  householdId: string,
  now: number = Date.now(),
): Promise<PendingInvite[]> {
  return (await listPendingInvitesDetailed(db, householdId, now)).map(
    ({ id, email, createdAt, expiresAt }) => ({ id, email, createdAt, expiresAt }),
  );
}

export interface PendingInviteDetail extends PendingInvite {
  /** True when the invitation can never be used (see the `invite` table). */
  void: boolean;
  /** True when a member sent it; false for the operator or the first-household step. */
  byMember: boolean;
}

/** The same rows as `listPendingInvites`, with the two facts the operator's page adds. */
export async function listPendingInvitesDetailed(
  db: D1Database,
  householdId: string,
  now: number = Date.now(),
): Promise<PendingInviteDetail[]> {
  const { results } = await db
    .prepare(
      `SELECT i."id", i."email", i."created_at", i."expires_at", i."void", i."invited_by" FROM "invite" i
        WHERE i."household_id" = ?1 AND ${PENDING("i", "?2")}
        ORDER BY i."created_at", i."id"`,
    )
    .bind(householdId, now)
    .all<{
      id: string;
      email: string;
      created_at: number;
      expires_at: number | null;
      void: number;
      invited_by: string | null;
    }>();
  return results.map((r) => ({
    id: r.id,
    email: r.email,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    void: r.void === 1,
    byMember: r.invited_by !== null,
  }));
}

export interface HouseholdListing extends HouseholdRow {
  memberCount: number;
}

/** Every household with its member count, oldest first (for the operator). */
export async function listHouseholds(db: D1Database): Promise<HouseholdListing[]> {
  const { results } = await db
    .prepare(
      `SELECT h."id", h."name", h."created_at",
              (SELECT COUNT(*) FROM "member" m WHERE m."household_id" = h."id") AS members
         FROM "household" h ORDER BY h."created_at", h."id"`,
    )
    .all<{ id: string; name: string; created_at: number; members: number }>();
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    memberCount: r.members,
  }));
}

// ---- Households --------------------------------------------------------------------------------

/**
 * Renames a household. The name is cleaned and checked here. With `actor`, the write also requires
 * that the actor still belongs to the household (as owner, if `ownerOnly`); otherwise it changes
 * nothing and the answer is "not-found", the same as for a wrong id.
 */
export async function renameHousehold(
  db: D1Database,
  householdId: string,
  rawName: string,
  actor?: HouseholdActor,
): Promise<"renamed" | "invalid-name" | "not-found"> {
  const name = cleanHouseholdName(rawName);
  if (name === null) return "invalid-name";
  const result = await prepareBound(
    db,
    `UPDATE "household" SET "name" = ?2 WHERE "id" = ?1${actorGuard(actor, "?3", "?1")}`,
    [householdId, name, actor?.userId],
  ).run();
  return (result.meta.changes ?? 0) === 1 ? "renamed" : "not-found";
}

export type CreateHouseholdResult =
  | { outcome: "invalid-name" | "invalid-address" | "no-addresses" }
  | {
      outcome: "created";
      id: string;
      /** The addresses that should be emailed (those whose invitation is not void). */
      toEmail: string[];
      /** The addresses whose invitation came out void (already a member, or a usable operator-made invitation), in input order. */
      voided: string[];
    };

/**
 * Read-only: whether `household create` could make this address the owner of a new household. It
 * cannot when the address is already a member anywhere, or holds a usable invitation the operator
 * made (either would make the new invitation void). Uses the rules' own fragments. A usable
 * invitation a MEMBER made does not block: the create replaces it.
 */
export async function canOwnNewHousehold(
  db: D1Database,
  rawAddress: string,
  now: number = Date.now(),
): Promise<boolean> {
  const row = await prepareBound(
    db,
    `SELECT (${MEMBER_ADDRESS}
             OR EXISTS (SELECT 1 FROM "invite" ki
                         WHERE ki."email" = ?2 AND ${USABLE("ki", "?5")} AND ki."invited_by" IS NULL))
            AS blocked`,
    [null, normalizeAddress(rawAddress), null, null, now],
  ).first<{ blocked: number }>();
  return row?.blocked !== 1;
}

/**
 * Read-only: how many invitation rows the operator made (`invited_by` IS NULL) at or after
 * `sinceMs`: every one, whether made from the command-line tool, by `household create` or from the
 * admin web pages, void and cancelled ones included. It counts requests to invite, not emails sent.
 * Rows made through an invite link (`link_id` set) are not counted: a stranger redeeming a link is
 * not the operator inviting, and must not use up the admin pages' daily ceiling (the link's own
 * 10 uses are its limit).
 */
export async function operatorInvitesSince(db: D1Database, sinceMs: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM "invite"
       WHERE "invited_by" IS NULL AND "link_id" IS NULL AND "created_at" >= ?1`,
    )
    .bind(sinceMs)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * OPERATOR ONLY. Forgets the sign-in code requests of these addresses, so that each starts a fresh
 * daily allowance (an invited address gets only a few a day, and a stranger or the invitee
 * themselves can use them up). Called only for addresses the operator has just given a NON-void
 * invitation, which means they are not members: a member's counts are never touched. No
 * non-operator path calls this.
 */
export async function resetCodeAllowance(db: D1Database, addresses: string[]): Promise<void> {
  if (addresses.length === 0) return;
  await db.batch(
    addresses.map((address) =>
      db.prepare('DELETE FROM "code_request" WHERE "email" = ?1').bind(normalizeAddress(address)),
    ),
  );
}

const isConstraintError = (error: unknown) =>
  error instanceof Error && /constraint/i.test(error.message);

/**
 * Operator: makes a household and invitations for `rawAddresses` in ONE batch. The first address is
 * invited as owner, the rest as members; invitations are operator-made (`invited_by` NULL), expire in
 * INVITE_TTL_MS and are exempt from the household limits and from the deployment's daily one (the
 * operator is trusted, and these rows are not counted by it either). A usable invitation a member
 * made for a listed address is cancelled, so the operator's is the usable one. An address that is already a member, or has a usable operator-made
 * invitation, gets a void one and is not in `toEmail` but is in `voided` (so the operator can see
 * that, for instance, the owner's address was void). At least one address is required, or the
 * household would have no way to get an owner.
 *
 * `rawAllowList` is the deployment's allow-list. `ensureFirstHousehold` runs first, every time, so a
 * deployment that was upgraded from the single-household Worker gets its first household (id
 * `household`, with the old family in it) before anything else can take that id. Only when no marker
 * exists after that (a fresh deployment with an empty list) does the new household take the id
 * `household`; otherwise it gets a random id.
 *
 * `linkId` is the invite link the household is made through, or null (the default). It is stored on
 * every invitation row made here (`invite.link_id`). It also means a usable invitation a MEMBER made
 * for an address is never cancelled (the statement above is not run): the new row comes out void
 * instead, so a link can never take away an invitation somebody is waiting on.
 */
export async function createHousehold(
  db: D1Database,
  rawName: string,
  rawAddresses: string[],
  rawAllowList: string | undefined | null,
  now: number = Date.now(),
  linkId: string | null = null,
): Promise<CreateHouseholdResult> {
  await ensureFirstHousehold(db, rawAllowList, now);
  const name = cleanHouseholdName(rawName);
  if (name === null) return { outcome: "invalid-name" };
  if (!Array.isArray(rawAddresses)) return { outcome: "no-addresses" };
  const addresses: string[] = [];
  for (const raw of rawAddresses) {
    const address = normalizeAddress(raw);
    if (!isInvitableAddress(address)) return { outcome: "invalid-address" };
    if (!addresses.includes(address)) addresses.push(address);
  }
  if (addresses.length === 0) return { outcome: "no-addresses" };

  const build = (id: string, markerSql: string, markerBinds: unknown[]) => {
    const statements = [
      db.prepare(markerSql).bind(...markerBinds),
      db
        .prepare('INSERT INTO "household" ("id", "name", "created_at") VALUES (?1, ?2, ?3)')
        .bind(id, name, now),
    ];
    addresses.forEach((address, index) => {
      const inviteId = newId();
      const values = [
        inviteId,
        address,
        id,
        index === 0 ? "owner" : "member",
        now,
        now + INVITE_TTL_MS,
        linkId,
      ];
      statements.push(prepareBound(db, CANCEL_EXPIRED, values));
      // Through an invite link nothing a member made is cancelled ("the operator's wins" is for the
      // operator only): if a member invited the address after the route looked, KNOWN_ADDRESS below
      // makes this row void, and the caller takes the household back with the member's invitation
      // untouched.
      if (linkId === null) statements.push(prepareBound(db, CANCEL_MEMBER_MADE, values));
      statements.push(
        db
          .prepare(
            `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at",
                                   "expires_at", "used_at", "cancelled_at", "void", "link_id")
             SELECT ?1, ?2, ?3, ?4, NULL, ?5, ?6, NULL, NULL,
                    CASE WHEN ${KNOWN_ADDRESS} THEN 1 ELSE 0 END, ?7`,
          )
          .bind(...values),
      );
    });
    statements.push(
      db.prepare(PRUNE_OLD_INVITES).bind(now - INVITE_RETENTION_MS, now),
      db
        .prepare(
          'SELECT "email", "void" FROM "invite" WHERE "household_id" = ?1 AND "created_at" = ?2',
        )
        .bind(id, now),
    );
    return statements;
  };

  const first = build(
    FIRST_HOUSEHOLD_ID,
    'INSERT INTO "deployment_state" ("id", "first_household_at") VALUES (1, ?1)',
    [now],
  );
  let id = FIRST_HOUSEHOLD_ID;
  let results: Awaited<ReturnType<D1Database["batch"]>>;
  try {
    results = await db.batch(first);
  } catch (error) {
    // The marker (or the id `household`) is taken: this is not the first household. Anything that
    // is not a constraint failure is a real error.
    if (!isConstraintError(error)) throw error;
    id = newId();
    results = await db.batch(
      build(
        id,
        'INSERT OR IGNORE INTO "deployment_state" ("id", "first_household_at") VALUES (1, ?1)',
        [now],
      ),
    );
  }
  const rows = (results[results.length - 1]?.results ?? []) as { email: string; void: number }[];
  const voidSet = new Set(rows.filter((r) => r.void === 1).map((r) => r.email));
  return {
    outcome: "created",
    id,
    toEmail: addresses.filter((a) => !voidSet.has(a)),
    voided: addresses.filter((a) => voidSet.has(a)),
  };
}

// ---- First household from the allow-list -------------------------------------------------------

/**
 * One-time migration of a single-household deployment: turns the allow-list into the first household
 * (id `household`, named "Household"). Runs only when `deployment_state` has no row, no household
 * exists and the list is not empty; at most once in a deployment's life, because the marker
 * outlives the household. In ONE batch whose first statement is the lock (inserting the marker): the
 * listed addresses that have accounts become members (the first listed one THAT HAS AN ACCOUNT is the
 * owner), the others with a valid address get a never-expiring member invitation, and everything that
 * belongs to an address not on the list (accounts, sessions, keys, codes) is deleted. Only when no
 * listed address has an account does the first listed invitable address get the `owner` invitation, so
 * the household always has a way to get an owner. The list is parsed with `parseAllowList`, whose Set
 * keeps the order the addresses were written in. A request
 * that loses a race fails on the lock and reports false. Returns whether this call did it.
 */
export async function ensureFirstHousehold(
  db: D1Database,
  rawAllowList: string | undefined | null,
  now: number = Date.now(),
): Promise<boolean> {
  const list = [...parseAllowList(rawAllowList)];
  const [firstListed] = list;
  if (firstListed === undefined) return false;
  const state = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM "deployment_state") AS markers,
              (SELECT COUNT(*) FROM "household") AS households`,
    )
    .first<{ markers: number; households: number }>();
  if (state === null || state.markers > 0 || state.households > 0) return false;

  const listJson = JSON.stringify(list);
  // `o` marks the first listed invitable address, the one that gets the owner invitation if nobody
  // listed has an account.
  const invitees = JSON.stringify(
    list
      .filter((a) => isInvitableAddress(a))
      .map((a, n) => ({ a, o: n === 0 ? 1 : 0, i: newId() })),
  );
  const inList = "(SELECT value FROM json_each(?1))";
  try {
    await db.batch([
      db
        .prepare('INSERT INTO "deployment_state" ("id", "first_household_at") VALUES (1, ?1)')
        .bind(now),
      db
        .prepare('INSERT INTO "household" ("id", "name", "created_at") VALUES (?1, ?2, ?3)')
        .bind(FIRST_HOUSEHOLD_ID, DEFAULT_FIRST_HOUSEHOLD_NAME, now),
      db
        .prepare(
          `INSERT INTO "member" ("user_id", "household_id", "role", "joined_at")
           SELECT u."id", ?2,
                  CASE WHEN j."key" = (SELECT MIN(j2."key") FROM json_each(?1) j2
                                        JOIN "user" u2 ON lower(u2."email") = j2."value")
                       THEN 'owner' ELSE 'member' END,
                  ?3
             FROM "user" u JOIN json_each(?1) j ON lower(u."email") = j."value"`,
        )
        .bind(listJson, FIRST_HOUSEHOLD_ID, now),
      db
        .prepare(
          `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at",
                                 "expires_at", "used_at", "cancelled_at", "void")
           SELECT json_extract(j.value, '$.i'), json_extract(j.value, '$.a'), ?1,
                  CASE WHEN json_extract(j.value, '$.o') = 1
                        AND NOT EXISTS (SELECT 1 FROM "member" WHERE "household_id" = ?1)
                       THEN 'owner' ELSE 'member' END,
                  NULL, ?2, NULL, NULL, NULL, 0
             FROM json_each(?3) j
            WHERE NOT EXISTS (SELECT 1 FROM "user" u
                              WHERE lower(u."email") = json_extract(j.value, '$.a'))`,
        )
        .bind(FIRST_HOUSEHOLD_ID, now, invitees),
      // The keys of a deployment upgraded from one household: the new table is filled from the old
      // one for the members just made (the same rule as migration 0004, which ran before there were
      // any members), and every key of an address that is not listed goes from BOTH tables.
      db
        .prepare(
          `INSERT OR IGNORE INTO "connector_user_key" ("user_id", "key_hash", "created_at", "last_used_at")
           SELECT u."id", k."key_hash", k."created_at", k."last_used_at"
             FROM "connector_key" k
             JOIN "user" u ON lower(u."email") = lower(k."email")
             JOIN "member" m ON m."user_id" = u."id"
            WHERE lower(k."email") IN ${inList}
            ORDER BY k."created_at", k."email"`,
        )
        .bind(listJson),
      db.prepare(`DELETE FROM "connector_key" WHERE "email" NOT IN ${inList}`).bind(listJson),
      db.prepare(
        'DELETE FROM "connector_user_key" WHERE "user_id" NOT IN (SELECT "user_id" FROM "member")',
      ),
      db
        .prepare(
          `DELETE FROM "verification" WHERE "identifier" LIKE 'sign-in-otp-%'
             AND substr("identifier", 13) NOT IN ${inList}`,
        )
        .bind(listJson),
      db.prepare(`DELETE FROM "code_request" WHERE "email" NOT IN ${inList}`).bind(listJson),
      db.prepare('DELETE FROM "session" WHERE "userId" NOT IN (SELECT "user_id" FROM "member")'),
      db.prepare('DELETE FROM "account" WHERE "userId" NOT IN (SELECT "user_id" FROM "member")'),
      db.prepare('DELETE FROM "user" WHERE "id" NOT IN (SELECT "user_id" FROM "member")'),
    ]);
  } catch (error) {
    if (
      error instanceof Error &&
      /constraint/i.test(error.message) &&
      /deployment_state/.test(error.message)
    ) {
      return false;
    }
    throw error;
  }
  return true;
}
