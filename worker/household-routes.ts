// What a household's own members do from Settings: see who is in it, invite, cancel an invitation,
// and (the owner) remove a member and rename the household. All under /api/household, behind the
// cross-site guard, `requireSession` and `requireHousehold` (index.ts registers them after those).
//
//   GET  /api/household                 -> { id, name, role, you, members: [{ email, role, you }],
//                                            invitations: [{ id, email, expiresAt }] }
//   POST /api/household/invite          { email }  any member
//        -> { ok: true } | 400 bad_request | 409 limit
//   POST /api/household/invite/cancel   { id }     any member    -> { ok: true }
//   POST /api/household/member/remove   { email }  owner only
//        -> { ok: true } | 403 forbidden | 403 confirm | 404 not_found | 409 is-owner
//   POST /api/household/rename          { name }   owner only
//        -> { ok: true } | 400 invalid_name | 403 forbidden
//   GET  /api/household/connector-key   any member  -> { exists, createdAt | null, lastUsedAt | null }
//        The CALLER's own Claude connector key only, never its text, never another member's.
//   POST /api/household/connector-key   any member, FRESH session
//        -> { key, replaced, createdAt } (the key text, this once) | 403 confirm | 409 limit
//        Makes a new key and replaces any the caller had; the old one stops working at once. At most
//        MAX_KEYS_PER_DAY a day per member (counted in D1, see claimKeySlot).
//   POST /api/household/connector-key/revoke   any member  -> { ok: true }
//        Deletes the caller's key. Safe whatever the session's age; the same answer with no key.
//
// The household is ALWAYS the caller's own, from their member row (`c.var.household`); nothing here
// reads a household id from the request, in the body, the query or a header.
//
// What a member must not be able to learn or do:
//   - Whether an address already belongs somewhere. `invite` answers `{ ok: true }` with the same
//     status, headers and work whether the address is unknown, a member of this or another household,
//     or already invited; the email decision runs in the background (`waitUntil`) for every
//     invitation, void ones included, so neither the body nor the time says whether one was sent, and
//     the outcome of the email never reaches the client. The `limit` answer is decided by counts
//     that never look at the address (see INVITE_GATE in households.ts).
//   - Anything about another household's invitation: `cancel` answers `{ ok: true }` for an id that
//     is theirs, someone else's, unknown, used or already cancelled.
//   - Reset anyone's sign-in code allowance: only the operator's invite does that (resetCodeAllowance).
// Removing someone, and making a connector key, need a session CREATED within the last 24 hours
// (`createdAt` only, never when it was last used), otherwise `confirm`: the app asks for a fresh code
// and tries once more.
//
// Logging: one line per call, { event, household, outcome, counts }. Never an address or a name. The
// connector-key routes log { event, household, user, outcome } (ids only, never key material).

import type { Context } from "hono";
import { normalizeAddress } from "../shared/household-rules.ts";
import { claimKeySlot, createKey, keyOf, revokeKey } from "./connector-keys.ts";
import { emailInvitation } from "./email/invitation.ts";
import {
  cancelInvite,
  getHousehold,
  inviteAsMember,
  listMembers,
  listPendingInvites,
  removeMember,
  renameHousehold,
} from "./households.ts";
import type { AppEnv } from "./session.ts";
import { readCapped } from "./sync.ts";

/** A request body here holds one short string; nothing near the sync route's cap is needed. */
export const MAX_HOUSEHOLD_BODY_BYTES = 4 * 1024;
/** How recent a session must be to remove someone: measured from when the session was created. */
export const FRESH_SESSION_MS = 24 * 60 * 60 * 1000;

type Json = Record<string, unknown>;
type Body = { ok: true; value: Json } | { ok: false; response: Response };

const log = (
  action: string,
  household: string,
  outcome: string,
  counts: Record<string, number> = {},
) => console.log(JSON.stringify({ event: `household.${action}`, household, outcome, ...counts }));

/** The connector-key routes' log line: ids and an outcome only. */
const keyLog = (c: Context<AppEnv>, action: string, outcome: string) =>
  console.log(
    JSON.stringify({
      event: `connector-key.${action}`,
      household: c.var.household,
      user: c.var.userId,
      outcome,
    }),
  );

/** True when the session was created recently enough for something that needs a fresh sign-in. */
const isFreshSession = (c: Context<AppEnv>): boolean =>
  Date.now() - c.var.sessionCreatedAt <= FRESH_SESSION_MS;

/** What a session that is not fresh gets: the app asks for a code and tries once more. */
const confirmRequired = (c: Context<AppEnv>) => c.json({ error: "confirm" }, 403);

async function readJson(c: Context<AppEnv>): Promise<Body> {
  const body = await readCapped(c.req.raw, MAX_HOUSEHOLD_BODY_BYTES);
  if (body.kind === "too-large") {
    return { ok: false, response: c.json({ error: "too_large" }, 413) };
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    return { ok: true, value: value as Json };
  } catch {
    return { ok: false, response: c.json({ error: "bad_request" }, 400) };
  }
}

const badRequest = (c: Context<AppEnv>) => c.json({ error: "bad_request" }, 400);
const forbidden = (c: Context<AppEnv>) => c.json({ error: "forbidden" }, 403);
/** The caller no longer belongs to the household (removed a moment ago): what an unknown session gets. */
const unauthorized = (c: Context<AppEnv>) => c.json({ error: "unauthorized" }, 401);

/** A string field of a bounded length, or null. */
function text(body: Json, key: string, max: number): string | null {
  const value = body[key];
  return typeof value === "string" && value.length <= max ? value : null;
}

// ---- read ----------------------------------------------------------------------------------------

export async function handleHouseholdRead(c: Context<AppEnv>): Promise<Response> {
  const hid = c.var.household;
  const [household, members, invitations] = await Promise.all([
    getHousehold(c.env.DB, hid),
    listMembers(c.env.DB, hid),
    listPendingInvites(c.env.DB, hid),
  ]);
  if (household === null) {
    log("read", hid, "no-household");
    return c.json({ error: "not_found" }, 404);
  }
  // Owner first, then by address, so the order says nothing about when anyone joined.
  const ordered = [...members].sort(
    (a, b) =>
      Number(b.role === "owner") - Number(a.role === "owner") ||
      (a.email < b.email ? -1 : a.email > b.email ? 1 : 0),
  );
  log("read", hid, "ok", { members: members.length, invitations: invitations.length });
  return c.json({
    id: hid,
    name: household.name,
    role: c.var.role,
    you: c.var.email,
    members: ordered.map((m) => ({ email: m.email, role: m.role, you: m.userId === c.var.userId })),
    invitations: invitations.map((i) => ({ id: i.id, email: i.email, expiresAt: i.expiresAt })),
  });
}

// ---- invite --------------------------------------------------------------------------------------

export async function handleHouseholdInvite(c: Context<AppEnv>): Promise<Response> {
  const hid = c.var.household;
  const body = await readJson(c);
  if (!body.ok) return body.response;
  const address = text(body.value, "email", 254);
  if (address === null) return badRequest(c);

  const result = await inviteAsMember(c.env.DB, hid, address, c.var.userId);
  if (result.outcome === "invalid-address") {
    log("invite", hid, "invalid-address");
    return badRequest(c);
  }
  if (result.outcome === "limit") {
    log("invite", hid, "limit");
    return c.json({ error: "limit" }, 409);
  }
  if (result.outcome !== "invited") {
    // The inviter stopped being a member between the session check and the write.
    log("invite", hid, result.outcome);
    return unauthorized(c);
  }

  // The email decision for EVERY invitation, void ones too (it is a no-op for those), in the
  // background: the answer and its time are the same whatever it decides, and nothing it decides
  // reaches the client. A member-made invitation is not EMAILED when more than 2 member-made rows
  // for the address were made in the last 24 hours (the new one counted): the row is made and the
  // answer is the same. The inviter's address goes in the message. (No resetCodeAllowance here: a
  // member must not be able to reset anyone's sign-in code allowance.)
  const invite = result.serverOnlyEmailToSend;
  const send = emailInvitation(
    c.env,
    hid,
    invite === null
      ? null
      : { ...invite, inviterAddress: invite.inviterAddress ?? normalizeAddress(c.var.email) },
    undefined,
    { db: c.env.DB },
  ).then(
    () => undefined,
    () => undefined,
  );
  try {
    c.executionCtx.waitUntil(send);
  } catch {
    // No execution context (a bare call): the promise still runs and cannot fail.
  }
  log("invite", hid, "invited");
  return c.json({ ok: true });
}

// ---- cancel --------------------------------------------------------------------------------------

export async function handleHouseholdCancel(c: Context<AppEnv>): Promise<Response> {
  const hid = c.var.household;
  const body = await readJson(c);
  if (!body.ok) return body.response;
  const id = text(body.value, "id", 100);
  if (id === null) return badRequest(c);
  // Another household's id, an unknown one and one already used or cancelled all change nothing and
  // all answer the same.
  const cancelled = await cancelInvite(c.env.DB, hid, id, Date.now(), { userId: c.var.userId });
  log("cancel", hid, "ok", { cancelled: cancelled ? 1 : 0 });
  return c.json({ ok: true });
}

// ---- remove (owner) ------------------------------------------------------------------------------

export async function handleHouseholdRemove(c: Context<AppEnv>): Promise<Response> {
  const hid = c.var.household;
  if (c.var.role !== "owner") {
    log("remove", hid, "forbidden");
    return forbidden(c);
  }
  const body = await readJson(c);
  if (!body.ok) return body.response;
  const address = text(body.value, "email", 254);
  if (address === null) return badRequest(c);
  // A session that is not recent removes nobody and learns nothing (this is before any lookup).
  if (!isFreshSession(c)) {
    log("remove", hid, "confirm");
    return confirmRequired(c);
  }
  const wanted = normalizeAddress(address);
  const target = (await listMembers(c.env.DB, hid)).find((m) => m.email === wanted);
  if (target === undefined) {
    log("remove", hid, "not-found");
    return c.json({ error: "not_found" }, 404);
  }
  const result = await removeMember(c.env.DB, hid, target.userId, {
    refuseOwner: true,
    actor: { userId: c.var.userId, ownerOnly: true },
  });
  log("remove", hid, result, { removed: result === "removed" ? 1 : 0 });
  if (result === "removed") return c.json({ ok: true });
  if (result === "is-owner") return c.json({ error: "is-owner" }, 409);
  return c.json({ error: "not_found" }, 404);
}

// ---- rename (owner) ------------------------------------------------------------------------------

export async function handleHouseholdRename(c: Context<AppEnv>): Promise<Response> {
  const hid = c.var.household;
  if (c.var.role !== "owner") {
    log("rename", hid, "forbidden");
    return forbidden(c);
  }
  const body = await readJson(c);
  if (!body.ok) return body.response;
  // The same bound the operator's create uses before the rules module cleans and checks the name.
  const name = text(body.value, "name", 200);
  if (name === null) return c.json({ error: "invalid_name" }, 400);
  const result = await renameHousehold(c.env.DB, hid, name, {
    userId: c.var.userId,
    ownerOnly: true,
  });
  log("rename", hid, result);
  if (result === "invalid-name") return c.json({ error: "invalid_name" }, 400);
  if (result === "not-found") return forbidden(c);
  return c.json({ ok: true });
}

// ---- the caller's own Claude connector key -------------------------------------------------------

/** Whether the caller has a key and its dates. Another member's key, and its existence, are never read. */
export async function handleConnectorKeyRead(c: Context<AppEnv>): Promise<Response> {
  const key = await keyOf(c.env.DB, c.var.userId);
  keyLog(c, "read", key === null ? "none" : "exists");
  return c.json({
    exists: key !== null,
    createdAt: key?.createdAt ?? null,
    lastUsedAt: key?.lastUsedAt ?? null,
  });
}

/** Makes (or replaces) the caller's key and returns its text once. Needs a fresh session. */
export async function handleConnectorKeyCreate(c: Context<AppEnv>): Promise<Response> {
  // Before the limit and before any write: a session that is not recent makes nothing and costs
  // nothing from the day's allowance.
  if (!isFreshSession(c)) {
    keyLog(c, "create", "confirm");
    return confirmRequired(c);
  }
  if (!(await claimKeySlot(c.env.DB, c.var.userId))) {
    keyLog(c, "create", "limit");
    return c.json({ error: "limit" }, 409);
  }
  const made = await createKey(c.env.DB, c.var.userId);
  if (made === null) {
    // The caller stopped being a member between the session check and the write.
    keyLog(c, "create", "not-a-member");
    return unauthorized(c);
  }
  keyLog(c, "create", made.replaced ? "replaced" : "created");
  return c.json({ key: made.key, replaced: made.replaced, createdAt: made.createdAt });
}

/** Deletes the caller's key, from both tables. The safe direction: no fresh session needed. */
export async function handleConnectorKeyRevoke(c: Context<AppEnv>): Promise<Response> {
  const revoked = await revokeKey(c.env.DB, c.var.userId);
  keyLog(c, "revoke", revoked ? "revoked" : "none");
  return c.json({ ok: true });
}
