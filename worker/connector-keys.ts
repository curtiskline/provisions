// API keys for the Claude connector. A key is `pvc_` and 43 characters of base64url (32 random
// bytes). One key per member address, kept in D1 as its SHA-256 only, so reading the database
// never reveals a key. A key grants add and read on the list: treat it like a password.
//
// A key is looked up by its hash. It works only while its address is permitted by the allow-list (an
// empty list permits everyone) AND the address belongs to an account that is a member of a household;
// the key then acts on THAT household. Removing an address from a non-empty ALLOWED_EMAILS, or the
// person from their household, ends its key without touching the table.
//
// The only log line is the one for a failed last-used write (the error's name, nothing else). The key
// itself exists in memory for one call, and is returned once, by `createKey`.

import { CONNECTOR_KEY_PATTERN } from "../shared/connector-key.ts";
import { LAST_USED_INTERVAL_MS } from "../shared/limits.ts";
import { listPermits } from "./allowlist.ts";
import { type HouseholdId, householdIdOfMember } from "./household-ref.ts";
import { membershipOfAddress } from "./membership.ts";

function base64url(bytes: Uint8Array): string {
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
 * Makes a key for an address (already normalised and permitted: the caller checks), replacing any it
 * had. The old key stops working at once. The new key is returned here and nowhere else. The write
 * itself is conditional on the address being a member at that moment (one statement joining user to
 * member), so a removal racing the caller's own check cannot leave a key row for a non-member. Null
 * when the address is not a member (nothing was written).
 */
export async function createKey(
  db: D1Database,
  email: string,
  now: number = Date.now(),
): Promise<{ key: string; replaced: boolean } | null> {
  const key = generateKey();
  const hash = await hashKey(key);
  const [before, write] = await db.batch<{ n: number }>([
    db.prepare('SELECT COUNT(*) AS n FROM "connector_key" WHERE "email" = ?1').bind(email),
    db
      .prepare(
        `INSERT INTO "connector_key" ("email", "key_hash", "created_at", "last_used_at")
         SELECT ?1, ?2, ?3, NULL
          WHERE EXISTS (SELECT 1 FROM "user" u JOIN "member" m ON m."user_id" = u."id"
                         WHERE lower(u."email") = ?1)
         ON CONFLICT ("email") DO UPDATE SET
           "key_hash" = excluded."key_hash",
           "created_at" = excluded."created_at",
           "last_used_at" = NULL`,
      )
      .bind(email, hash, now),
  ]);
  if ((write?.meta.changes ?? 0) === 0) return null;
  return { key, replaced: (before?.results[0]?.n ?? 0) > 0 };
}

export interface KeyListing {
  email: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Every key's address and dates. Never a hash. */
export async function listKeys(db: D1Database): Promise<KeyListing[]> {
  const { results } = await db
    .prepare('SELECT "email", "created_at", "last_used_at" FROM "connector_key" ORDER BY "email"')
    .all<{ email: string; created_at: number; last_used_at: number | null }>();
  return results.map((row) => ({
    email: row.email,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));
}

/** Deletes an address's key. True when there was one. */
export async function revokeKey(db: D1Database, email: string): Promise<boolean> {
  const result = await db
    .prepare('DELETE FROM "connector_key" WHERE "email" = ?1')
    .bind(email)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export interface KeyHolder {
  email: string;
  /** The household the key's holder belongs to: the only one the key can reach. */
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

/**
 * Who the request's key stands for, or null. Null for every kind of failure alike (no key, a
 * malformed one, an unknown or revoked one, an address the list no longer permits, an address that is
 * not a member), so the caller can answer all of them the same way. A key not shaped like a key never reaches the database.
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
  const row = await db
    .prepare('SELECT "email", "last_used_at" FROM "connector_key" WHERE "key_hash" = ?1')
    .bind(hash)
    .first<{ email: string; last_used_at: number | null }>();
  if (row === null || !listPermits(allowedEmails, row.email)) return null;
  // The key's address -> its account -> its member row (after the first-household step) -> household.
  const member = await membershipOfAddress(db, allowedEmails, row.email);
  if (member === null) return null;
  if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_INTERVAL_MS) {
    // Best effort: a failed write must not fail the call. The condition is repeated in SQL so two
    // calls at the same moment write once.
    try {
      await db
        .prepare(
          `UPDATE "connector_key" SET "last_used_at" = ?1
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
  return { email: row.email, hash, household: householdIdOfMember(member) };
}
