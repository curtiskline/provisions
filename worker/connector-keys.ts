// API keys for the Claude connector. A key is `pvc_` and 43 characters of base64url (32 random
// bytes). One key per MEMBER (a user id), kept in D1 as its SHA-256 only, so reading the database
// never reveals a key. A key grants add and read on the list: treat it like a password.
//
// A key belongs to the member who made it, in Settings. It is looked up by its hash, in ONE query
// that follows key -> user -> member row -> household, so the household is the member's CURRENT one
// and a key whose user has no member row finds none. It works only while the user's address is
// permitted by the allow-list (an empty list permits everyone). Removing the person from their
// household deletes the key (worker/households.ts), and so do revoking and replacing it.
//
// Two tables hold keys until the old one is dropped in a later release: "connector_user_key" (by
// user id; the only table a lookup reads) and the old "connector_key" (by address; never read for a
// lookup). Every delete here and in households.ts removes from BOTH, so a row left in the old table
// can never come back to life through a rollback or a later copy.
//
// Log lines are ids only: a refused key whose user is known says the user id and why (never the
// key, never an address); a failed last-used write says the error's name. The key itself exists in
// memory for one call, and is returned once, by `createKey`.

import { CONNECTOR_KEY_PATTERN } from "../shared/connector-key.ts";
import { LAST_USED_INTERVAL_MS } from "../shared/limits.ts";
import { listPermits } from "./allowlist.ts";
import { type HouseholdId, householdIdOfMember } from "./household-ref.ts";
import { ensureFirstHousehold } from "./households.ts";

/** How many keys one member may make in any rolling 24 hours (replacing counts as making). */
export const MAX_KEYS_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A fresh key: `pvc_` plus 32 random bytes as base64url (43 characters). */
export function generateKey(): string {
  return `pvc_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** The SHA-256 of a key as lower-case hex: what is stored and what a lookup uses. */
export async function hashKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Counts and records one key creation for a user in a single statement, so two concurrent requests
 * cannot both take the last slot: at most MAX_KEYS_PER_DAY in any rolling 24 hours. The count is
 * kept in D1 (table "connector_key_request": a user id and a time, no address), because an in-memory
 * counter would not hold across isolates; rows older than 24 hours are dropped in the same batch.
 * True when the slot was taken.
 */
export async function claimKeySlot(
  db: D1Database,
  userId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const [claim] = await db.batch([
    db
      .prepare(
        `INSERT INTO "connector_key_request" ("user_id", "requested_at")
         SELECT ?1, ?2
          WHERE (SELECT COUNT(*) FROM "connector_key_request"
                  WHERE "user_id" = ?1 AND "requested_at" > ?3) < ?4`,
      )
      .bind(userId, now, now - DAY_MS, MAX_KEYS_PER_DAY),
    db.prepare('DELETE FROM "connector_key_request" WHERE "requested_at" <= ?1').bind(now - DAY_MS),
  ]);
  return (claim?.meta.changes ?? 0) === 1;
}

/**
 * Makes a key for a member, replacing any they had in either table. The old key stops working at
 * once. The new key is returned here and nowhere else. The write itself is conditional on the user
 * being a member at that moment, so a removal racing the caller's own check cannot leave a key row
 * for a non-member. Null when the user is not a member (nothing was written).
 */
export async function createKey(
  db: D1Database,
  userId: string,
  now: number = Date.now(),
): Promise<{ key: string; replaced: boolean; createdAt: number } | null> {
  const key = generateKey();
  const hash = await hashKey(key);
  const [before, write] = await db.batch<{ n: number }>([
    db.prepare('SELECT COUNT(*) AS n FROM "connector_user_key" WHERE "user_id" = ?1').bind(userId),
    db
      .prepare(
        `INSERT INTO "connector_user_key" ("user_id", "key_hash", "created_at", "last_used_at")
         SELECT ?1, ?2, ?3, NULL
          WHERE EXISTS (SELECT 1 FROM "member" WHERE "user_id" = ?1)
         ON CONFLICT ("user_id") DO UPDATE SET
           "key_hash" = excluded."key_hash",
           "created_at" = excluded."created_at",
           "last_used_at" = NULL`,
      )
      .bind(userId, hash, now),
    // The old table too: a replaced key must not survive there.
    db
      .prepare(
        `DELETE FROM "connector_key"
          WHERE "email" IN (SELECT lower(u."email") FROM "user" u WHERE u."id" = ?1)`,
      )
      .bind(userId),
  ]);
  if ((write?.meta.changes ?? 0) === 0) return null;
  return { key, replaced: (before?.results[0]?.n ?? 0) > 0, createdAt: now };
}

export interface OwnKey {
  createdAt: number;
  lastUsedAt: number | null;
}

/** The dates of THIS user's key, or null when they have none. Never a hash, never another user's. */
export async function keyOf(db: D1Database, userId: string): Promise<OwnKey | null> {
  const row = await db
    .prepare('SELECT "created_at", "last_used_at" FROM "connector_user_key" WHERE "user_id" = ?1')
    .bind(userId)
    .first<{ created_at: number; last_used_at: number | null }>();
  return row === null ? null : { createdAt: row.created_at, lastUsedAt: row.last_used_at };
}

export interface KeyListing {
  email: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** The keys held by one household's members: their address and dates. Never a hash. */
export async function listHouseholdKeys(
  db: D1Database,
  householdId: string,
): Promise<KeyListing[]> {
  const { results } = await db
    .prepare(
      `SELECT lower(u."email") AS email, k."created_at", k."last_used_at"
         FROM "connector_user_key" k
         JOIN "member" m ON m."user_id" = k."user_id"
         JOIN "user" u ON u."id" = k."user_id"
        WHERE m."household_id" = ?1
        ORDER BY lower(u."email")`,
    )
    .bind(householdId)
    .all<{ email: string; created_at: number; last_used_at: number | null }>();
  return results.map((row) => ({
    email: row.email,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));
}

/** Deletes a user's key from both tables. True when they had one (in the table lookups read). */
export async function revokeKey(db: D1Database, userId: string): Promise<boolean> {
  const [removed] = await db.batch([
    db.prepare('DELETE FROM "connector_user_key" WHERE "user_id" = ?1').bind(userId),
    db
      .prepare(
        `DELETE FROM "connector_key"
          WHERE "email" IN (SELECT lower(u."email") FROM "user" u WHERE u."id" = ?1)`,
      )
      .bind(userId),
  ]);
  return (removed?.meta.changes ?? 0) > 0;
}

/**
 * The operator's revoke: deletes the key (both tables) of the member of THIS household with that
 * address (normalised by the caller). An address that belongs to another household, or to nobody,
 * changes nothing. True when a key was deleted.
 */
export async function revokeKeyOfMember(
  db: D1Database,
  householdId: string,
  email: string,
): Promise<boolean> {
  const member = `SELECT m."user_id", lower(u."email") AS email
                    FROM "member" m JOIN "user" u ON u."id" = m."user_id"
                   WHERE m."household_id" = ?1 AND lower(u."email") = ?2`;
  const [removed] = await db.batch([
    db
      .prepare(
        `DELETE FROM "connector_user_key" WHERE "user_id" IN (SELECT "user_id" FROM (${member}))`,
      )
      .bind(householdId, email),
    db
      .prepare(`DELETE FROM "connector_key" WHERE "email" IN (SELECT email FROM (${member}))`)
      .bind(householdId, email),
  ]);
  return (removed?.meta.changes ?? 0) > 0;
}

export interface KeyHolder {
  /** The member the key belongs to. */
  userId: string;
  /** The member's CURRENT household: the only one the key can reach. */
  household: HouseholdId;
  /** The key's hash, from which the connector's device ID is derived. */
  hash: string;
}

/**
 * The key a request presents, or null. Claude may send it as `Authorization: Bearer <key>`, as
 * `Authorization: <key>` or as `X-API-Key: <key>`. If both headers are present they must agree.
 * Null also for a header that cannot be read, so every failure looks alike to the caller.
 */
export function presentedKey(headers: Headers): string | null {
  const authorization = headers.get("authorization");
  const apiKey = headers.get("x-api-key");
  let fromAuthorization: string | null = null;
  if (authorization !== null) {
    fromAuthorization =
      /^Bearer (\S+)$/.exec(authorization)?.[1] ?? /^(\S+)$/.exec(authorization)?.[1] ?? null;
    if (fromAuthorization === null) return null;
  }
  if (fromAuthorization !== null && apiKey !== null && fromAuthorization !== apiKey) return null;
  return fromAuthorization ?? apiKey;
}

interface Resolved {
  user_id: string;
  email: string | null;
  household_id: string | null;
  last_used_at: number | null;
}

/**
 * Who the request's key stands for, or null. Null for every kind of failure alike (no key, a
 * malformed one, an unknown or revoked one, a user the list no longer permits, a user with no
 * member row), so the caller can answer all of them the same way. A failure costs two reads (the new
 * table, then the old one) and writes nothing; only a key found in the OLD table starts the
 * first-household step (which copies it) and looks again. A key not shaped like a key never reaches
 * the database.
 */
export async function authenticateKey(
  db: D1Database,
  allowedEmails: string | undefined,
  headers: Headers,
  now: number = Date.now(),
): Promise<KeyHolder | null> {
  const key = presentedKey(headers);
  if (key === null || !CONNECTOR_KEY_PATTERN.test(key)) return null;
  const hash = await hashKey(key);
  // The key -> user -> member -> household chain in one query. The left joins let a key whose user
  // has no member row be told from an unknown key, for the log only: the caller sees no difference.
  const seen: { user: string | null; why: "not-a-member" | "not-permitted" } = {
    user: null,
    why: "not-a-member",
  };
  const look = async (): Promise<Resolved | null> => {
    const found = await db
      .prepare(
        `SELECT k."user_id", u."email", m."household_id", k."last_used_at"
           FROM "connector_user_key" k
           LEFT JOIN "user" u ON u."id" = k."user_id"
           LEFT JOIN "member" m ON m."user_id" = k."user_id"
          WHERE k."key_hash" = ?1`,
      )
      .bind(hash)
      .first<Resolved>();
    if (found === null) return null;
    if (found.household_id === null || found.email === null) {
      seen.user = found.user_id;
      seen.why = "not-a-member";
      return null;
    }
    if (!listPermits(allowedEmails, found.email)) {
      seen.user = found.user_id;
      seen.why = "not-permitted";
      return null;
    }
    seen.user = null;
    return found;
  };
  let row = await look();
  if (row === null) {
    // The first-household step copies an OLD-table key into the new table, so it is needed only
    // when this very key is in the old table. For any other miss it must not run: a stranger's
    // request must not be able to start it (it creates the household and deletes accounts).
    const old = await db
      .prepare('SELECT 1 AS found FROM "connector_key" WHERE "key_hash" = ?1')
      .bind(hash)
      .first<{ found: number }>();
    if (old !== null) {
      await ensureFirstHousehold(db, allowedEmails);
      row = await look();
    }
  }
  if (row === null || row.household_id === null) {
    if (seen.user !== null) {
      console.log(
        JSON.stringify({
          event: "connector.refused",
          household: null,
          user: seen.user,
          outcome: seen.why,
        }),
      );
    }
    return null;
  }
  if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_INTERVAL_MS) {
    // Best effort: a failed write must not fail the call. The condition is repeated in SQL so two
    // calls at the same moment write once.
    try {
      await db
        .prepare(
          `UPDATE "connector_user_key" SET "last_used_at" = ?1
           WHERE "key_hash" = ?2 AND ("last_used_at" IS NULL OR "last_used_at" <= ?3)`,
        )
        .bind(now, hash, now - LAST_USED_INTERVAL_MS)
        .run();
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "connector.error",
          stage: "last-used",
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    }
  }
  return {
    userId: row.user_id,
    hash,
    household: householdIdOfMember({ householdId: row.household_id }),
  };
}
