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
// The six everyday actions (create a household, invite, cancel an invitation, remove a member, end
// sessions, revoke a connector key) live in worker/admin-actions.ts, shared with the admin pages.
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
//   /api/admin/link/create    {}                       -> { ok: true, id, url, expiresAt, maxUses }
//                                                         | 409 no_site_address (APP_URL is not set: a link is never
//                                                         built from the request's host). The url holds the token, is
//                                                         in this answer only and is never logged.
//   /api/admin/links          {}                       -> { ok: true, links: [{ id, createdAt, expiresAt, maxUses,
//                                                         uses, revokedAt, status }] } (newest first; `status` is
//                                                         active, expired, used-up or revoked; never a token)
//   /api/admin/link/revoke    { id }                   -> { ok: true, revoked } (false: it already was)
//                                                         | 400 bad_request | 404 not_found
//   /api/admin/sessions/end   { email }                -> { ok: true }
//   /api/admin/sign-in-code   { email }                -> { code, expiresInSeconds } | 403 not_listed
//                                                         (not permitted by the list, or neither a member
//                                                         nor invited). Only while ADMIN_SIGN_IN_CODES is
//                                                         exactly `on`; otherwise it answers exactly as an
//                                                         unknown admin route does.
//   /api/admin/connector-key/list    {}                -> { keys: [{ email, createdAt, lastUsedAt }] }  (this household's members)
//   /api/admin/connector-key/revoke  { email }         -> { revoked }  (the member of this household with that address)
//
// There is no way for the operator to make a connector key: each member makes their own in Settings
// (see worker/household-routes.ts), so the operator cannot obtain a working key for someone else's
// list. `/connector-key/create` is not a route and answers like any unknown one.
//
// A call the household object could not complete (a stored row it cannot read) answers 500
// { error: "internal" }; the object logs one line naming the action and the kind of row.
//
// Logging: one line per call, { event: "admin", action } plus numeric counts, and `household` (the
// id) on every household-scoped route. Never an address, a code, a name, a note, a connector key or
// the token. The key is returned by create and nowhere else.

import type { Context } from "hono";
import { isHouseholdId } from "../shared/household-rules.ts";
import { MAX_REQUEST_BYTES, MIN_ADMIN_TOKEN_LENGTH } from "../shared/limits.ts";
import {
  type ActionDeps,
  type ActionLog,
  type CreateHouseholdError,
  cancelInviteAction,
  createHouseholdAction,
  createLinkAction,
  endSessionsAction,
  inviteAction,
  listLinksAction,
  MAX_CREATE_ADDRESSES,
  parseAddress,
  removeMemberAction,
  revokeConnectorKeyAction,
  revokeLinkAction,
} from "./admin-actions.ts";
import { listPermits, parseAllowList } from "./allowlist.ts";
import { CODE_SECONDS, issueSignInCode } from "./auth.ts";
import { listHouseholdKeys } from "./connector-keys.ts";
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
  deleteHouseholdRows,
  ensureFirstHousehold,
  listHouseholds,
  listMembers,
  listPendingInvites,
} from "./households.ts";
import { authMembership } from "./membership.ts";
import { type AppEnv, authConfigured, authFor, rawPathname, waitUntilOf } from "./session.ts";
import { readCapped } from "./sync.ts";

/** The most addresses one `household/create` request may name (it lives with the action). */
export { MAX_CREATE_ADDRESSES };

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

/** What the action functions need from this request: the settings, the origin it arrived on, and waitUntil. */
function depsOf(c: Context<AppEnv>): ActionDeps {
  return { env: c.env, origin: new URL(c.req.url).origin, waitUntil: waitUntilOf(c) };
}

/** Emits the one log line an action's result describes, if it describes one. */
function logResult(action: string, result: { log?: ActionLog }): void {
  if (result.log !== undefined) log(action, result.log.counts, result.log.household);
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
  const result = await endSessionsAction(depsOf(c), body.email);
  if (!result.ok) {
    return result.error === "bad_request"
      ? badRequest(c)
      : c.json({ error: "not_configured" }, 503);
  }
  logResult("end-sessions", result);
  return c.json({ ok: true });
});

route(
  "/sign-in-code",
  "sign-in-code",
  async (c, body) => {
    const email = parseAddress(body.email);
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

scoped("/connector-key/list", "connector-key-list", async (c, _body, hid) => {
  const keys = await listHouseholdKeys(c.env.DB, hid);
  log("connector-key-list", { keys: keys.length }, hid);
  return c.json({ keys });
});

scoped("/connector-key/revoke", "connector-key-revoke", async (c, body, hid) => {
  const result = await revokeConnectorKeyAction(depsOf(c), hid, body.email);
  if (!result.ok) return badRequest(c);
  logResult("connector-key-revoke", result);
  return c.json({ revoked: result.revoked });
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
  const result = await inviteAction(depsOf(c), hid, body.email);
  logResult("invite", result);
  if (!result.ok) {
    if (result.error === "bad_request") return badRequest(c);
    return result.error === "no_household"
      ? c.json({ error: "no_household" }, 404)
      : c.json({ error: result.error }, 409);
  }
  // The line is written first; then the failure is let through as it always was (a 500).
  if (result.expiryLookupFailed !== undefined) throw result.expiryLookupFailed.error;
  return c.json({
    usable: result.usable,
    listed: result.listed,
    expiresAt: result.expiresAt,
    ...(result.emailed ? { emailed: true } : { emailed: false, reason: result.reason }),
  });
});

scoped("/invite/cancel", "invite-cancel", async (c, body, hid) => {
  const result = await cancelInviteAction(depsOf(c), hid, body.email);
  if (!result.ok && result.error === "bad_request") return badRequest(c);
  logResult("invite-cancel", result);
  if (!result.ok) return c.json({ error: "not_invited" }, 404);
  return c.json({ cancelled: result.cancelled });
});

scoped("/member/remove", "member-remove", async (c, body, hid) => {
  const result = await removeMemberAction(depsOf(c), hid, body.email);
  if (!result.ok && result.error === "bad_request") return badRequest(c);
  logResult("member-remove", result);
  if (!result.ok) return c.json({ error: "not_a_member" }, 404);
  return c.json({ removed: true });
});

/** The status each create refusal answers with. */
const CREATE_STATUS = {
  invalid_name: 400,
  no_addresses: 400,
  too_many_addresses: 400,
  invalid_address: 400,
  owner_unusable: 409,
  holds_earlier_list: 409,
  rollback_failed: 500,
  internal: 500,
} as const satisfies Record<CreateHouseholdError, 400 | 409 | 500>;

route("/household/create", "household-create", async (c, body) => {
  const result = await createHouseholdAction(depsOf(c), body.name, body.emails);
  logResult("household-create", result);
  if (!result.ok) return c.json({ error: result.error }, CREATE_STATUS[result.error]);
  return c.json({ id: result.id, name: result.name, invitations: result.invitations });
});

route("/link/create", "link-create", async (c) => {
  const result = await createLinkAction(depsOf(c));
  if (!result.ok) return c.json({ error: result.error }, 409);
  // The line holds a count only: the url carries the token.
  logResult("link-create", result);
  return c.json({
    ok: true,
    id: result.id,
    url: result.url,
    expiresAt: result.expiresAt,
    maxUses: result.maxUses,
  });
});

route("/links", "links", async (c) => {
  const result = await listLinksAction(depsOf(c));
  logResult("links", result);
  return c.json({ ok: true, links: result.links });
});

route("/link/revoke", "link-revoke", async (c, body) => {
  const result = await revokeLinkAction(depsOf(c), body.id);
  if (!result.ok && result.error === "bad_request") return badRequest(c);
  logResult("link-revoke", result);
  if (!result.ok) return notFound(c);
  return c.json({ ok: true, revoked: result.revoked });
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
