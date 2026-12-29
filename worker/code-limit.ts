/**
 * Per-address limits on sign-in codes: at most MAX_CODES_PER_HOUR in any rolling hour and
 * MAX_CODES_PER_DAY in any rolling 24 hours, counted in D1 (an in-memory counter would not
 * hold across isolates). Each code allows CODE_ATTEMPTS guesses, so the daily cap bounds the
 * guessing budget per address.
 *
 * One statement both counts and records, so two concurrent requests cannot both take the last
 * slot. It throws when D1 fails: the caller treats that as "send nothing" (fail closed).
 * An address that is invited but not yet a member (the person has not signed in once) gets only
 * MAX_CODES_PER_DAY_INVITED a day, which is all anyone needs to accept an invitation and bounds how
 * much mail one invitation can cause. The statement decides that itself, from the member and invite
 * tables, so a race cannot give a non-member the member's budget.
 * The same batch drops code_request rows past 24 hours and sign-in records ("session" rows) whose
 * expiry has passed, so a phone that never comes back does not leave its record for ever.
 * Only codes for addresses that may sign in (permitted by the allow-list while one is set, and a
 * member or invited) ever reach this function.
 */

export const MAX_CODES_PER_HOUR = 5;
export const MAX_CODES_PER_DAY = 10;
export const MAX_CODES_PER_DAY_INVITED = 3;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export async function claimCodeSlot(
  db: D1Database,
  email: string,
  now: number = Date.now(),
): Promise<boolean> {
  const [claim] = await db.batch([
    db
      .prepare(
        `INSERT INTO code_request (email, requested_at)
         SELECT ?1, ?2
         WHERE (SELECT COUNT(*) FROM code_request WHERE email = ?1 AND requested_at > ?3) < ?4
           AND (SELECT COUNT(*) FROM code_request WHERE email = ?1 AND requested_at > ?5) <
               CASE WHEN NOT EXISTS (SELECT 1 FROM "user" u JOIN "member" m ON m."user_id" = u."id"
                                      WHERE lower(u."email") = lower(?1))
                     AND EXISTS (SELECT 1 FROM "invite" i
                                  WHERE i."email" = lower(?1) AND i."used_at" IS NULL
                                    AND i."cancelled_at" IS NULL AND i."void" = 0
                                    AND (i."expires_at" IS NULL OR i."expires_at" > ?2))
                    THEN ?7 ELSE ?6 END`,
      )
      .bind(
        email,
        now,
        now - HOUR_MS,
        MAX_CODES_PER_HOUR,
        now - DAY_MS,
        MAX_CODES_PER_DAY,
        MAX_CODES_PER_DAY_INVITED,
      ),
    // Rows older than 24 hours no longer count; drop them so the table stays tiny.
    db.prepare("DELETE FROM code_request WHERE requested_at <= ?1").bind(now - DAY_MS),
    // Sign-in records (they hold an IP address and a user agent) that have run out. Better Auth
    // stores "expiresAt" as ISO-8601 UTC text with milliseconds ("2027-06-27T02:17:17.458Z"), which
    // sorts like the time it names. The typeof guard keeps a value of any other type (which SQLite
    // would order before every text) from being treated as long past.
    db
      .prepare(`DELETE FROM "session" WHERE typeof("expiresAt") = 'text' AND "expiresAt" <= ?1`)
      .bind(new Date(now).toISOString()),
  ]);
  return (claim?.meta.changes ?? 0) === 1;
}
