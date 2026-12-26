import type { Context, MiddlewareHandler } from "hono";
import { MCP_PATH } from "../shared/connector-key.ts";
import { isAllowed } from "./allowlist.ts";
import { type Auth, createAuth, MIN_SECRET_LENGTH } from "./auth.ts";
import { claimCodeSlot } from "./code-limit.ts";
import { sendSignInCode } from "./email/send.ts";
import type { Env } from "./env.ts";

export type AppEnv = { Bindings: Env; Variables: { email: string } };

const unauthorized = (c: Context<AppEnv>) => c.json({ error: "unauthorized" }, 401);

/** True when the auth secret is present and long enough. There is no fallback value. */
export function authConfigured(env: Env): boolean {
  const secret = env.BETTER_AUTH_SECRET;
  return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH;
}

/**
 * Builds the Better Auth instance for this request. Its base URL and trusted origin are the
 * origin the request arrived on, so the app works on any hostname without configuring one.
 * Cloudflare routes by hostname, so a client cannot choose a hostname that is not ours.
 */
export function authFor(c: Context<AppEnv>): Auth {
  const env = c.env;
  let waitUntil: (p: Promise<unknown>) => void;
  try {
    const ctx = c.executionCtx;
    waitUntil = (p) => ctx.waitUntil(p);
  } catch {
    waitUntil = (p) => void p.catch(() => {});
  }
  return createAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    origin: new URL(c.req.url).origin,
    allowedEmails: env.ALLOWED_EMAILS,
    claimCodeSlot: (email) => claimCodeSlot(env.DB, email),
    deliverCode: async (email, code) => {
      await sendSignInCode(env, email, code);
    },
    waitUntil,
  });
}

/**
 * The path exactly as the client sent it, percent-escapes intact. Hono's own `c.req.path` is
 * decoded (so "/api/%61uth/x" reads as "/api/auth/x"), which would let an escaped spelling pass
 * a check written for the literal one, or dodge a check that should apply. Better Auth and
 * every list in this app see the same literal string: only the exact spelling matches.
 */
export const rawPathname = (url: string): string => new URL(url).pathname;

/** Paths under /api/ that need no session (the connector checks its own key). Anything else under /api/ does. Takes a raw path. */
function isPublic(path: string): boolean {
  return (
    path === "/api/health" ||
    path === "/api/auth" ||
    path.startsWith("/api/auth/") ||
    path === "/api/admin" ||
    path.startsWith("/api/admin/") ||
    path === MCP_PATH
  );
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * Guards every state-changing /api/ request (the sign-in routes included): the Origin must be
 * this app's own and a body must be JSON. A cross-site form or fetch cannot satisfy both. No
 * CORS headers are sent anywhere, so a cross-origin page cannot read responses either.
 * The admin prefix and the connector's path (MCP_PATH) are exempt: they take a bearer token or API
 * key, never a cookie.
 */
export const csrfGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  const path = rawPathname(c.req.url);
  if (
    SAFE_METHODS.has(c.req.method) ||
    path === "/api/admin" ||
    path.startsWith("/api/admin/") ||
    path === MCP_PATH
  ) {
    return next();
  }
  if (c.req.header("origin") !== new URL(c.req.url).origin) {
    return c.json({ error: "bad_origin" }, 403);
  }
  if (c.req.raw.body !== null) {
    const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") return c.json({ error: "bad_content_type" }, 403);
  }
  return next();
};

/** A Set-Cookie value that removes the session cookie. */
async function clearSessionCookie(auth: Auth): Promise<string> {
  const { name, attributes } = (await auth.$context).authCookies.sessionToken;
  const parts = [`${name}=`, "Path=/", "Max-Age=0"];
  if (attributes.httpOnly) parts.push("HttpOnly");
  if (attributes.secure) parts.push("Secure");
  if (typeof attributes.sameSite === "string") parts.push(`SameSite=${attributes.sameSite}`);
  return parts.join("; ");
}

/**
 * Requires a valid session for every /api/ route except health, auth and the reserved admin
 * prefix. The session's email must still be on the allow-list; if it is not, all of the user's
 * session rows are deleted (so re-adding the address later does not revive any) and the request is refused.
 *
 * Better Auth renews a session that is used after the update age and answers with new
 * Set-Cookie headers. They are copied onto our response, otherwise the phone's cookie would
 * keep its old expiry while the database row moved on.
 */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (isPublic(rawPathname(c.req.url))) return next();

  if (!authConfigured(c.env)) return unauthorized(c);
  const auth = authFor(c);
  const result = await auth.api.getSession({ headers: c.req.raw.headers, returnHeaders: true });
  const cookies = result.headers.getSetCookie();
  const session = result.response;

  if (!session) {
    for (const cookie of cookies) c.header("Set-Cookie", cookie, { append: true });
    return unauthorized(c);
  }
  if (!isAllowed(c.env.ALLOWED_EMAILS, session.user.email)) {
    // Every session of this user goes, not just the one presented: a delisted address must not
    // keep a working session on another device.
    await (await auth.$context).internalAdapter.deleteUserSessions(session.user.id);
    c.header("Set-Cookie", await clearSessionCookie(auth), { append: true });
    return unauthorized(c);
  }
  for (const cookie of cookies) c.header("Set-Cookie", cookie, { append: true });
  c.set("email", session.user.email);
  return next();
};
