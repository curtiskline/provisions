// The deployer's admin routes, all under /api/admin/.
//
// This prefix is exempt from the CSRF guard and from the session check on purpose (it takes a bearer
// token, never a cookie), so the token check in `handleAdmin` is the first and ONLY wall. It decides
// by the RAW path, as the other guards do, and RETURNS on every failure: nothing falls through to
// a route. Routes are not registered with Hono's router at all: one handler reads the raw path and
// looks it up in a table here, so an escaped spelling such as /api/%61dmin/... (which Hono would
// otherwise match after decoding) can never reach an admin action.
//
//   ADMIN_TOKEN unset or under 32 characters  every admin path answers 404 { error: "not_found" }
//   no / wrong / wrong-scheme token           401 { error: "unauthorized" }
//   anything else not listed below            404 (including a GET to a listed path)
//
// Routes (all POST, JSON body, read under the sync route's byte cap). Each is household-scoped (it
// acts on one household, named by the query parameter `household`) or deployment-wide (by address, or
// global). The table below says which (its `scope`), and the one handler resolves the household
// BEFORE a household-scoped route runs:
//   household=<id>  malformed 400 bad_request, unknown 404 no_household (D1 is checked before any
//                   object is reached: `getByName` on an unknown name would create an empty object)
//   no parameter    the first-household step runs; then the only household if there is exactly one,
//                   none 404 no_household, several 400 household_required
//
// Household-scoped:
//   /api/admin/status         {}                       -> { state, epoch, sequence, hasData, wiping }
//   /api/admin/init           {}                       -> { state: "ready", created } | 409 importing | 409 has_data
//                                                         | 409 wipe_incomplete
//   /api/admin/import/begin   { wipe?: boolean }       -> { state: "importing", more?, deleted? }
//                                                         | 409 has_data | 409 wipe_incomplete
//   /api/admin/import/batch   ImportBatch              -> { counts } | 409 not_importing | 409 wipe_incomplete
//                                                         | 409 conflict | 400
//   /api/admin/import/finish  {}                       -> { epoch } | 409 not_importing | 409 wipe_incomplete
//   /api/admin/export         { cursor? }              -> { table, rows, next, state, epoch, sequence }
//                                                         (tables in order: items, pointers, adds, purchases, stores)
//   /api/admin/check          { cursor? }              -> { phase, checked, counts, ids, next }
//   /api/admin/rekey          {}                       -> { checked, changed } | 409 not_ready | 409 wipe_incomplete
//                                                         | 409 collision { items } | 409 empty_key { items }
//   /api/admin/members        {}                       -> { members: [{ email, role, joinedAt, listed? }],
//                                                           invitations: [{ email, createdAt, expiresAt, listed? }] }
//                                                         (`listed` only while the allow-list is non-empty)
//   /api/admin/invite         { email }                -> { usable, listed, expiresAt, emailed, reason? } | 400 bad_request
//                                                         | 409 limit | 409 has_members (works only for a household
//                                                         with NO members; its members invite from Settings, and
//                                                         nothing is written or sent). `listed` is false when a
//                                                         non-empty allow-list does not name the address; `emailed` says
//                                                         whether the invitation email went out and, when not,
//                                                         `reason` is void, no-site-address, sending-off, failed
//                                                         or refused-name; the invitation exists either way)
//   /api/admin/invite/cancel  { email }                -> { cancelled } | 404 not_invited
//   /api/admin/member/remove  { email }                -> { removed: true } | 404 not_a_member
//   /api/admin/household/delete { confirm }            -> { deleted: true, members } | 400 household_required
//                                                         | 400 confirm_mismatch | 500 internal
//                                                         (the household parameter is REQUIRED here, and `confirm`
//                                                         must repeat it; the object is emptied first, then the
//                                                         D1 rows go; running it again after a failure is safe)
//   /api/admin/household/restore-to { time | bookmark, confirm }
//                                                       -> { household, target, undo, epoch }
//                                                         | 400 bad_request | target_required | invalid_time
//                                                         | time_in_future | time_too_old | invalid_bookmark
//                                                         | confirm_mismatch (all before the object is reached)
//                                                         | 501 point_in_time_recovery_unavailable
//                                                         | 409 before_history (Cloudflare: the time is before this
//                                                         household's restore history starts; nothing changed)
//                                                         | 409 bookmark_not_valid (Cloudflare refused the bookmark:
//                                                         not this household's; nothing changed)
//                                                         | 500 not_scheduled (the object answered: nothing changed)
//                                                         | 500 schedule_unknown (the call threw: a restore may be waiting)
//                                                         | 500 restore_incomplete { failed, reason?, target, undo }
//   /api/admin/household/new-epoch { confirm }          -> { household, epoch } | 400 confirm_mismatch
//                                                         | 409 not_ready | 409 wipe_incomplete
//                                                         (`confirm` must repeat the resolved household's id; `undo`
//                                                         is a bookmark that restores the state from just before)
//
// Deployment-wide:
//   /api/admin/household/create { name, emails }       -> { id, name, invitations: [{ email, outcome, reason? }] }
//                                                         | 400 invalid_name | invalid_address | no_addresses
//                                                         | too_many_addresses | 500 internal (nothing is left
//                                                         behind and nothing is sent). `outcome` is `void`,
//                                                         `emailed` or `not-emailed` (with `reason` as above).
//   /api/admin/households     {}                       -> { households: [{ id, name, createdAt, memberCount }] }
//   /api/admin/sessions/end   { email }                -> { ok: true }
//   /api/admin/sign-in-code   { email }                -> { code, expiresInSeconds } | 403 not_listed
//                                                         (not permitted by the list, or neither a member
//                                                         nor invited). Only while ADMIN_SIGN_IN_CODES is
//                                                         exactly `on`; otherwise it answers exactly as an
//                                                         unknown admin route does.
//   /api/admin/connector-key/create  { email }         -> { key, email, replaced } | 403 not_listed (not a member)
//   /api/admin/connector-key/list    {}                -> { keys: [{ email, createdAt, lastUsedAt }] }
//   /api/admin/connector-key/revoke  { email }         -> { revoked }
//
// A call the household object could not complete (a stored row it cannot read) answers 500
// { error: "internal" }; the object logs one line naming the action and the kind of row.
//
// Logging: one line per call, { event: "admin", action } plus numeric counts, and `household` (the
// id) on every household-scoped route. Never an address, a code, a name, a note, a connector key or
// the token. The key is returned by create and nowhere else.

import type { Context } from "hono";
import { FIRST_HOUSEHOLD_ID, isHouseholdId, normalizeAddress } from "../shared/household-rules.ts";
import { MAX_REQUEST_BYTES, MIN_ADMIN_TOKEN_LENGTH } from "../shared/limits.ts";
import { listPermits, normalizeEmail, parseAllowList } from "./allowlist.ts";
import { CODE_SECONDS, issueSignInCode } from "./auth.ts";
import { createKey, listKeys, revokeKey } from "./connector-keys.ts";
import { emailInvitation, type InvitationOutcome } from "./email/invitation.ts";
import type { Env } from "./env.ts";
import { type CheckCursor, isCheckCursor, isExportCursor } from "./household-admin.ts";
import { existingHouseholdId, type HouseholdId, householdStub } from "./household-ref.ts";
import {
  parseRestoreRequest,
  type RestoreOutcome,
  type RestoreSteps,
  runRestore,
} from "./household-restore.ts";
import {
  cancelInvite,
  canOwnNewHousehold,
  createHousehold,
  deleteHouseholdRows,
  ensureFirstHousehold,
  getHousehold,
  inviteAsOperator,
  listHouseholds,
  listMembers,
  listPendingInvites,
  removeMember,
  resetCodeAllowance,
  rollBackNewHousehold,
} from "./households.ts";
import { authMembership, membershipOfAddress } from "./membership.ts";
import { type AppEnv, authConfigured, authFor, rawPathname } from "./session.ts";
import { readCapped } from "./sync.ts";

const PREFIX = "/api/admin";

const notFound = (c: Context<AppEnv>) => c.json({ error: "not_found" }, 404);

// ---- the token check ---------------------------------------------------------------------------

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Compares two digests of equal length without stopping at the first difference. */
function equalDigests(a: Uint8Array, b: Uint8Array): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) difference |= (a[i] as number) ^ (b[i] ?? 0);
  return difference === 0;
}

/**
 * Both sides are hashed first, so the comparison always sees two 32-byte values whatever was
 * presented (a length difference leaks nothing), then compared with a loop that always runs to the
 * end. (crypto.subtle.timingSafeEqual would do the same job but is a workerd extension.)
 */
export async function tokenMatches(presented: string, secret: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(presented), sha256(secret)]);
  return equalDigests(a, b);
}

/** The token from `Authorization: Bearer <token>`, or "" when the header is absent or another scheme. */
function bearer(c: Context<AppEnv>): string {
  const match = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "");
  return match?.[1] ?? "";
}

// ---- helpers -----------------------------------------------------------------------------------

type Json = Record<string, unknown>;

const log = (action: string, counts: Record<string, number> = {}, household?: HouseholdId) =>
  console.log(
    JSON.stringify({
      event: "admin",
      action,
      ...(household === undefined ? {} : { household }),
      ...counts,
    }),
  );

type Body = { ok: true; value: Json } | { ok: false; response: Response };

async function readJson(c: Context<AppEnv>): Promise<Body> {
  const body = await readCapped(c.req.raw, MAX_REQUEST_BYTES);
  if (body.kind === "too-large")
    return { ok: false, response: c.json({ error: "too_large" }, 413) };
  if (body.bytes.byteLength === 0) return { ok: true, value: {} };
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    return { ok: true, value: value as Json };
  } catch {
    return { ok: false, response: c.json({ error: "bad_request" }, 400) };
  }
}

const badRequest = (c: Context<AppEnv>) => c.json({ error: "bad_request" }, 400);
const unavailable = (c: Context<AppEnv>) => c.json({ error: "unavailable" }, 503);
const internal = (c: Context<AppEnv>) => c.json({ error: "internal" }, 500);

/** The answer for an object error code that no route handles itself. */
const objectFailure = (c: Context<AppEnv>, error: string) =>
  error === "internal" ? internal(c) : unavailable(c);

function addressOf(body: Json): string | null {
  const email = body.email;
  if (typeof email !== "string") return null;
  const normalized = normalizeEmail(email);
  return normalized.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
    ? normalized
    : null;
}

// ---- routes ------------------------------------------------------------------------------------

export type AdminScope = "household" | "deployment";

/** `household` is the resolved household for a household-scoped route and null for a deployment-wide one. */
type Run = (c: Context<AppEnv>, body: Json, household: HouseholdId | null) => Promise<Response>;

/**
 * Every admin route and how far it reaches. Exported so a test can enumerate it: a route added here
 * without an entry in test/worker/isolation.test.ts fails that test.
 */
export const ADMIN_ROUTES = new Map<
  string,
  { action: string; scope: AdminScope; run: Run; enabled?: (env: Env) => boolean }
>();

/** A deployment-wide route: by address, or global. It never receives a household. */
const route = (
  path: string,
  action: string,
  handle: (c: Context<AppEnv>, body: Json) => Promise<Response>,
  enabled?: (env: Env) => boolean,
) =>
  ADMIN_ROUTES.set(`POST ${PREFIX}${path}`, {
    action,
    scope: "deployment",
    run: (c, body) => handle(c, body),
    ...(enabled === undefined ? {} : { enabled }),
  });

/** A household-scoped route: `handleAdmin` resolves and checks the household before it runs. */
const scoped = (
  path: string,
  action: string,
  handle: (c: Context<AppEnv>, body: Json, household: HouseholdId) => Promise<Response>,
) =>
  ADMIN_ROUTES.set(`POST ${PREFIX}${path}`, {
    action,
    scope: "household",
    run: (c, body, household) =>
      household === null ? Promise.resolve(notFound(c)) : handle(c, body, household),
  });

scoped("/status", "status", async (c, _body, hid) => {
  const status = await householdStub(c.env, hid).adminStatus();
  if ("error" in status) return objectFailure(c, status.error);
  return c.json(status);
});

scoped("/init", "init", async (c, _body, hid) => {
  const result = await householdStub(c.env, hid).adminInit();
  if (!result.ok) {
    return result.error === "importing" ||
      result.error === "has_data" ||
      result.error === "wipe_incomplete"
      ? c.json({ error: result.error }, 409)
      : objectFailure(c, result.error);
  }
  log("init", { created: result.created ? 1 : 0 }, hid);
  return c.json({ state: "ready", created: result.created });
});

scoped("/import/begin", "import-begin", async (c, body, hid) => {
  if (body.wipe !== undefined && typeof body.wipe !== "boolean") return badRequest(c);
  const wipe = body.wipe === true;
  const result = await householdStub(c.env, hid).adminImportBegin(wipe);
  if (!result.ok) {
    return result.error === "has_data" || result.error === "wipe_incomplete"
      ? c.json({ error: result.error }, 409)
      : objectFailure(c, result.error);
  }
  log(wipe ? "import-begin-wipe" : "import-begin", { deleted: result.deleted ?? 0 }, hid);
  const { ok: _ok, ...answer } = result;
  return c.json(answer);
});

scoped("/import/batch", "import-batch", async (c, body, hid) => {
  // The object validates the batch (with the clock passed in, as for sync) and applies it.
  const result = await householdStub(c.env, hid).adminImportBatch(body, Date.now());
  if (!result.ok) {
    if (result.error === "invalid_batch") return badRequest(c);
    if (result.error === "unavailable" || result.error === "internal") {
      return objectFailure(c, result.error);
    }
    return c.json({ error: result.error }, 409);
  }
  const { counts } = result;
  log(
    "import-batch",
    {
      rows:
        counts.items +
        counts.pointers +
        counts.purchases +
        counts.adds +
        counts.stores +
        counts.ops +
        counts.unchanged +
        counts.repaired,
      ...counts,
    },
    hid,
  );
  return c.json({ counts });
});

scoped("/import/finish", "import-finish", async (c, _body, hid) => {
  const result = await householdStub(c.env, hid).adminImportFinish();
  if (!result.ok) {
    return result.error === "not_importing" || result.error === "wipe_incomplete"
      ? c.json({ error: result.error }, 409)
      : objectFailure(c, result.error);
  }
  log("import-finish", {}, hid);
  return c.json({ epoch: result.epoch });
});

scoped("/export", "export", async (c, body, hid) => {
  const cursor: unknown = body.cursor === undefined ? { table: "items", after: "" } : body.cursor;
  if (!isExportCursor(cursor)) return badRequest(c);
  const page = await householdStub(c.env, hid).adminExportPage(cursor);
  if ("error" in page) return objectFailure(c, page.error);
  log("export", { rows: page.rows.length }, hid);
  return c.json(page);
});

scoped("/check", "check", async (c, body, hid) => {
  const cursor: unknown = body.cursor === undefined ? { phase: "items", after: "" } : body.cursor;
  if (!isCheckCursor(cursor)) return badRequest(c);
  const page = await householdStub(c.env, hid).adminCheckPage(cursor as CheckCursor);
  if ("error" in page) return objectFailure(c, page.error);
  log("check", { checked: page.checked }, hid);
  return c.json(page);
});

scoped("/rekey", "rekey", async (c, _body, hid) => {
  const result = await householdStub(c.env, hid).adminRekey();
  if (!result.ok) {
    if (result.error === "unavailable" || result.error === "internal") {
      return objectFailure(c, result.error);
    }
    // A refusal that names item IDs (never names or keys) says which items to look at.
    return c.json(
      result.items === undefined
        ? { error: result.error }
        : { error: result.error, items: result.items },
      409,
    );
  }
  log("rekey", { checked: result.checked, changed: result.changed }, hid);
  return c.json({ checked: result.checked, changed: result.changed });
});

route("/sessions/end", "end-sessions", async (c, body) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  if (!authConfigured(c.env)) return c.json({ error: "not_configured" }, 503);
  const context = await authFor(c).$context;
  // An address with no user gets the same answer as one that had sessions.
  const found = await context.internalAdapter.findUserByEmail(email);
  if (found?.user) await context.internalAdapter.deleteUserSessions(found.user.id);
  log("end-sessions");
  return c.json({ ok: true });
});

route(
  "/sign-in-code",
  "sign-in-code",
  async (c, body) => {
    const email = addressOf(body);
    if (email === null) return badRequest(c);
    if (!authConfigured(c.env)) return c.json({ error: "not_configured" }, 503);
    // The list must permit the address AND it must be a member or invited (the first-household step
    // runs if nobody is found).
    const code = await issueSignInCode(
      authFor(c),
      c.env.ALLOWED_EMAILS,
      email,
      authMembership(c.env.DB, c.env.ALLOWED_EMAILS),
    );
    log("sign-in-code");
    if (code === null) return c.json({ error: "not_listed" }, 403);
    return c.json({ code, expiresInSeconds: CODE_SECONDS });
  },
  (env) => env.ADMIN_SIGN_IN_CODES === "on",
);

route("/connector-key/create", "connector-key-create", async (c, body) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  // A key is only made for an address that could use it: permitted by the list and the address of a
  // member (after the first-household step), not merely listed.
  if (
    !listPermits(c.env.ALLOWED_EMAILS, email) ||
    (await membershipOfAddress(c.env.DB, c.env.ALLOWED_EMAILS, email)) === null
  ) {
    log("connector-key-create", { created: 0 });
    return c.json({ error: "not_listed" }, 403);
  }
  const made = await createKey(c.env.DB, email);
  if (made === null) {
    // The member was removed between the check above and the write.
    log("connector-key-create", { created: 0 });
    return c.json({ error: "not_listed" }, 403);
  }
  log("connector-key-create", { created: 1, replaced: made.replaced ? 1 : 0 });
  return c.json({ key: made.key, email, replaced: made.replaced });
});

route("/connector-key/list", "connector-key-list", async (c) => {
  const keys = await listKeys(c.env.DB);
  log("connector-key-list", { keys: keys.length });
  return c.json({ keys });
});

route("/connector-key/revoke", "connector-key-revoke", async (c, body) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  const revoked = await revokeKey(c.env.DB, email);
  log("connector-key-revoke", { revoked: revoked ? 1 : 0 });
  return c.json({ revoked });
});

route("/households", "households", async (c) => {
  // The first-household step runs first, so a deployment just upgraded from one household lists it
  // before anyone has made a request.
  await ensureFirstHousehold(c.env.DB, c.env.ALLOWED_EMAILS);
  const households = await listHouseholds(c.env.DB);
  log("households", { households: households.length });
  return c.json({
    households: households.map((h) => ({
      id: h.id,
      name: h.name,
      createdAt: h.createdAt,
      memberCount: h.memberCount,
    })),
  });
});

/** For each address, whether the allow-list permits it; with an empty list (it gates nobody) the field is omitted. */
function listedFlag(c: Context<AppEnv>): (email: string) => { listed: boolean } | object {
  if (parseAllowList(c.env.ALLOWED_EMAILS).size === 0) return () => ({});
  return (email) => ({ listed: listPermits(c.env.ALLOWED_EMAILS, email) });
}

scoped("/members", "members", async (c, _body, hid) => {
  const [members, invitations] = await Promise.all([
    listMembers(c.env.DB, hid),
    listPendingInvites(c.env.DB, hid),
  ]);
  const listed = listedFlag(c);
  log("members", { members: members.length, invitations: invitations.length }, hid);
  return c.json({
    members: members.map((m) => ({
      email: m.email,
      role: m.role,
      joinedAt: m.joinedAt,
      ...listed(m.email),
    })),
    invitations: invitations.map((i) => ({
      email: i.email,
      createdAt: i.createdAt,
      expiresAt: i.expiresAt,
      ...listed(i.email),
    })),
  });
});

scoped("/invite", "invite", async (c, body, hid) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  // The operator's invitation is for getting the FIRST person into a household (for example after
  // the owner's invitation expired). A household with members invites its own people from Settings.
  if ((await listMembers(c.env.DB, hid)).length > 0) {
    log("invite", { invited: 0, hasMembers: 1 }, hid);
    return c.json({ error: "has_members" }, 409);
  }
  const result = await inviteAsOperator(c.env.DB, hid, email);
  if (result.outcome !== "invited") {
    log("invite", { invited: 0 }, hid);
    if (result.outcome === "invalid-address") return badRequest(c);
    if (result.outcome === "limit") return c.json({ error: "limit" }, 409);
    return c.json({ error: "no_household" }, 404);
  }
  // The operator may be told: usable (a person can sign in with it) or void (the address is a member
  // of, or invited to, ANOTHER household, or already holds the operator's invitation), whether the allow-list would
  // stop them (a non-empty list that does not name the address), and whether the email went out.
  const usable = result.serverOnlyEmailToSend !== null;
  const listed = listPermits(c.env.ALLOWED_EMAILS, email);
  // A usable invitation means the address is not a member: give it a fresh code allowance (the
  // operator's remedy for an invited person locked out for the day). Never for a void invitation.
  if (usable) await resetCodeAllowance(c.env.DB, [email]);
  const outcome = await emailInvitation(c.env, hid, result.serverOnlyEmailToSend);
  log(
    "invite",
    {
      invited: 1,
      usable: usable ? 1 : 0,
      listed: listed ? 1 : 0,
      emailed: outcome === "sent" ? 1 : 0,
    },
    hid,
  );
  const pending = (await listPendingInvites(c.env.DB, hid)).find((i) => i.email === email);
  return c.json({
    usable,
    listed,
    expiresAt: pending?.expiresAt ?? null,
    ...emailAnswer(outcome),
  });
});

scoped("/invite/cancel", "invite-cancel", async (c, body, hid) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  // Every pending invitation of that address in THIS household (first-household ones, which never
  // expire, included), looked up from the household's own pending list.
  const pending = (await listPendingInvites(c.env.DB, hid)).filter((i) => i.email === email);
  let cancelled = 0;
  for (const invite of pending) {
    if (await cancelInvite(c.env.DB, hid, invite.id)) cancelled += 1;
  }
  log("invite-cancel", { cancelled }, hid);
  if (cancelled === 0) return c.json({ error: "not_invited" }, 404);
  return c.json({ cancelled });
});

scoped("/member/remove", "member-remove", async (c, body, hid) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  // The address must belong to a member of THIS household, whatever other households hold.
  const member = (await listMembers(c.env.DB, hid)).find((m) => m.email === email);
  if (member === undefined) {
    log("member-remove", { removed: 0 }, hid);
    return c.json({ error: "not_a_member" }, 404);
  }
  // The operator may remove an owner (no refuseOwner); another owner is promoted if needed.
  const result = await removeMember(c.env.DB, hid, member.userId);
  log("member-remove", { removed: result === "removed" ? 1 : 0 }, hid);
  if (result !== "removed") return c.json({ error: "not_a_member" }, 404);
  return c.json({ removed: true });
});

/** What the operator is told about one invitation's email. Operator routes only: a member-facing route must not show this. */
const emailAnswer = (
  outcome: InvitationOutcome,
): { emailed: boolean; reason?: InvitationOutcome } =>
  outcome === "sent" ? { emailed: true } : { emailed: false, reason: outcome };

/** The most addresses one `household/create` request may name. */
export const MAX_CREATE_ADDRESSES = 10;

route("/household/create", "household-create", async (c, body) => {
  const { name, emails } = body;
  if (typeof name !== "string" || name.length > 200) return c.json({ error: "invalid_name" }, 400);
  if (!Array.isArray(emails) || emails.length === 0) return c.json({ error: "no_addresses" }, 400);
  if (emails.length > MAX_CREATE_ADDRESSES) return c.json({ error: "too_many_addresses" }, 400);
  if (!emails.every((e) => typeof e === "string" && e.length <= 254)) {
    return c.json({ error: "invalid_address" }, 400);
  }
  // Decided before anything is written: createHousehold cancels member-made invitations for every
  // address in the batch, and a rollback cannot put them back. (The check after it stays as a
  // backstop for a race.)
  if (!(await canOwnNewHousehold(c.env.DB, emails[0] as string))) {
    log("household-create", { created: 0, ownerVoid: 1 });
    return c.json({ error: "owner_unusable" }, 409);
  }
  const created = await createHousehold(c.env.DB, name, emails as string[], c.env.ALLOWED_EMAILS);
  if (created.outcome !== "created") {
    log("household-create", { created: 0 });
    return c.json({ error: created.outcome.replace("-", "_") }, 400);
  }
  const voided = new Set(created.voided);
  // The ordered, normalised, de-duplicated addresses (the input order, as createHousehold used).
  const ordered = [...new Set((emails as string[]).map(normalizeAddress))];
  // The first address becomes the owner. If its invitation is void (already a member, or already
  // invited by the operator) nobody could own the household: take it all back.
  // The rollback can itself fail: say so truthfully, never that it was done when it was not.
  const tryRollBack = async (): Promise<boolean> => {
    try {
      await rollBackNewHousehold(c.env.DB, created.id);
      return true;
    } catch {
      return false;
    }
  };
  if (voided.has(ordered[0] as string)) {
    const rolledBack = await tryRollBack();
    log("household-create", { created: 0, rolledBack: rolledBack ? 1 : 0, ownerVoid: 1 });
    return rolledBack
      ? c.json({ error: "owner_unusable" }, 409)
      : c.json({ error: "rollback_failed" }, 500);
  }
  // Make the new household's object ready, as `init` does. If it cannot be (or the call throws),
  // take the rows back: a household whose object is unusable would be listed and could take people in.
  let hid: HouseholdId | null = null;
  let stored: Awaited<ReturnType<typeof getHousehold>> = null;
  let failure: "internal" | "holds_earlier_list" | null = "internal";
  try {
    hid = await existingHouseholdId(c.env.DB, created.id);
    const ready = hid === null ? null : await householdStub(c.env, hid).adminInit();
    if (hid !== null && ready !== null) {
      if (ready.ok && ready.created) failure = null;
      // The id `household` is the one a deployment upgraded from a single household uses for its
      // old list. If that object is ready but was not made just now, this household would open
      // it, unless it verifiably holds nothing at all (an earlier failed attempt of this very
      // command leaves exactly that behind). `hasData` covers every table: items, item keys,
      // lines (pointers), purchases and adds (history), stores, applied changes (op_log) and the
      // change index. When the status cannot be read, refuse.
      else if (hid === FIRST_HOUSEHOLD_ID && ready.ok && !ready.created) {
        const status = await householdStub(c.env, hid).adminStatus();
        const pristine =
          !("error" in status) && status.state === "ready" && !status.hasData && !status.wiping;
        failure = pristine ? null : "holds_earlier_list";
      } else if (
        hid === FIRST_HOUSEHOLD_ID &&
        !ready.ok &&
        (ready.error === "has_data" || ready.error === "importing")
      ) {
        failure = "holds_earlier_list";
      } else if (ready.ok) failure = null;
    }
    if (failure === null && hid !== null) stored = await getHousehold(c.env.DB, hid);
  } catch {
    failure = "internal";
  }
  if (failure !== null || hid === null) {
    const rolledBack = await tryRollBack();
    log("household-create", { created: 0, rolledBack: rolledBack ? 1 : 0 });
    if (!rolledBack) return c.json({ error: "rollback_failed" }, 500);
    return failure === "holds_earlier_list"
      ? c.json({ error: "holds_earlier_list" }, 409)
      : c.json({ error: "internal" }, 500);
  }
  const householdName = stored?.name ?? "";
  // The operator gave these addresses a usable invitation: each starts a fresh code allowance.
  await resetCodeAllowance(c.env.DB, created.toEmail);
  const outcomes = new Map<string, InvitationOutcome>();
  await Promise.all(
    created.toEmail.map(async (address) => {
      let outcome: InvitationOutcome;
      try {
        outcome = await emailInvitation(c.env, hid, {
          address,
          householdName,
          inviterAddress: null,
        });
      } catch {
        outcome = "failed";
      }
      outcomes.set(address, outcome);
    }),
  );
  const invitations = ordered.map((address) => {
    const outcome: InvitationOutcome = voided.has(address)
      ? "void"
      : (outcomes.get(address) ?? "failed");
    if (outcome === "void") return { email: address, outcome: "void" };
    return outcome === "sent"
      ? { email: address, outcome: "emailed" }
      : { email: address, outcome: "not-emailed", reason: outcome };
  });
  log(
    "household-create",
    {
      created: 1,
      addresses: ordered.length,
      emailed: [...outcomes.values()].filter((o) => o === "sent").length,
    },
    hid,
  );
  return c.json({ id: hid, name: householdName, invitations });
});

scoped("/household/delete", "household-delete", async (c, body, hid) => {
  // Deleting is never aimed at "the only household": the id must be in the query AND repeated in
  // the body, and the server compares both with the household it resolved.
  const given = new URL(c.req.url).searchParams.getAll("household");
  if (given.length !== 1) return c.json({ error: "household_required" }, 400);
  if (body.confirm !== hid) return c.json({ error: "confirm_mismatch" }, 400);
  // The object first: if this fails nothing else is touched. If the D1 step fails after it, the
  // household still exists (now empty) and the same command can be run again.
  const emptied = await householdStub(c.env, hid).destroy();
  if (!emptied.ok) {
    log("household-delete", { deleted: 0 }, hid);
    return internal(c);
  }
  const { householdDeleted, membersRemoved } = await deleteHouseholdRows(c.env.DB, hid);
  log("household-delete", { deleted: householdDeleted ? 1 : 0, members: membersRemoved }, hid);
  return c.json({ deleted: true, members: membersRemoved });
});

// ---- restore one household to an earlier moment -----------------------------------------------

/** The one log line of a restore: the household, how it went, the two bookmarks, and the platform's message for a failed call. Nothing else. */
const logRestore = (
  household: HouseholdId,
  outcome: string,
  target?: string,
  undo?: string,
  message?: string,
) =>
  console.log(
    JSON.stringify({
      event: "admin",
      action: "household-restore-to",
      household,
      outcome,
      ...(target === undefined ? {} : { target }),
      ...(undo === undefined ? {} : { undo }),
      // The platform's own words about a failed call to the object (an RPC or storage error), never household content.
      ...(message === undefined ? {} : { message }),
    }),
  );

/** The steps of a restore, each one call on this household's object (and no other). */
function restoreSteps(c: Context<AppEnv>, hid: HouseholdId): RestoreSteps {
  // A fresh stub for every call: one wake straight after the abort may land on the old instance.
  const stub = () => householdStub(c.env, hid);
  return {
    schedule: (target) => stub().adminScheduleRestore(target),
    scheduled: (target, undo) => logRestore(hid, "scheduled", target, undo),
    restart: () => stub().adminRestart(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    wake: async () => {
      const woke = await stub().adminWake();
      return woke.ok ? woke : { ok: false, error: woke.error };
    },
    newEpoch: () => stub().adminNewEpoch(),
  };
}

function restoreAnswer(c: Context<AppEnv>, hid: HouseholdId, outcome: RestoreOutcome): Response {
  switch (outcome.kind) {
    case "unavailable":
      logRestore(hid, "unavailable");
      return c.json({ error: "point_in_time_recovery_unavailable" }, 501);
    case "not-scheduled":
      logRestore(hid, "not-scheduled");
      return c.json({ error: "not_scheduled" }, 500);
    case "before-history":
      logRestore(hid, "before-history");
      return c.json({ error: "before_history" }, 409);
    case "bookmark-refused":
      logRestore(hid, "bookmark-refused");
      return c.json({ error: "bookmark_not_valid" }, 409);
    case "schedule-unknown":
      logRestore(hid, "schedule-unknown");
      return c.json({ error: "schedule_unknown" }, 500);
    case "partial":
      logRestore(hid, `failed-${outcome.failed}`, outcome.target, outcome.undo, outcome.message);
      return c.json(
        {
          error: "restore_incomplete",
          failed: outcome.failed,
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
          household: hid,
          target: outcome.target,
          undo: outcome.undo,
        },
        500,
      );
    case "done":
      logRestore(hid, "done", outcome.target, outcome.undo);
      return c.json({
        household: hid,
        target: outcome.target,
        undo: outcome.undo,
        epoch: outcome.epoch,
      });
  }
}

scoped("/household/restore-to", "household-restore-to", async (c, body, hid) => {
  // Everything that can be refused is refused BEFORE the object is reached.
  if (body.confirm !== hid) return c.json({ error: "confirm_mismatch" }, 400);
  const request = parseRestoreRequest(body, Date.now());
  if (!request.ok) return c.json({ error: request.error }, 400);
  return restoreAnswer(c, hid, await runRestore(restoreSteps(c, hid), request.target));
});

// The epoch step of a restore on its own, for when the restore went through and the epoch did not.
scoped("/household/new-epoch", "household-new-epoch", async (c, body, hid) => {
  if (body.confirm !== hid) return c.json({ error: "confirm_mismatch" }, 400);
  const result = await householdStub(c.env, hid).adminNewEpoch();
  if (!result.ok) {
    return result.error === "not_ready" || result.error === "wipe_incomplete"
      ? c.json({ error: result.error }, 409)
      : objectFailure(c, result.error);
  }
  log("household-new-epoch", {}, hid);
  return c.json({ household: hid, epoch: result.epoch });
});

// ---- the household parameter -------------------------------------------------------------------

type Resolved = { ok: true; household: HouseholdId } | { ok: false; response: Response };

/**
 * The household a household-scoped route acts on. A given id must be well formed and exist in D1
 * (this is the only place an admin id becomes a HouseholdId, and it happens BEFORE any object is
 * reached). Without one, the first-household step runs and the only household is used.
 */
async function resolveHousehold(c: Context<AppEnv>): Promise<Resolved> {
  const given = new URL(c.req.url).searchParams.getAll("household");
  if (given.length > 1) return { ok: false, response: badRequest(c) };
  const [raw] = given;
  if (raw !== undefined) {
    if (!isHouseholdId(raw)) return { ok: false, response: badRequest(c) };
    const id = await existingHouseholdId(c.env.DB, raw);
    return id === null
      ? { ok: false, response: c.json({ error: "no_household" }, 404) }
      : { ok: true, household: id };
  }
  await ensureFirstHousehold(c.env.DB, c.env.ALLOWED_EMAILS);
  const all = await listHouseholds(c.env.DB);
  if (all.length === 0) return { ok: false, response: c.json({ error: "no_household" }, 404) };
  const only = all.length === 1 ? await existingHouseholdId(c.env.DB, all[0]?.id) : null;
  if (all.length > 1) return { ok: false, response: c.json({ error: "household_required" }, 400) };
  return only === null
    ? { ok: false, response: c.json({ error: "no_household" }, 404) }
    : { ok: true, household: only };
}

// ---- the one handler ---------------------------------------------------------------------------

export async function handleAdmin(c: Context<AppEnv>): Promise<Response> {
  const raw = rawPathname(c.req.url);
  // Only the literal prefix is admin. An escaped spelling is just an unknown path.
  if (raw !== PREFIX && !raw.startsWith(`${PREFIX}/`)) return notFound(c);

  const secret = c.env.ADMIN_TOKEN;
  if (typeof secret !== "string" || secret.length < MIN_ADMIN_TOKEN_LENGTH) return notFound(c);

  // The comparison always runs, so a missing token takes as long as a wrong one.
  if (!(await tokenMatches(bearer(c), secret)) || bearer(c) === "") {
    log("unauthorized");
    return c.json({ error: "unauthorized" }, 401);
  }

  const entry = ADMIN_ROUTES.get(`${c.req.method} ${raw}`);
  // A route that is switched off answers exactly as a route that does not exist.
  if (entry === undefined || (entry.enabled !== undefined && !entry.enabled(c.env))) {
    log("unknown");
    return notFound(c);
  }
  const body = await readJson(c);
  if (!body.ok) return body.response;
  if (entry.scope === "deployment") return entry.run(c, body.value, null);
  const resolved = await resolveHousehold(c);
  if (!resolved.ok) return resolved.response;
  return entry.run(c, body.value, resolved.household);
}
