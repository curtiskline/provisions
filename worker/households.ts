// Every rule about who belongs to which household, in one place. Nothing else writes the household,
// member, invite or deployment_state tables.
//
// How it stays correct under races: a change that touches more than one row or table is ONE
// `db.batch` (a D1 batch is a transaction, run in order), and every limit or guard sits inside the
// statement that writes, so two requests cannot both take the last slot (the pattern of
// code-limit.ts). Outcomes are read from `meta.changes`. A few functions read afterwards to explain
// a refusal, never to decide one. D1 failures throw: callers fail closed. This module logs nothing.
//
// Addresses are normalised again at the top of each function. Times are milliseconds.

import {
  cleanHouseholdName,
  FIRST_HOUSEHOLD_ID,
  type HouseholdRole,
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
 * both get the membership. Returns it, or null when there was nothing to use. The caller must, on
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
         SELECT ?1, i."household_id", i."role", ?3 FROM "invite" i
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
 */
export async function deleteOrphanAccount(db: D1Database, userId: string): Promise<boolean> {
  const guard = 'NOT EXISTS (SELECT 1 FROM "member" WHERE "user_id" = ?1)';
  const results = await db.batch([
    db.prepare(`DELETE FROM "session" WHERE "userId" = ?1 AND ${guard}`).bind(userId),
    db.prepare(`DELETE FROM "account" WHERE "userId" = ?1 AND ${guard}`).bind(userId),
    db.prepare(`DELETE FROM "user" WHERE "id" = ?1 AND ${guard}`).bind(userId),
  ]);
  return (results[2]?.meta.changes ?? 0) === 1;
}

// ---- Removing people ---------------------------------------------------------------------------

/**
 * The statements that remove every trace of the users `usersSql` selects (a query of user ids that
 * must read the member table, since the member rows are deleted last and every earlier statement
 * relies on them still being there). `nowRef` is the bound parameter holding the time. The user ids
 * and addresses come from subqueries, so nothing is read first.
 *
 * Better Auth stores a sign-in code under the identifier `sign-in-otp-<address>` with the address
 * lower-cased (`toOTPIdentifier` in plugins/email-otp/utils.mjs, and `ctx.body.email.toLowerCase()`
 * in routes.mjs, Better Auth 1.7.32). The other code kinds follow the same shape and are removed too.
 */
function removalStatements(usersSql: string, nowRef: string): string[] {
  const users = `SELECT "user_id" FROM "member" WHERE ${usersSql}`;
  const addresses = `SELECT lower(u."email") FROM "user" u WHERE u."id" IN (${users})`;
  return [
    // What they sent can no longer be used; the rows stay (they count toward the limits) but name
    // no one.
    `UPDATE "invite" SET "cancelled_at" = ${nowRef}
        WHERE "invited_by" IN (${users}) AND "used_at" IS NULL AND "cancelled_at" IS NULL`,
    `UPDATE "invite" SET "invited_by" = '${REMOVED_INVITER}' WHERE "invited_by" IN (${users})`,
    `DELETE FROM "invite" WHERE "email" IN (${addresses})`,
    `DELETE FROM "connector_key" WHERE "email" IN (${addresses})`,
    `DELETE FROM "verification" WHERE EXISTS (
         SELECT 1 FROM "user" u WHERE u."id" IN (${users}) AND (
           "verification"."identifier" IN ('sign-in-otp-' || lower(u."email"),
                                           'email-verification-otp-' || lower(u."email"),
                                           'forget-password-otp-' || lower(u."email"))
           OR "verification"."identifier" LIKE 'change-email-otp-' || u."id" || ':%'))`,
    `DELETE FROM "code_request" WHERE "email" IN (${addresses})`,
    `DELETE FROM "session" WHERE "userId" IN (${users})`,
    `DELETE FROM "account" WHERE "userId" IN (${users})`,
    `DELETE FROM "user" WHERE "id" IN (${users})`,
    // Last: everything above finds the users through their member rows.
    `DELETE FROM "member" WHERE ${usersSql}`,
  ];
}

export type RemoveMemberResult = "removed" | "not-found" | "is-owner";

/**
 * Removes a member and every row that refers to them or their address, in one batch. The member must
 * be in `householdId`, or nothing happens ("not-found"). With `refuseOwner` (a member-initiated
 * removal) an owner is not removed ("is-owner"); the operator does not set it. The invitations the
 * person sent are cancelled and their `invited_by` set to a fixed tombstone. The caller must still
 * end any live connection for that person (their session rows are gone, so the next request fails).
 */
export async function removeMember(
  db: D1Database,
  householdId: string,
  userId: string,
  options: { refuseOwner?: boolean; now?: number } = {},
): Promise<RemoveMemberResult> {
  const now = options.now ?? Date.now();
  const where = `"user_id" = ?1 AND "household_id" = ?2${
    options.refuseOwner ? ` AND "role" = 'member'` : ""
  }`;
  const statements = removalStatements(where, "?3").map((sql) =>
    prepareBound(db, sql, [userId, householdId, now]),
  );
  const results = await db.batch(statements);
  if ((results[results.length - 1]?.meta.changes ?? 0) === 1) return "removed";
  if (options.refuseOwner) {
    const row = await db
      .prepare('SELECT "role" FROM "member" WHERE "user_id" = ?1 AND "household_id" = ?2')
      .bind(userId, householdId)
      .first<{ role: string }>();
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

// ---- Invitations -------------------------------------------------------------------------------

/** An invitation row that can still be used (the time check is the caller's `?now`). */
const USABLE = (alias: string, now: string) =>
  `${alias}."used_at" IS NULL AND ${alias}."cancelled_at" IS NULL AND ${alias}."void" = 0
   AND (${alias}."expires_at" IS NULL OR ${alias}."expires_at" > ${now})`;
/** Pending: not used, not cancelled, not expired. Void rows are pending too. */
const PENDING = (alias: string, now: string) =>
  `${alias}."used_at" IS NULL AND ${alias}."cancelled_at" IS NULL
   AND (${alias}."expires_at" IS NULL OR ${alias}."expires_at" > ${now})`;

/**
 * Everything that must hold for an invitation to be written, evaluated inside the writing statement
 * (so concurrent invitations cannot overrun a limit) and BEFORE anything about the address.
 * Parameters: ?3 household, ?4 inviter or NULL (the operator), ?5 now, ?7 start of the 24 hours,
 * ?8 pending cap, ?9 household daily cap, ?10 deployment daily cap, ?11 member cap.
 * A member's invitation needs the household's limits and that the inviter still belongs to it; the
 * operator's needs only the deployment's daily limit. Both need the household to exist. Daily counts
 * include every row, void and cancelled ones too, so invite-then-cancel cannot be used to dodge them;
 * the household's count is of member-made rows only.
 */
const INVITE_GATE = `
  EXISTS (SELECT 1 FROM "household" WHERE "id" = ?3)
  AND (SELECT COUNT(*) FROM "invite" WHERE "created_at" > ?7) < ?10
  AND (?4 IS NULL OR (
    (SELECT COUNT(*) FROM "invite" p WHERE p."household_id" = ?3 AND ${PENDING("p", "?5")}) < ?8
    AND (SELECT COUNT(*) FROM "invite" d WHERE d."household_id" = ?3 AND d."invited_by" IS NOT NULL
                                           AND d."created_at" > ?7) < ?9
    AND (SELECT COUNT(*) FROM "member" WHERE "household_id" = ?3)
        + (SELECT COUNT(*) FROM "invite" u WHERE u."household_id" = ?3 AND ${USABLE("u", "?5")}) < ?11
    AND EXISTS (SELECT 1 FROM "member" WHERE "user_id" = ?4 AND "household_id" = ?3)))`;

/** Whether the address is already a member, or has a usable invitation anywhere. Parameters ?2 address, ?5 now. */
const KNOWN_ADDRESS = `
  (EXISTS (SELECT 1 FROM "user" ku JOIN "member" km ON km."user_id" = ku."id"
           WHERE lower(ku."email") = ?2)
   OR EXISTS (SELECT 1 FROM "invite" ki WHERE ki."email" = ?2 AND ${USABLE("ki", "?5")}))`;

/** Cancels an expired invitation that would otherwise hold the address's one usable slot. */
const CANCEL_EXPIRED = `UPDATE "invite" SET "cancelled_at" = ?5
  WHERE "email" = ?2 AND "used_at" IS NULL AND "cancelled_at" IS NULL AND "void" = 0
    AND "expires_at" IS NOT NULL AND "expires_at" <= ?5`;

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
 * Invites an address into a household. `inviterId` is the inviting member, or null for the operator.
 * Atomic: the limits, the inviter's membership, the household's existence and the void decision are
 * all inside the one INSERT (after cancelling, in the same batch, an expired invitation that holds
 * the address's slot). Role is always `member`; expiry is INVITE_TTL_MS. The caller must send the
 * email only when `serverOnlyEmailToSend` is set, and must answer clients identically either way.
 */
export async function invite(
  db: D1Database,
  householdId: string,
  rawAddress: string,
  inviterId: string | null,
  now: number = Date.now(),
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
  // The expiry cancel is gated like the insert, so a refused request writes nothing.
  const [, insert, details] = await db.batch<{
    void: number;
    name: string;
    inviter: string | null;
  }>([
    db.prepare(`${CANCEL_EXPIRED} AND ${INVITE_GATE}`).bind(...binds),
    db
      .prepare(
        `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at",
                               "expires_at", "used_at", "cancelled_at", "void")
         SELECT ?1, ?2, ?3, 'member', ?4, ?5, ?6, NULL, NULL,
                CASE WHEN ${KNOWN_ADDRESS} THEN 1 ELSE 0 END
          WHERE ${INVITE_GATE}`,
      )
      .bind(...binds),
    db
      .prepare(
        `SELECT i."void" AS void, h."name" AS name,
                (SELECT lower(u."email") FROM "user" u WHERE u."id" = i."invited_by") AS inviter
           FROM "invite" i JOIN "household" h ON h."id" = i."household_id" WHERE i."id" = ?1`,
      )
      .bind(id),
  ]);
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
  // Refused. Read why, only to answer the caller (the decision was made by the INSERT).
  const why = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM "household" WHERE "id" = ?1) AS household,
              EXISTS (SELECT 1 FROM "member" WHERE "user_id" = ?2 AND "household_id" = ?1) AS member,
              (SELECT COUNT(*) FROM "invite" WHERE "created_at" > ?3) >= ?4
              OR (?2 IS NOT NULL AND (
                (SELECT COUNT(*) FROM "invite" p WHERE p."household_id" = ?1 AND ${PENDING("p", "?5")}) >= ?6
                OR (SELECT COUNT(*) FROM "invite" d WHERE d."household_id" = ?1
                    AND d."invited_by" IS NOT NULL AND d."created_at" > ?3) >= ?7
                OR (SELECT COUNT(*) FROM "member" WHERE "household_id" = ?1)
                   + (SELECT COUNT(*) FROM "invite" u WHERE u."household_id" = ?1 AND ${USABLE("u", "?5")}) >= ?8))
              AS limited`,
    )
    .bind(
      householdId,
      inviterId,
      now - DAY_MS,
      MAX_INVITES_PER_DEPLOYMENT_PER_DAY,
      now,
      MAX_PENDING_INVITES_PER_HOUSEHOLD,
      MAX_INVITES_PER_HOUSEHOLD_PER_DAY,
      MAX_MEMBERS_PER_HOUSEHOLD,
    )
    .first<{ household: number; member: number; limited: number }>();
  if (why?.household === 0) return { outcome: "no-household" };
  if (why?.limited === 1) return { outcome: "limit" };
  if (inviterId !== null && why?.member === 0) return { outcome: "not-a-member" };
  return { outcome: "limit" };
}

/**
 * Cancels a pending invitation (void ones too) of that household. True when a row changed; another
 * household's invitation and a nonexistent id give the same false. Cancelling twice is harmless.
 */
export async function cancelInvite(
  db: D1Database,
  householdId: string,
  inviteId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE "invite" SET "cancelled_at" = ?3
        WHERE "id" = ?1 AND "household_id" = ?2 AND "used_at" IS NULL AND "cancelled_at" IS NULL`,
    )
    .bind(inviteId, householdId, now)
    .run();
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
  const { results } = await db
    .prepare(
      `SELECT i."id", i."email", i."created_at", i."expires_at" FROM "invite" i
        WHERE i."household_id" = ?1 AND ${PENDING("i", "?2")}
        ORDER BY i."created_at", i."id"`,
    )
    .bind(householdId, now)
    .all<{ id: string; email: string; created_at: number; expires_at: number | null }>();
  return results.map((r) => ({
    id: r.id,
    email: r.email,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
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

/** Renames a household. The name is cleaned and checked here. */
export async function renameHousehold(
  db: D1Database,
  householdId: string,
  rawName: string,
): Promise<"renamed" | "invalid-name" | "not-found"> {
  const name = cleanHouseholdName(rawName);
  if (name === null) return "invalid-name";
  const result = await db
    .prepare('UPDATE "household" SET "name" = ?2 WHERE "id" = ?1')
    .bind(householdId, name)
    .run();
  return (result.meta.changes ?? 0) === 1 ? "renamed" : "not-found";
}

export type CreateHouseholdResult =
  | { outcome: "invalid-name" | "invalid-address" | "no-addresses" }
  | {
      outcome: "created";
      id: string;
      /** The addresses that should be emailed (those whose invitation is not void). */
      toEmail: string[];
    };

const isConstraintError = (error: unknown) =>
  error instanceof Error && /constraint/i.test(error.message);

/**
 * Operator: makes a household and invitations for `rawAddresses` in ONE batch. The first address is
 * invited as owner, the rest as members; invitations are operator-made (`invited_by` NULL), expire in
 * INVITE_TTL_MS and are exempt from the household limits (and from the deployment's daily one: the
 * operator is trusted). An address that is already a member, or already has a usable invitation,
 * gets a void one and is not in `toEmail`. At least one address is required, or the household would
 * have no way to get an owner. The first household a deployment ever makes gets the id
 * `household`; if the one-row marker says one was made, a random id is used.
 */
export async function createHousehold(
  db: D1Database,
  rawName: string,
  rawAddresses: string[],
  now: number = Date.now(),
): Promise<CreateHouseholdResult> {
  const name = cleanHouseholdName(rawName);
  if (name === null) return { outcome: "invalid-name" };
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
      const binds = [
        newId(),
        address,
        id,
        index === 0 ? "owner" : "member",
        now,
        now + INVITE_TTL_MS,
      ];
      statements.push(
        db.prepare(CANCEL_EXPIRED).bind(...binds.slice(0, 2), null, null, now),
        db
          .prepare(
            `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at",
                                   "expires_at", "used_at", "cancelled_at", "void")
             SELECT ?1, ?2, ?3, ?4, NULL, ?5, ?6, NULL, NULL,
                    CASE WHEN ${KNOWN_ADDRESS} THEN 1 ELSE 0 END`,
          )
          .bind(...binds),
      );
    });
    statements.push(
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
  const voided = new Set(rows.filter((r) => r.void === 1).map((r) => r.email));
  return { outcome: "created", id, toEmail: addresses.filter((a) => !voided.has(a)) };
}

// ---- First household from the allow-list -------------------------------------------------------

/**
 * One-time migration of a single-household deployment: turns the allow-list into the first household
 * (id `household`, named "Household"). Runs only when `deployment_state` has no row, no household
 * exists and the list is not empty; at most once in a deployment's life, because the marker
 * outlives the household. In ONE batch whose first statement is the lock (inserting the marker): the
 * listed addresses that have accounts become members (the first listed is the owner), the others
 * with a valid address get a never-expiring invitation (owner if first listed), and everything that
 * belongs to an address not on the list (accounts, sessions, keys, codes) is deleted. The list is
 * parsed with `parseAllowList`, whose Set keeps the order the addresses were written in. A request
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
  const invitees = JSON.stringify(
    list.map((a, k) => ({ a, k, i: newId() })).filter((entry) => isInvitableAddress(entry.a)),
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
           SELECT u."id", ?2, CASE WHEN lower(u."email") = ?3 THEN 'owner' ELSE 'member' END, ?4
             FROM "user" u WHERE lower(u."email") IN ${inList}`,
        )
        .bind(listJson, FIRST_HOUSEHOLD_ID, firstListed, now),
      db
        .prepare(
          `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at",
                                 "expires_at", "used_at", "cancelled_at", "void")
           SELECT json_extract(j.value, '$.i'), json_extract(j.value, '$.a'), ?1,
                  CASE WHEN json_extract(j.value, '$.k') = 0 THEN 'owner' ELSE 'member' END,
                  NULL, ?2, NULL, NULL, NULL, 0
             FROM json_each(?3) j
            WHERE NOT EXISTS (SELECT 1 FROM "user" u
                              WHERE lower(u."email") = json_extract(j.value, '$.a'))`,
        )
        .bind(FIRST_HOUSEHOLD_ID, now, invitees),
      db.prepare(`DELETE FROM "connector_key" WHERE "email" NOT IN ${inList}`).bind(listJson),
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
