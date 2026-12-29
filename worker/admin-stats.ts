// The figures the operator's admin pages show. Counts and dates only: never an item name, a note, a
// store name, an IP address, a browser description or a sign-in code's address. Nothing here writes,
// and nothing new is stored about anyone: every figure is derived from rows that already exist.
//
// Every function takes the database (and `now`, so a test controls time) and names its columns.
// The session queries read only "userId", "updatedAt" and "expiresAt"; "ipAddress" and "userAgent"
// are never selected. The code-request count reads no column at all.
//
// "Last active day" is the newest "updatedAt" among a person's session rows, as a UTC calendar day.
// Better Auth moves a session's "updatedAt" and "expiresAt" together at most once a day while the
// device is in use. Both are ISO-8601 UTC text with milliseconds, which sorts like the time it names
// (see worker/code-limit.ts), so the comparisons below are text comparisons; the typeof guard keeps a
// value of any other type from being read as a date.
//
// D1 round trips are constant per call (they do not grow with the number of rows).

import type { HouseholdCounts } from "./household.ts";
import { existingHouseholdIds, type HouseholdBinding, householdStub } from "./household-ref.ts";
import {
  getHousehold,
  type HouseholdRow,
  listMembers,
  listPendingInvitesDetailed,
  PENDING,
} from "./households.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

const iso = (ms: number): string => new Date(ms).toISOString();
/** A time in milliseconds as its UTC calendar day, "YYYY-MM-DD". */
const dayOf = (ms: number): string => iso(ms).slice(0, 10);

/** The newest "updatedAt" among the session rows of the user `userExpr`, as a UTC day or NULL. */
const LAST_DAY = (userExpr: string) =>
  `(SELECT substr(MAX(s."updatedAt"), 1, 10) FROM "session" s
     WHERE s."userId" = ${userExpr} AND typeof(s."updatedAt") = 'text')`;

/** A requested page size as the size used: the default when missing or invalid, else capped. */
export function clampPageSize(requested: number | undefined): number {
  return requested !== undefined && Number.isSafeInteger(requested) && requested >= 1
    ? Math.min(requested, MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE;
}

export interface DeploymentTotals {
  households: number;
  /** Member rows. */
  people: number;
  /** Distinct members with a session renewed in the last 7 days. */
  active7: number;
  active30: number;
  /** Invitations still waiting, counted as `listPendingInvites` counts them (void ones included). */
  invitationsWaiting: number;
  /** Sign-in codes sent in the last 24 hours. */
  codesSent24h: number;
}

/** One D1 round trip. */
export async function deploymentTotals(db: D1Database, now: number): Promise<DeploymentTotals> {
  const active = (iso_: string) =>
    `(SELECT COUNT(DISTINCT m."user_id") FROM "member" m JOIN "session" s ON s."userId" = m."user_id"
       WHERE typeof(s."updatedAt") = 'text' AND s."updatedAt" >= ${iso_})`;
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM "household") AS households,
              (SELECT COUNT(*) FROM "member") AS people,
              ${active("?2")} AS active7,
              ${active("?3")} AS active30,
              (SELECT COUNT(*) FROM "invite" i WHERE ${PENDING("i", "?1")}) AS invitations,
              (SELECT COUNT(*) FROM "code_request" WHERE "requested_at" > ?4) AS codes`,
    )
    .bind(now, iso(now - 7 * DAY_MS), iso(now - 30 * DAY_MS), now - DAY_MS)
    .first<{
      households: number;
      people: number;
      active7: number;
      active30: number;
      invitations: number;
      codes: number;
    }>();
  return {
    households: row?.households ?? 0,
    people: row?.people ?? 0,
    active7: row?.active7 ?? 0,
    active30: row?.active30 ?? 0,
    invitationsWaiting: row?.invitations ?? 0,
    codesSent24h: row?.codes ?? 0,
  };
}

export interface HouseholdSummary {
  id: string;
  name: string;
  createdAt: number;
  members: number;
  invitationsWaiting: number;
  /** The newest among the members' last active days, or null. */
  lastActiveDay: string | null;
}

export interface HouseholdPage {
  rows: HouseholdSummary[];
  /** Households in the deployment. */
  total: number;
  /** The page these rows are (1-based). */
  page: number;
  /** How many pages there are: 0 when there is no household at all. */
  pages: number;
}

/**
 * One page of households, oldest first (creation time, then id: the order `listHouseholds` uses).
 * Returns null for a page the caller should answer 404: not an integer, below 1, or beyond the last
 * page. An empty deployment answers page 1 with `{ rows: [], total: 0, pages: 0 }`, which is not
 * null, so "no households yet" and "no such page" cannot be confused. One D1 round trip (a batch)
 * for a valid page number; none for a malformed one.
 */
export async function householdRows(
  db: D1Database,
  options: { page: number; pageSize?: number },
  now: number,
): Promise<HouseholdPage | null> {
  const { page } = options;
  if (!Number.isSafeInteger(page) || page < 1) return null;
  const pageSize = clampPageSize(options.pageSize);
  const [count, listed] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT COUNT(*) AS n FROM "household"'),
    db
      .prepare(
        `SELECT h."id", h."name", h."created_at",
                (SELECT COUNT(*) FROM "member" m WHERE m."household_id" = h."id") AS members,
                (SELECT COUNT(*) FROM "invite" i
                  WHERE i."household_id" = h."id" AND ${PENDING("i", "?1")}) AS invitations,
                (SELECT substr(MAX(s."updatedAt"), 1, 10) FROM "session" s
                   JOIN "member" m2 ON m2."user_id" = s."userId"
                  WHERE m2."household_id" = h."id" AND typeof(s."updatedAt") = 'text') AS last_day
           FROM "household" h ORDER BY h."created_at", h."id" LIMIT ?2 OFFSET ?3`,
      )
      .bind(now, pageSize, (page - 1) * pageSize),
  ]);
  const total = (count?.results[0] as { n: number } | undefined)?.n ?? 0;
  const pages = Math.ceil(total / pageSize);
  if (page > Math.max(pages, 1)) return null;
  const rows = (
    (listed?.results ?? []) as {
      id: string;
      name: string;
      created_at: number;
      members: number;
      invitations: number;
      last_day: string | null;
    }[]
  ).map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    members: r.members,
    invitationsWaiting: r.invitations,
    lastActiveDay: r.last_day,
  }));
  return { rows, total, page, pages };
}

export interface MemberDetail {
  userId: string;
  email: string;
  role: "owner" | "member";
  joinedAt: number;
  lastActiveDay: string | null;
  /** Session rows that have not expired. */
  devices: number;
  /** The Claude connector key's dates (never the key), or null when the member has none. */
  connectorKey: { createdAt: number; lastUsedDay: string | null } | null;
}

export interface InvitationDetail {
  id: string;
  email: string;
  createdAt: number;
  /** Null for a first-household invitation, which never expires. */
  expiresAt: number | null;
  /** False for a void invitation, which can never be used. */
  usable: boolean;
  /** True when a member sent it; false for the operator. */
  byMember: boolean;
}

export interface HouseholdDetail {
  household: HouseholdRow;
  /** Owners first, then by when they joined. */
  members: MemberDetail[];
  invitations: InvitationDetail[];
}

/**
 * One household with its members and waiting invitations, or null when no such household exists.
 * Four D1 round trips, issued together (the household, the members, the per-member figures, the
 * invitations), whatever the number of members.
 */
export async function householdDetail(
  db: D1Database,
  householdId: string,
  now: number,
): Promise<HouseholdDetail | null> {
  const [household, members, figures, invites] = await Promise.all([
    getHousehold(db, householdId),
    listMembers(db, householdId),
    db
      .prepare(
        `SELECT m."user_id", ${LAST_DAY('m."user_id"')} AS last_day,
                (SELECT COUNT(*) FROM "session" s
                  WHERE s."userId" = m."user_id" AND typeof(s."expiresAt") = 'text'
                    AND s."expiresAt" > ?2) AS devices,
                k."created_at" AS key_created, k."last_used_at" AS key_used
           FROM "member" m LEFT JOIN "connector_user_key" k ON k."user_id" = m."user_id"
          WHERE m."household_id" = ?1`,
      )
      .bind(householdId, iso(now))
      .all<{
        user_id: string;
        last_day: string | null;
        devices: number;
        key_created: number | null;
        key_used: number | null;
      }>(),
    listPendingInvitesDetailed(db, householdId, now),
  ]);
  if (household === null) return null;
  const byUser = new Map(figures.results.map((r) => [r.user_id, r]));
  return {
    household,
    members: members.map((m) => {
      const f = byUser.get(m.userId);
      return {
        userId: m.userId,
        email: m.email,
        role: m.role,
        joinedAt: m.joinedAt,
        lastActiveDay: f?.last_day ?? null,
        devices: f?.devices ?? 0,
        connectorKey:
          f?.key_created == null
            ? null
            : {
                createdAt: f.key_created,
                lastUsedDay: f.key_used === null ? null : dayOf(f.key_used),
              },
      };
    }),
    invitations: invites.map((i) => ({
      id: i.id,
      email: i.email,
      createdAt: i.createdAt,
      expiresAt: i.expiresAt,
      usable: !i.void,
      byMember: i.byMember,
    })),
  };
}

/**
 * The counts of each household's list, asked of each object in parallel. D1 is asked first (one
 * query) which of the ids are households; an id that is not, is malformed, or is past
 * MAX_PAGE_SIZE ids maps to null and no object is reached for it. A household whose call throws or
 * answers an error also maps to null; the others are unaffected.
 */
export async function countsFor(
  env: HouseholdBinding,
  db: D1Database,
  ids: readonly string[],
): Promise<Map<string, HouseholdCounts | null>> {
  const wanted = ids.slice(0, MAX_PAGE_SIZE);
  const known = await existingHouseholdIds(db, wanted);
  const entries = await Promise.all(
    ids.map(async (id): Promise<[string, HouseholdCounts | null]> => {
      const householdId = wanted.includes(id) ? known.get(id) : undefined;
      if (householdId === undefined) return [id, null];
      try {
        const answer = await householdStub(env, householdId).adminCounts();
        return [id, "error" in answer ? null : answer];
      } catch {
        return [id, null];
      }
    }),
  );
  return new Map(entries);
}
