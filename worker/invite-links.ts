// Invite links: the rules, in one place. Nothing else writes the invite_link table. A link is made by
// the operator, lasts LINK_TTL_MS and can start LINK_MAX_USES households; each household made counts
// as one use. Only the SHA-256 of the token is stored (the token is shown once, when the link is made),
// so reading the database cannot give anyone a working link.
//
// A use is taken with ONE conditional UPDATE and its outcome read from `meta.changes`, so twelve
// people opening the last two uses at once cannot make more than ten households (the pattern of
// code-limit.ts and households.ts). This module logs nothing. Times are milliseconds.

import { base64url, hashKey } from "./connector-keys.ts";

export const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LINK_MAX_USES = 10;

/** The longest token the public routes read the database for: a real one is 43 characters. */
export const MAX_TOKEN_LENGTH = 128;

export type LinkStatus = "active" | "expired" | "used-up" | "revoked";

export interface MadeLink {
  id: string;
  /** The token, in the link. Shown once: it is not stored and cannot be read back. */
  token: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
}

export interface LinkRow {
  id: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
  revokedAt: number | null;
  status: LinkStatus;
}

interface StoredLink {
  id: string;
  created_at: number;
  expires_at: number;
  max_uses: number;
  uses: number;
  revoked_at: number | null;
}

/** Revoked wins, then expired (at its expiry time exactly, it is expired), then used up. */
function statusOf(link: StoredLink, now: number): LinkStatus {
  if (link.revoked_at !== null) return "revoked";
  if (link.expires_at <= now) return "expired";
  if (link.uses >= link.max_uses) return "used-up";
  return "active";
}

/** Makes a link: a fresh random token (32 bytes as base64url) and id; stores the token's hash only. */
export async function makeLink(db: D1Database, now: number = Date.now()): Promise<MadeLink> {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const made: MadeLink = {
    id: crypto.randomUUID(),
    token,
    createdAt: now,
    expiresAt: now + LINK_TTL_MS,
    maxUses: LINK_MAX_USES,
  };
  await db
    .prepare(
      `INSERT INTO "invite_link" ("id", "token_hash", "created_at", "expires_at", "max_uses", "uses", "revoked_at")
       VALUES (?1, ?2, ?3, ?4, ?5, 0, NULL)`,
    )
    .bind(made.id, await hashKey(token), made.createdAt, made.expiresAt, made.maxUses)
    .run();
  return made;
}

/**
 * The id of the link this token belongs to when it can be used right now (not revoked, not expired,
 * uses left), else null. A token that is not a string, is empty or is longer than MAX_TOKEN_LENGTH is
 * null without a database read. This is a look, not a claim: use `claimUse` to take a use.
 */
export async function findUsableLink(
  db: D1Database,
  token: unknown,
  now: number = Date.now(),
): Promise<string | null> {
  if (typeof token !== "string" || token === "" || token.length > MAX_TOKEN_LENGTH) return null;
  const row = await db
    .prepare(
      `SELECT "id", "created_at", "expires_at", "max_uses", "uses", "revoked_at" FROM "invite_link"
       WHERE "token_hash" = ?1`,
    )
    .bind(await hashKey(token))
    .first<StoredLink>();
  return row !== null && statusOf(row, now) === "active" ? row.id : null;
}

/**
 * Takes one use, atomically: true only when exactly one row changed, which needs the link to be
 * unrevoked, unexpired and below its limit at this very moment.
 */
export async function claimUse(
  db: D1Database,
  linkId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE "invite_link" SET "uses" = "uses" + 1
       WHERE "id" = ?1 AND "revoked_at" IS NULL AND "expires_at" > ?2 AND "uses" < "max_uses"`,
    )
    .bind(linkId, now)
    .run();
  return result.meta.changes === 1;
}

/** Gives a use back, for when the household it was taken for could not be made. Never below zero. */
export async function releaseUse(db: D1Database, linkId: string): Promise<void> {
  await db
    .prepare('UPDATE "invite_link" SET "uses" = "uses" - 1 WHERE "id" = ?1 AND "uses" > 0')
    .bind(linkId)
    .run();
}

const toRow = (r: StoredLink, now: number): LinkRow => ({
  id: r.id,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  maxUses: r.max_uses,
  uses: r.uses,
  revokedAt: r.revoked_at,
  status: statusOf(r, now),
});

/** The most links `listLinks` returns (the newest). */
export const LINK_LIST_LIMIT = 100;

/** The newest LINK_LIST_LIMIT links, newest first, with their status at `now`. Never a token or a hash. */
export async function listLinks(db: D1Database, now: number = Date.now()): Promise<LinkRow[]> {
  const { results } = await db
    .prepare(
      `SELECT "id", "created_at", "expires_at", "max_uses", "uses", "revoked_at" FROM "invite_link"
       ORDER BY "created_at" DESC, "id" LIMIT ?1`,
    )
    .bind(LINK_LIST_LIMIT)
    .all<StoredLink>();
  return results.map((r) => toRow(r, now));
}

/** One link by id, with its status at `now`, or null when there is none. Never a token or a hash. */
export async function getLink(
  db: D1Database,
  id: string,
  now: number = Date.now(),
): Promise<LinkRow | null> {
  const row = await db
    .prepare(
      `SELECT "id", "created_at", "expires_at", "max_uses", "uses", "revoked_at" FROM "invite_link"
       WHERE "id" = ?1`,
    )
    .bind(id)
    .first<StoredLink>();
  return row === null ? null : toRow(row, now);
}

/**
 * Revokes a link: sets `revoked_at` once. "revoked" the first time, "already-revoked" after that
 * (the first time stays on record), "not-found" for an id that is not a link. Households already
 * made from it are untouched.
 */
export async function revokeLink(
  db: D1Database,
  id: string,
  now: number = Date.now(),
): Promise<"revoked" | "already-revoked" | "not-found"> {
  const result = await db
    .prepare('UPDATE "invite_link" SET "revoked_at" = ?2 WHERE "id" = ?1 AND "revoked_at" IS NULL')
    .bind(id, now)
    .run();
  if (result.meta.changes === 1) return "revoked";
  const exists = await db
    .prepare('SELECT 1 AS found FROM "invite_link" WHERE "id" = ?1')
    .bind(id)
    .first();
  return exists === null ? "not-found" : "already-revoked";
}

/** How many links are active at `now`, for the overview. */
export async function countActiveLinks(db: D1Database, now: number = Date.now()): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM "invite_link"
       WHERE "revoked_at" IS NULL AND "expires_at" > ?1 AND "uses" < "max_uses"`,
    )
    .bind(now)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
