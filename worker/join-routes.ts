// The public half of invite links: the two routes a person reaches by opening a link while signed out.
// Mounted in worker/index.ts after the CSRF guard (so the Origin and the JSON content type were
// checked) and before requireHousehold (the caller has no session and no household yet).
//
//   POST /api/join/check  { token }               200 { ok: true } | 404 { error: "invalid_link" }
//   POST /api/join        { token, email, name }  200 { ok: true } | 404 invalid_link | 400 invalid_address
//                                                 | 400 invalid_name | 500 { error: "internal" }
//
// What a caller can learn is kept as small as it can be. A link that is unknown, expired, revoked or
// used up (and a body that cannot be read at all) all answer the same 404, and no answer carries a
// count or a date. `invalid_address` and `invalid_name` depend only on what was typed. Past those, an
// address the allow-list does not permit, a member's address and an address that already holds ANY
// usable invitation get the same `200 { ok: true }` as a success, and make and claim nothing: the
// answer must not tell a stranger whether an address is known, and a link holder must not be able to
// cancel the invitation somebody is waiting on (making a household for that address would cancel a
// member-made one). That person simply signs in the normal way.
//
// On success the client asks for a sign-in code and signs in with the ordinary routes; the waiting
// owner invitation made here is what makes that person the household's owner. No email is sent from
// here (they ask for their own code next), and the allowance of sign-in codes is not reset.
//
// Knowingly not hidden: the status and body of the made and not-made answers are identical, but
// their timing is not (making a household takes longer), and a link holder could measure it. This is
// accepted because every probe of an unknown address spends one of the link's uses.
//
// Logging: one flat line (like the `admin` and `household.*` lines) for each request that got as far
// as the address check: { event: "join_link", created: 0 | 1 } and `household` (the id) when one was
// made. Never the address, the name or the token. Every answer carries Cache-Control: no-store.

import type { Context } from "hono";
import {
  cleanHouseholdName,
  isInvitableAddress,
  normalizeAddress,
} from "../shared/household-rules.ts";
import { type ActionDeps, createHouseholdAction, parseAddress } from "./admin-actions.ts";
import { listPermits } from "./allowlist.ts";
import { ensureFirstHousehold, hasUsableInvite, isMemberAddress } from "./households.ts";
import { claimUse, findUsableLink, releaseUse } from "./invite-links.ts";
import { type AppEnv, waitUntilOf } from "./session.ts";
import { readCapped } from "./sync.ts";

/** A token, an address and a name fit in far less than this. */
const MAX_JOIN_BODY_BYTES = 2048;
/** The longest name text read before the name rules run (the same bound the operator's route uses). */
const MAX_NAME_INPUT = 200;

type Json = Record<string, unknown>;

function answer(c: Context<AppEnv>, body: Json, status: 200 | 400 | 404 | 500 = 200): Response {
  const res = c.json(body, status);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

const invalidLink = (c: Context<AppEnv>) => answer(c, { error: "invalid_link" }, 404);
const done = (c: Context<AppEnv>) => answer(c, { ok: true });

/** The JSON object in the body, or null when there is none that can be read (too large included). */
async function readBody(c: Context<AppEnv>): Promise<Json | null> {
  const body = await readCapped(c.req.raw, MAX_JOIN_BODY_BYTES);
  if (body.kind !== "bytes") return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : null;
  } catch {
    return null;
  }
}

const logJoin = (created: number, household?: string) =>
  console.log(
    JSON.stringify({
      event: "join_link",
      created,
      ...(household === undefined ? {} : { household }),
    }),
  );

/**
 * Gives a use back without ever throwing: a failing release must not change the answer or skip the
 * log line (the use then stays taken, the safe side).
 */
async function giveBack(db: D1Database, linkId: string): Promise<void> {
  try {
    await releaseUse(db, linkId);
  } catch {
    // Nothing more can be done here; the caller still answers and logs.
  }
}

export async function handleJoinCheck(c: Context<AppEnv>): Promise<Response> {
  const body = await readBody(c);
  if (body === null) return invalidLink(c);
  return (await findUsableLink(c.env.DB, body.token)) === null ? invalidLink(c) : done(c);
}

export async function handleJoin(c: Context<AppEnv>): Promise<Response> {
  const body = await readBody(c);
  if (body === null) return invalidLink(c);
  const linkId = await findUsableLink(c.env.DB, body.token);
  if (linkId === null) return invalidLink(c);

  // Decided from the input alone, never from anything stored.
  const email = parseAddress(body.email);
  const address = email === null ? "" : normalizeAddress(email);
  if (email === null || !isInvitableAddress(address)) {
    return answer(c, { error: "invalid_address" }, 400);
  }
  const name =
    typeof body.name === "string" && body.name.length <= MAX_NAME_INPUT
      ? cleanHouseholdName(body.name)
      : null;
  if (name === null) return answer(c, { error: "invalid_name" }, 400);

  const { env } = c;
  // The first-household step runs first (as it does before a sign-in), so an upgraded deployment's
  // old list is a household before this address is judged.
  await ensureFirstHousehold(env.DB, env.ALLOWED_EMAILS);
  if (
    !listPermits(env.ALLOWED_EMAILS, address) ||
    (await isMemberAddress(env.DB, address)) ||
    (await hasUsableInvite(env.DB, address))
  ) {
    logJoin(0);
    return done(c);
  }

  if (!(await claimUse(env.DB, linkId))) {
    // Used up, expired or revoked since the look above.
    logJoin(0);
    return invalidLink(c);
  }
  const deps: ActionDeps = {
    env,
    origin: new URL(c.req.url).origin,
    waitUntil: waitUntilOf(c),
  };
  let result: Awaited<ReturnType<typeof createHouseholdAction>>;
  try {
    result = await createHouseholdAction(deps, name, [address], { linkId });
  } catch {
    // Nothing is known about what was written: give the use back and say only that it failed.
    await giveBack(env.DB, linkId);
    logJoin(0);
    return answer(c, { error: "internal" }, 500);
  }
  if (result.ok) {
    logJoin(1, result.id);
    return done(c);
  }
  // A household that could not be taken back may still exist, so its use stays taken; every other
  // refusal left nothing behind and gives the use back.
  if (result.error !== "rollback_failed") await giveBack(env.DB, linkId);
  logJoin(0);
  // Someone else made the address a member or invited it a moment ago: the same answer as step 3.
  if (result.error === "owner_unusable") return done(c);
  if (result.error === "invalid_name") return answer(c, { error: "invalid_name" }, 400);
  return answer(c, { error: "internal" }, 500);
}
