// The operator's admin web pages, under /admin/ on their own host name (ADMIN_HOST).
//
// Cloudflare Access sits in front of that host, but it does not cover the app's host or workers.dev,
// which reach the same Worker. So THIS gate is the wall, and it works as worker/admin.ts does: it
// decides by the RAW path, RETURNS on every failure, and keeps the pages in a table here rather than
// in Hono's router, so an escaped spelling such as /%61dmin/ can never reach a page. It is mounted
// first in worker/index.ts, before every other route. On the admin host the Worker answers nothing
// but /admin. Static files (the app shell and its assets) are answered BEFORE the Worker on every
// host (only the paths in run_worker_first reach it), which is why the Access application must
// cover the whole admin host name, not just /admin. In order:
//
//   1. an admin path is exactly /admin or anything under /admin/
//   2. configured (worker/admin-config.ts) AND on the admin host: a non-admin path is 404 (the member
//      API, /api/admin and /privacy do not exist on this host); an admin path goes on
//   3. otherwise: an admin path is 404, anything else is the app, untouched
//   4. only GET, HEAD and POST   5. a valid Access token (worker/access.ts)   6. its address is listed
//   7. POST only: Origin is exactly https://<admin host>, Sec-Fetch-Site (if sent) is same-origin,
//      the body is a small urlencoded form
//   8. the request is looked up in the table by method and path; anything unlisted is 404
//
// Every refusal is the same short 404, so a prober learns nothing. A refusal on the admin host logs one
// line { event: "admin_page_refused", reason }: never an address, the token or a claim. Probes of
// /admin on other hosts are not logged. Every response carries ADMIN_HEADERS.
//
// Adding a page: append a route to ADMIN_PAGES with `route(method, pattern, validators, handler)`.
// A `:name` segment is one path segment that must pass its validator (the raw, still-escaped text),
// for example { id: isHouseholdId }. A POST handler gets the parsed form in `ctx.form`.
import type { MiddlewareHandler } from "hono";
import type { JWTVerifyGetKey } from "jose";
import { isHouseholdId } from "../shared/household-rules.ts";
import { MAX_ADMIN_FORM_BYTES } from "../shared/limits.ts";
import { verifyAccessToken } from "./access.ts";
import { type AdminPagesConfig, adminPagesConfig } from "./admin-config.ts";
import { createHousehold, householdActions, ID_PATTERN, newHouseholdForm } from "./admin-forms.ts";
import { linksPage, newLink, revokeLink } from "./admin-links.ts";
import { householdPage, households, overview, stylesheet } from "./admin-views.ts";
import type { Env } from "./env.ts";
import { type AppEnv, rawPathname } from "./session.ts";
import { readCapped } from "./sync.ts";

export const ADMIN_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000",
};

/** What a page handler gets. `operator` is the verified, lower-case address. */
export type AdminContext = {
  env: Env;
  operator: string;
  url: URL;
  params: Record<string, string>;
  /** Runs work after the response is sent (ctx.waitUntil); in tests with no execution context it just absorbs failures. */
  waitUntil: (promise: Promise<unknown>) => void;
  /** The parsed form, on POST only. */
  form?: URLSearchParams;
};

export type AdminHandler = (ctx: AdminContext) => Response | Promise<Response>;

export type AdminRoute = {
  method: "GET" | "POST";
  /** Literal segments and `:name` parameters, e.g. /admin/households/:id/invite. */
  pattern: string;
  validators: Record<string, (value: string) => boolean>;
  handler: AdminHandler;
};

export function route(
  method: AdminRoute["method"],
  pattern: string,
  validators: AdminRoute["validators"],
  handler: AdminHandler,
): AdminRoute {
  return { method, pattern, validators, handler };
}

/** The path's parameters when it matches the route, else null. Literal segments match exactly. */
function matchRoute(entry: AdminRoute, path: string): Record<string, string> | null {
  const want = entry.pattern.split("/");
  const have = path.split("/");
  if (want.length !== have.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const expected = want[i] as string;
    const actual = have[i] as string;
    if (expected.startsWith(":")) {
      const name = expected.slice(1);
      if (actual === "" || !(entry.validators[name]?.(actual) ?? false)) return null;
      params[name] = actual;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

/** The pages. Later units add to this table; nothing else registers an admin path. */
export const ADMIN_PAGES: AdminRoute[] = [
  route("GET", "/admin/", {}, overview),
  route("GET", "/admin", {}, overview),
  route("GET", "/admin/households", {}, households),
  // `new` is listed before `:id` so it is the form, not a household called "new".
  route("GET", "/admin/households/new", {}, newHouseholdForm),
  route("POST", "/admin/households/new", {}, createHousehold),
  route("GET", "/admin/households/:id", { id: isHouseholdId }, householdPage),
  route("POST", "/admin/households/:id/invite", { id: isHouseholdId }, householdActions.invite),
  route(
    "POST",
    "/admin/households/:id/cancel-invitation",
    { id: isHouseholdId },
    householdActions.cancelInvitation,
  ),
  route("POST", "/admin/households/:id/sign-out", { id: isHouseholdId }, householdActions.signOut),
  route(
    "POST",
    "/admin/households/:id/revoke-key",
    { id: isHouseholdId },
    householdActions.revokeKey,
  ),
  route(
    "POST",
    "/admin/households/:id/remove-member",
    { id: isHouseholdId },
    householdActions.removeMember,
  ),
  route("GET", "/admin/links", {}, linksPage),
  route("POST", "/admin/links/new", {}, newLink),
  route("POST", "/admin/links/:id/revoke", { id: (v) => ID_PATTERN.test(v) }, revokeLink),
  route("GET", "/admin/admin.css", {}, stylesheet),
];

const isAdminPath = (path: string) => path === "/admin" || path.startsWith("/admin/");

function withHeaders(res: Response, head: boolean): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(ADMIN_HEADERS)) headers.set(name, value);
  // The admin pages never set cookies.
  headers.delete("Set-Cookie");
  return new Response(head ? null : res.body, { status: res.status, headers });
}

function notFound(head = false): Response {
  const res = new Response("Not found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
  return withHeaders(res, head);
}

const FAILED_TEXT =
  "Something went wrong. If you were making a change, look at the Households page before trying again: part of it may have been done.";

function failed(head: boolean): Response {
  const res = new Response(FAILED_TEXT, {
    status: 500,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
  return withHeaders(res, head);
}

/** One fixed line: where it happened, never the error (its text could hold an address). */
function logError(page: string): void {
  console.log(JSON.stringify({ event: "admin_page_error", page }));
}

function logRefused(reason: string): void {
  console.log(JSON.stringify({ event: "admin_page_refused", reason }));
}

const FORM_TYPE = "application/x-www-form-urlencoded";

/** Origin, fetch metadata and content type of a POST; the form, or the reason it was refused. */
async function readForm(
  request: Request,
  config: AdminPagesConfig,
): Promise<{ form: URLSearchParams } | { reason: string }> {
  if (request.headers.get("origin") !== `https://${config.host}`) return { reason: "bad_origin" };
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return { reason: "bad_origin" };
  const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== FORM_TYPE) return { reason: "bad_form" };
  const body = await readCapped(request, MAX_ADMIN_FORM_BYTES);
  if (body.kind !== "bytes") return { reason: "bad_form" };
  try {
    const form = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    // A repeated key is refused, so no handler has to wonder which value wins.
    if (new Set(form.keys()).size !== [...form.keys()].length) return { reason: "bad_form" };
    return { form };
  } catch {
    return { reason: "bad_form" };
  }
}

export type AdminGateOptions = {
  /** Tests only: the pages to serve (default ADMIN_PAGES). */
  pages?: AdminRoute[];
  /** Tests only: where the Access signing keys come from (default: the team's published keys). */
  getKey?: JWTVerifyGetKey;
};

export function adminGate(options: AdminGateOptions = {}): MiddlewareHandler<AppEnv> {
  const pages = options.pages ?? ADMIN_PAGES;
  return async (c, next) => {
    const path = rawPathname(c.req.url);
    const adminPath = isAdminPath(path);
    const config = adminPagesConfig(c.env);
    // One trailing dot is the same host (admin.example.com. is a legal spelling of the name).
    const host = new URL(c.req.url).hostname.toLowerCase().replace(/\.$/, "");
    if (config === null || host !== config.host) {
      return adminPath ? notFound(c.req.method === "HEAD") : next();
    }
    const head = c.req.method === "HEAD";
    if (!adminPath) return notFound(head);

    const refuse = (reason: string) => {
      logRefused(reason);
      return notFound(head);
    };
    const method = c.req.method;
    if (method !== "GET" && method !== "HEAD" && method !== "POST") return refuse("bad_method");

    const token = c.req.header("cf-access-jwt-assertion");
    if (token === undefined || token === "") return refuse("no_token");
    const verified = await verifyAccessToken(token, config, options.getKey);
    if (!verified.ok) return refuse(verified.reason);
    if (!config.emails.has(verified.email)) return refuse("not_listed");

    let form: URLSearchParams | undefined;
    if (method === "POST") {
      let read: Awaited<ReturnType<typeof readForm>>;
      try {
        read = await readForm(c.req.raw, config);
      } catch {
        logError("form");
        return failed(head);
      }
      if ("reason" in read) return refuse(read.reason);
      form = read.form;
    }

    const wanted = method === "HEAD" ? "GET" : method;
    let found: { entry: AdminRoute; params: Record<string, string> } | null = null;
    for (const entry of pages) {
      if (entry.method !== wanted) continue;
      const params = matchRoute(entry, path);
      if (params !== null) {
        found = { entry, params };
        break;
      }
    }
    if (found === null) return refuse("not_found");

    let waitUntil: (p: Promise<unknown>) => void;
    try {
      const ctx = c.executionCtx;
      waitUntil = (p) => ctx.waitUntil(p);
    } catch {
      waitUntil = (p) => void p.catch(() => {});
    }

    try {
      const res = await found.entry.handler({
        env: c.env,
        operator: verified.email,
        url: new URL(c.req.url),
        params: found.params,
        waitUntil,
        ...(form !== undefined ? { form } : {}),
      });
      return withHeaders(res, head);
    } catch {
      logError(found.entry.pattern);
      return failed(head);
    }
  };
}
