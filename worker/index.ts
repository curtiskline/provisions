import { type Handler, Hono } from "hono";
import { MCP_PATH } from "../shared/connector-key.ts";
import { handleAdmin } from "./admin.ts";
import { adminGate } from "./admin-pages.ts";
import { handleConnector } from "./connector.ts";
import {
  handleConnectorKeyCreate,
  handleConnectorKeyRead,
  handleConnectorKeyRevoke,
  handleHouseholdCancel,
  handleHouseholdInvite,
  handleHouseholdRead,
  handleHouseholdRemove,
  handleHouseholdRename,
} from "./household-routes.ts";
import { getHousehold } from "./households.ts";
import { handleJoin, handleJoinCheck } from "./join-routes.ts";
import { PRIVACY_HEADERS, renderPrivacyPage } from "./privacy.ts";
import {
  type AppEnv,
  authConfigured,
  authFor,
  csrfGuard,
  rawPathname,
  requireHousehold,
} from "./session.ts";
import { handleSync } from "./sync.ts";

export { Household } from "./household.ts";

const app = new Hono<AppEnv>();

// The admin web pages' gate comes first, for every path: on the admin host only /admin/ exists, and
// everywhere else /admin is 404 (see worker/admin-pages.ts). It touches nothing else.
app.use("*", adminGate());

// The privacy page: written here (not part of the app) so it opens as a plain link with no session and
// shows this deployment's own name and contact address. Not under /api/, so none of the session
// middleware below touches it. wrangler.base.jsonc sends the path to the Worker first and the service
// worker is told to leave it alone (shared/worker-pages.ts lists both).
const privacyPage: Handler<AppEnv> = (c) =>
  new Response(renderPrivacyPage(c.env), { headers: PRIVACY_HEADERS });
app.get("/privacy", privacyPage);
app.get("/privacy/", privacyPage);

// Plain HTTP is refused before anything else looks at the request (cookies are Secure, and a
// code or session must never cross the wire in clear). Local dev and the Playwright preview
// server run over http on localhost.
app.use("/api/*", async (c, next) => {
  const url = new URL(c.req.url);
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    const res = c.json({ error: "https_required" }, 400);
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  return next();
});

// Every Worker response carries nosniff; static assets get theirs from public/_headers.
app.use("/api/*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "no-store");
});

// State-changing requests need this app's own Origin and a JSON body (not for /api/admin/ or /api/mcp).
app.use("/api/*", csrfGuard);

// The only Better Auth routes this app exposes. The key is built from the RAW path, so only the
// exact literal spellings match: an escaped variant such as /api/auth/sign%2Din/email-otp is
// answered 404 here and never reaches Better Auth. Everything not listed answers 404 from this
// handler, before Better Auth sees the request (its own disabledPaths list is a second wall).
const AUTH_PREFIX = "/api/auth";
export const AUTH_ROUTES = new Set([
  "POST /email-otp/send-verification-otp",
  "POST /sign-in/email-otp",
  "POST /sign-out",
]);
const SIGN_IN_ROUTE = "POST /sign-in/email-otp";

app.all("/api/auth/*", async (c) => {
  const raw = rawPathname(c.req.url);
  const route = raw.startsWith(`${AUTH_PREFIX}/`)
    ? `${c.req.method} ${raw.slice(AUTH_PREFIX.length)}`
    : "";
  if (!AUTH_ROUTES.has(route)) return c.json({ error: "not_found" }, 404);
  if (!authConfigured(c.env)) return c.json({ error: "not_configured" }, 503);
  const res = await authFor(c).handler(c.req.raw);
  if (route !== SIGN_IN_ROUTE) return res;
  if (res.ok) {
    // Better Auth's success body repeats the session token. The cookie is HttpOnly so that page
    // script can never read it; answer with the cookies only.
    await res.body?.cancel();
    for (const cookie of res.headers.getSetCookie()) {
      c.header("Set-Cookie", cookie, { append: true });
    }
    return c.json({ ok: true });
  }

  // Sign-in failures must not tell a listed address from an unlisted one (Better Auth answers
  // 403 TOO_MANY_ATTEMPTS or OTP_EXPIRED only where a code exists). Every failure becomes one
  // fixed response with none of Better Auth's headers; only rate limiting keeps its own status.
  if (res.status === 429) {
    const retryAfter = res.headers.get("x-retry-after");
    return c.json(
      { error: "rate_limited" },
      429,
      retryAfter && /^\d+$/.test(retryAfter) ? { "Retry-After": retryAfter } : undefined,
    );
  }
  return c.json({ error: "invalid_code" }, 400);
});

app.get("/api/health", (c) => c.json({ ok: true }));

// Invite links, for a person who opened one and has no session yet: after the CSRF guard (Origin and
// JSON body checked), before requireHousehold. See worker/join-routes.ts.
app.post("/api/join/check", handleJoinCheck);
app.post("/api/join", handleJoin);

// The deployer's admin routes. Exempt from csrfGuard and requireHousehold by design: the token check
// inside handleAdmin is the only wall, and it decides by the raw path.
app.all("/api/admin", handleAdmin);
app.all("/api/admin/*", handleAdmin);

// The Claude connector. Exempt from csrfGuard and requireHousehold like the admin routes: it takes an
// API key in the Authorization header, never a cookie, and handleConnector checks it first.
app.all(MCP_PATH, handleConnector);

// Everything below needs a session and a household.
app.use("/api/*", requireHousehold);

// The extra household read (one) happens on this route only.
app.get("/api/session", async (c) => {
  const household = await getHousehold(c.env.DB, c.var.household);
  return c.json({
    email: c.var.email,
    householdId: c.var.household,
    householdName: household?.name ?? "",
    role: c.var.role,
  });
});

// One sync round: the phone pushes its queued operations and pulls changed rows.
app.post("/api/sync", handleSync);

// What a household's own members do from Settings. The household is always the caller's (from their
// member row); see household-routes.ts.
app.get("/api/household", handleHouseholdRead);
app.post("/api/household/invite", handleHouseholdInvite);
app.post("/api/household/invite/cancel", handleHouseholdCancel);
app.post("/api/household/member/remove", handleHouseholdRemove);
app.post("/api/household/rename", handleHouseholdRename);
// The caller's own Claude connector key (never another member's).
app.get("/api/household/connector-key", handleConnectorKeyRead);
app.post("/api/household/connector-key", handleConnectorKeyCreate);
app.post("/api/household/connector-key/revoke", handleConnectorKeyRevoke);

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));

/**
 * A fixed label for the part of the app a path belongs to, so an error log says where without
 * carrying the URL, the query string or anything else the client chose.
 */
export function routeLabel(rawPath: string): string {
  const match = /^\/api\/(sync|session|household|auth|admin|mcp|health|join)(?:\/|$)/.exec(rawPath);
  return match?.[1] ?? "other";
}

app.onError((error, c) => {
  console.error(
    JSON.stringify({
      event: "request.error",
      error: error.name,
      method: c.req.method,
      route: routeLabel(rawPathname(c.req.url)),
    }),
  );
  return c.json({ error: "internal" }, 500);
});

export default app;
