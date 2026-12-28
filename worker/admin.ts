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
// Routes (all POST, JSON body, read under the sync route's byte cap):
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
//   /api/admin/sessions/end   { email }                -> { ok: true }
//   /api/admin/sign-in-code   { email }                -> { code, expiresInSeconds } | 403 not_listed
//   /api/admin/connector-key/create  { email }         -> { key, email, replaced } | 403 not_listed
//   /api/admin/connector-key/list    {}                -> { keys: [{ email, createdAt, lastUsedAt }] }
//   /api/admin/connector-key/revoke  { email }         -> { revoked }
//
// A call the household object could not complete (a stored row it cannot read) answers 500
// { error: "internal" }; the object logs one line naming the action and the kind of row.
//
// Logging: one line per call, { event: "admin", action } plus numeric counts. Never an address, a
// code, a name, a note, a connector key or the token. The key is returned by create and nowhere else.

import type { Context } from "hono";
import { MAX_REQUEST_BYTES, MIN_ADMIN_TOKEN_LENGTH } from "../shared/limits.ts";
import { isAllowed, normalizeEmail } from "./allowlist.ts";
import { CODE_SECONDS, issueSignInCode } from "./auth.ts";
import { createKey, listKeys, revokeKey } from "./connector-keys.ts";
import { HOUSEHOLD_NAME } from "./household.ts";
import { type CheckCursor, isCheckCursor, isExportCursor } from "./household-admin.ts";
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

const log = (action: string, counts: Record<string, number> = {}) =>
  console.log(JSON.stringify({ event: "admin", action, ...counts }));

const household = (c: Context<AppEnv>) => c.env.HOUSEHOLD.getByName(HOUSEHOLD_NAME);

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

type Handler = (c: Context<AppEnv>, body: Json) => Promise<Response>;

const routes = new Map<string, { action: string; handle: Handler }>();
const route = (path: string, action: string, handle: Handler) =>
  routes.set(`POST ${PREFIX}${path}`, { action, handle });

route("/status", "status", async (c) => {
  const status = await household(c).adminStatus();
  if ("error" in status) return objectFailure(c, status.error);
  return c.json(status);
});

route("/init", "init", async (c) => {
  const result = await household(c).adminInit();
  if (!result.ok) {
    return result.error === "importing" ||
      result.error === "has_data" ||
      result.error === "wipe_incomplete"
      ? c.json({ error: result.error }, 409)
      : objectFailure(c, result.error);
  }
  log("init", { created: result.created ? 1 : 0 });
  return c.json({ state: "ready", created: result.created });
});

route("/import/begin", "import-begin", async (c, body) => {
  if (body.wipe !== undefined && typeof body.wipe !== "boolean") return badRequest(c);
  const wipe = body.wipe === true;
  const result = await household(c).adminImportBegin(wipe);
  if (!result.ok) {
    return result.error === "has_data" || result.error === "wipe_incomplete"
      ? c.json({ error: result.error }, 409)
      : objectFailure(c, result.error);
  }
  log(wipe ? "import-begin-wipe" : "import-begin", { deleted: result.deleted ?? 0 });
  const { ok: _ok, ...answer } = result;
  return c.json(answer);
});

route("/import/batch", "import-batch", async (c, body) => {
  // The object validates the batch (with the clock passed in, as for sync) and applies it.
  const result = await household(c).adminImportBatch(body, Date.now());
  if (!result.ok) {
    if (result.error === "invalid_batch") return badRequest(c);
    if (result.error === "unavailable" || result.error === "internal") {
      return objectFailure(c, result.error);
    }
    return c.json({ error: result.error }, 409);
  }
  const { counts } = result;
  log("import-batch", {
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
  });
  return c.json({ counts });
});

route("/import/finish", "import-finish", async (c) => {
  const result = await household(c).adminImportFinish();
  if (!result.ok) {
    return result.error === "not_importing" || result.error === "wipe_incomplete"
      ? c.json({ error: result.error }, 409)
      : objectFailure(c, result.error);
  }
  log("import-finish");
  return c.json({ epoch: result.epoch });
});

route("/export", "export", async (c, body) => {
  const cursor: unknown = body.cursor === undefined ? { table: "items", after: "" } : body.cursor;
  if (!isExportCursor(cursor)) return badRequest(c);
  const page = await household(c).adminExportPage(cursor);
  if ("error" in page) return objectFailure(c, page.error);
  log("export", { rows: page.rows.length });
  return c.json(page);
});

route("/check", "check", async (c, body) => {
  const cursor: unknown = body.cursor === undefined ? { phase: "items", after: "" } : body.cursor;
  if (!isCheckCursor(cursor)) return badRequest(c);
  const page = await household(c).adminCheckPage(cursor as CheckCursor);
  if ("error" in page) return objectFailure(c, page.error);
  log("check", { checked: page.checked });
  return c.json(page);
});

route("/rekey", "rekey", async (c) => {
  const result = await household(c).adminRekey();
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
  log("rekey", { checked: result.checked, changed: result.changed });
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

route("/sign-in-code", "sign-in-code", async (c, body) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  if (!authConfigured(c.env)) return c.json({ error: "not_configured" }, 503);
  const code = await issueSignInCode(authFor(c), c.env.ALLOWED_EMAILS, email);
  log("sign-in-code");
  if (code === null) return c.json({ error: "not_listed" }, 403);
  return c.json({ code, expiresInSeconds: CODE_SECONDS });
});

route("/connector-key/create", "connector-key-create", async (c, body) => {
  const email = addressOf(body);
  if (email === null) return badRequest(c);
  // The same refusal as sign-in-code: a key is only made for an address that could sign in.
  if (!isAllowed(c.env.ALLOWED_EMAILS, email)) {
    log("connector-key-create", { created: 0 });
    return c.json({ error: "not_listed" }, 403);
  }
  const { key, replaced } = await createKey(c.env.DB, email);
  log("connector-key-create", { created: 1, replaced: replaced ? 1 : 0 });
  return c.json({ key, email, replaced });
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

  const entry = routes.get(`${c.req.method} ${raw}`);
  if (entry === undefined) {
    log("unknown");
    return notFound(c);
  }
  const body = await readJson(c);
  if (!body.ok) return body.response;
  return entry.handle(c, body.value);
}
