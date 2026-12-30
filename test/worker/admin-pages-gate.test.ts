// worker/admin-pages.ts: the gate in front of the admin web pages.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isHouseholdId } from "../../shared/household-rules.ts";
import { MAX_ACCESS_TOKEN_LENGTH, MAX_ADMIN_FORM_BYTES } from "../../shared/limits.ts";
import { ADMIN_HEADERS, ADMIN_PAGES, route } from "../../worker/admin-pages.ts";
import {
  ADMIN_ENV,
  ADMIN_HOST,
  AUDIENCE,
  accessToken,
  gatedApp,
  KEYS,
  keyLookup,
  newKeyPair,
  OPERATOR,
  TEAM_DOMAIN,
} from "./access-helpers.ts";
import { call } from "./helpers.ts";

const ADMIN_BASE = `https://${ADMIN_HOST}`;
const APP_BASE = "https://list.example.com";
const WORKERS_DEV_BASE = "https://provisions.some-account.workers.dev";

const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
});
afterEach(() => vi.restoreAllMocks());

const refusals = () => logs.filter((line) => line.includes("admin_page_refused"));

type Opts = {
  base?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  token?: string | null;
  settings?: Record<string, string | undefined>;
  app?: ReturnType<typeof gatedApp>;
};

/** A request through the gate-in-front-of-a-stub-app, with a good token unless told otherwise. */
async function gated(path: string, opts: Opts = {}): Promise<Response> {
  const token = opts.token === undefined ? await accessToken() : opts.token;
  const headers = new Headers(opts.headers);
  if (token !== null) headers.set("cf-access-jwt-assertion", token);
  const bindings = { ...env, ...ADMIN_ENV, ...opts.settings };
  return (opts.app ?? gatedApp()).request(
    `${opts.base ?? ADMIN_BASE}${path}`,
    { method: opts.method ?? "GET", headers, body: opts.body },
    bindings,
  );
}

const expectNotFound = async (res: Response) => {
  expect(res.status).toBe(404);
  expect(await res.text()).toBe("Not found");
};

describe("a good request", () => {
  test("shows the overview with the strict headers", async () => {
    const res = await gated("/admin/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await res.text()).toContain("<h1>Overview</h1>");
    for (const [name, value] of Object.entries(ADMIN_HEADERS)) {
      expect(res.headers.get(name), name).toBe(value);
    }
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    // Not "no-referrer": under that a browser sends "Origin: null" with a same-origin form POST,
    // and the gate then refuses every button on these pages (see shared/admin-headers.ts).
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
    expect(refusals()).toEqual([]);
  });

  test("/admin answers too, and HEAD gives the headers with no body", async () => {
    expect((await gated("/admin")).status).toBe(200);
    const head = await gated("/admin/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("cache-control")).toBe("no-store");
    expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  test("listed addresses match without regard to case or spaces, on both sides", async () => {
    const settings = { ADMIN_EMAILS: "  Other@Example.com ,\n  OPERATOR@example.COM  " };
    expect((await gated("/admin/", { settings })).status).toBe(200);
    const token = await accessToken({ claims: { email: " Operator@EXAMPLE.com " } });
    expect((await gated("/admin/", { token })).status).toBe(200);
  });

  test("the real app answers on the admin host the same way (placeholder through the real index)", async () => {
    // No signing key reaches the real app, so this only shows the real app refuses without a token.
    const res = await call("/admin/", { base: ADMIN_BASE, env: ADMIN_ENV });
    await expectNotFound(res);
    expect(refusals()).toEqual([
      JSON.stringify({ event: "admin_page_refused", reason: "no_token" }),
    ]);
  });
});

describe("settings", () => {
  const paths = ["/admin", "/admin/", "/admin/households", "/admin/x/y"];

  test.each([
    ["ADMIN_HOST unset", { ADMIN_HOST: undefined }],
    ["ADMIN_HOST malformed", { ADMIN_HOST: "https://admin.example.com" }],
    ["ADMIN_HOST upper case", { ADMIN_HOST: "Admin.Example.com" }],
    ["ACCESS_TEAM_DOMAIN unset", { ACCESS_TEAM_DOMAIN: undefined }],
    [
      "ACCESS_TEAM_DOMAIN not https",
      { ACCESS_TEAM_DOMAIN: "http://example-team.cloudflareaccess.com" },
    ],
    ["ACCESS_TEAM_DOMAIN with a path", { ACCESS_TEAM_DOMAIN: `${TEAM_DOMAIN}/x` }],
    ["ACCESS_TEAM_DOMAIN with a query", { ACCESS_TEAM_DOMAIN: `${TEAM_DOMAIN}?x=1` }],
    ["ACCESS_TEAM_DOMAIN another host", { ACCESS_TEAM_DOMAIN: "https://example-team.example.com" }],
    ["ACCESS_TEAM_DOMAIN the bare suffix", { ACCESS_TEAM_DOMAIN: "https://cloudflareaccess.com" }],
    ["ACCESS_TEAM_DOMAIN no team label", { ACCESS_TEAM_DOMAIN: "https://.cloudflareaccess.com" }],
    ["ACCESS_TEAM_DOMAIN not a URL", { ACCESS_TEAM_DOMAIN: "example-team" }],
    ["ACCESS_AUD unset", { ACCESS_AUD: undefined }],
    ["ACCESS_AUD empty", { ACCESS_AUD: "   " }],
    ["ACCESS_AUD huge", { ACCESS_AUD: "a".repeat(300) }],
    ["ADMIN_EMAILS unset", { ADMIN_EMAILS: undefined }],
    ["ADMIN_EMAILS empty", { ADMIN_EMAILS: "" }],
    ["ADMIN_EMAILS only commas", { ADMIN_EMAILS: ",,, ," }],
    ["ADMIN_EMAILS only spaces", { ADMIN_EMAILS: "    " }],
    ["ADMIN_EMAILS only newlines", { ADMIN_EMAILS: "\n\n" }],
    ["ADMIN_EMAILS no valid address", { ADMIN_EMAILS: "operator, @example.com" }],
  ])("%s: every admin path is 404, even with a good token", async (_name, settings) => {
    for (const path of paths) {
      await expectNotFound(await gated(path, { settings }));
    }
    // Not configured is not an attack on the admin host: nothing is logged.
    expect(refusals()).toEqual([]);
  });

  test("a trailing slash on the team domain is accepted", async () => {
    const settings = { ACCESS_TEAM_DOMAIN: `${TEAM_DOMAIN}/` };
    expect((await gated("/admin/", { settings })).status).toBe(200);
  });

  test("with no admin settings at all /admin and /admin/ are 404 on every host", async () => {
    for (const base of [ADMIN_BASE, APP_BASE, WORKERS_DEV_BASE]) {
      for (const path of ["/admin", "/admin/", "/admin/households"]) {
        await expectNotFound(await call(path, { base }));
      }
    }
    expect(refusals()).toEqual([]);
    expect((await call("/api/health")).status).toBe(200);
  });
});

describe("refusals", () => {
  const refusedWith = async (res: Response, reason: string, secrets: string[] = []) => {
    await expectNotFound(res);
    expect(refusals()).toEqual([JSON.stringify({ event: "admin_page_refused", reason })]);
    for (const secret of [OPERATOR, ...secrets]) expect(logs.join("\n")).not.toContain(secret);
  };

  test("no token", async () => {
    await refusedWith(await gated("/admin/", { token: null }), "no_token");
  });

  test("a token signed by a different key", async () => {
    const token = await accessToken({ pair: await newKeyPair() });
    await refusedWith(await gated("/admin/", { token }), "ERR_JWS_SIGNATURE_VERIFICATION_FAILED", [
      token,
    ]);
  });

  test("a token for another application of the same team (wrong audience, same issuer and key)", async () => {
    const token = await accessToken({ audience: `${AUDIENCE}-other` });
    await refusedWith(await gated("/admin/", { token }), "ERR_JWT_CLAIM_VALIDATION_FAILED", [
      token,
    ]);
  });

  test("wrong issuer", async () => {
    const token = await accessToken({ issuer: "https://other.cloudflareaccess.com" });
    await refusedWith(await gated("/admin/", { token }), "ERR_JWT_CLAIM_VALIDATION_FAILED", [
      token,
    ]);
  });

  test("expired", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await accessToken({ issuedAt: now - 7200, expiresAt: now - 3600 });
    await refusedWith(await gated("/admin/", { token }), "ERR_JWT_EXPIRED", [token]);
  });

  test("not yet valid beyond the tolerance", async () => {
    const token = await accessToken({ notBefore: Math.floor(Date.now() / 1000) + 600 });
    await refusedWith(await gated("/admin/", { token }), "ERR_JWT_CLAIM_VALIDATION_FAILED", [
      token,
    ]);
  });

  test("no email claim, and an email that is not a string", async () => {
    const none = await accessToken({ claims: { email: undefined, common_name: "service-token" } });
    await refusedWith(await gated("/admin/", { token: none }), "no_email", [none]);
    logs.length = 0;
    const number = await accessToken({ claims: { email: 42 } });
    await refusedWith(await gated("/admin/", { token: number }), "no_email", [number]);
  });

  test("a token that is not RS256 (ES256, HS256)", async () => {
    const es = await newKeyPair("ES256");
    const esToken = await accessToken({ pair: es, alg: "ES256" });
    const app = gatedApp({ getKey: keyLookup(es) });
    const res = await gated("/admin/", { token: esToken, app });
    await expectNotFound(res);
    expect(refusals()).toHaveLength(1);
    logs.length = 0;
    const secret = new TextEncoder().encode("a-shared-secret-of-at-least-32-bytes!!");
    const hsToken = await accessToken({ alg: "HS256", signWith: secret });
    await expectNotFound(await gated("/admin/", { token: hsToken }));
    expect(refusals()).toHaveLength(1);
    expect(logs.join("\n")).not.toContain(hsToken);
  });

  test("a listed token's address must be in ADMIN_EMAILS", async () => {
    const token = await accessToken({ claims: { email: "stranger@example.com" } });
    await refusedWith(await gated("/admin/", { token }), "not_listed", [
      "stranger@example.com",
      token,
    ]);
  });

  test("a failed key fetch is a refusal, and the next request with working keys succeeds", async () => {
    let working = false;
    const getKey = (async () => {
      if (!working) throw new Error("certs unreachable");
      return KEYS.publicKey;
    }) as ReturnType<typeof keyLookup>;
    const app = gatedApp({ getKey });
    await expectNotFound(await gated("/admin/", { app }));
    expect(refusals()).toHaveLength(1);
    working = true;
    expect((await gated("/admin/", { app })).status).toBe(200);
  });

  test("PUT, DELETE and PATCH are 404", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      await expectNotFound(await gated("/admin/", { method }));
    }
    expect(refusals().every((line) => line.includes("bad_method"))).toBe(true);
  });

  test("an unlisted admin path is 404 and logged", async () => {
    await refusedWith(await gated("/admin/nothing-here"), "not_found");
  });

  test("a GET to a path that only has a POST entry is 404", async () => {
    const app = gatedApp({
      getKey: keyLookup(),
      pages: [route("POST", "/admin/act", {}, () => new Response("did it"))],
    });
    await expectNotFound(await gated("/admin/act", { app }));
  });
});

describe("hardening", () => {
  const throwing = (message: string) =>
    route("GET", "/admin/boom", {}, () => {
      throw new Error(message);
    });

  test("a throwing handler is a fixed 500 with the strict headers and a log line without the error", async () => {
    const onError = vi.fn(() => new Response("hono default", { status: 500 }));
    const app = gatedApp({
      getKey: keyLookup(),
      pages: [throwing("could not load stranger@example.com")],
    });
    app.onError(onError);
    const res = await gated("/admin/boom", { app });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe(
      "Something went wrong. If you were making a change, look at the Households page before trying again: part of it may have been done.",
    );
    for (const [name, value] of Object.entries(ADMIN_HEADERS)) {
      expect(res.headers.get(name), name).toBe(value);
    }
    expect(onError).not.toHaveBeenCalled();
    expect(logs).toEqual([JSON.stringify({ event: "admin_page_error", page: "/admin/boom" })]);
    expect(logs.join("\n")).not.toContain("stranger@example.com");
  });

  test("a repeated form key is refused", async () => {
    const app = gatedApp({
      getKey: keyLookup(),
      pages: [route("POST", "/admin/act", {}, () => new Response("did it"))],
    });
    const send = (body: string) =>
      gated("/admin/act", {
        app,
        method: "POST",
        body,
        headers: { origin: ADMIN_BASE, "content-type": "application/x-www-form-urlencoded" },
      });
    expect((await send("a=1&b=2")).status).toBe(200);
    logs.length = 0;
    await expectNotFound(await send("a=1&a=2"));
    expect(refusals()).toEqual([
      JSON.stringify({ event: "admin_page_refused", reason: "bad_form" }),
    ]);
  });

  test("a handler's Set-Cookie never reaches the client", async () => {
    const page = route("GET", "/admin/cookie", {}, () => {
      const res = new Response("x");
      res.headers.append("Set-Cookie", "a=b");
      return res;
    });
    const res = await gated("/admin/cookie", {
      app: gatedApp({ getKey: keyLookup(), pages: [page] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  test("a token over the length cap is refused with bad_token", async () => {
    const token = "a".repeat(MAX_ACCESS_TOKEN_LENGTH + 1);
    await expectNotFound(await gated("/admin/", { token }));
    expect(refusals()).toEqual([
      JSON.stringify({ event: "admin_page_refused", reason: "bad_token" }),
    ]);
  });

  test("one trailing dot on the host is still the admin host, in both directions", async () => {
    const dotted = `https://${ADMIN_HOST}.`;
    expect((await gated("/admin/", { base: dotted })).status).toBe(200);
    await expectNotFound(await gated("/privacy", { base: dotted }));
    await expectNotFound(await gated("/api/health", { base: dotted }));
    logs.length = 0;
    await expectNotFound(await gated("/admin/", { base: dotted, token: null }));
    expect(refusals()).toHaveLength(1);
    // Two dots is another name.
    expect(await (await gated("/anything", { base: `${dotted}.` })).text()).toBe("app");
  });
});

describe("hosts", () => {
  test("a valid token sent to the app host or a workers.dev host is 404", async () => {
    for (const base of [APP_BASE, WORKERS_DEV_BASE]) {
      await expectNotFound(await gated("/admin/", { base }));
      await expectNotFound(await gated("/admin", { base }));
    }
    // Probes on other hosts are not logged.
    expect(refusals()).toEqual([]);
  });

  test("the app is untouched on other hosts, and on the admin host only /admin exists", async () => {
    expect(await (await gated("/anything", { base: APP_BASE })).text()).toBe("app");
    for (const path of [
      "/api/session",
      "/api/health",
      "/api/admin/status",
      "/privacy",
      "/",
      "/api/sync",
    ]) {
      await expectNotFound(await gated(path));
    }
    expect(refusals()).toEqual([]);
  });

  test("the real app: those paths are 404 on the admin host and unchanged on the app host", async () => {
    const settings = { env: ADMIN_ENV };
    for (const path of ["/api/session", "/api/health", "/api/admin/status", "/privacy"]) {
      const onAdmin = await call(path, { ...settings, base: ADMIN_BASE });
      expect(onAdmin.status, path).toBe(404);
      expect(await onAdmin.text()).toBe("Not found");
    }
    const health = await call("/api/health", settings);
    expect(health.status).toBe(200);
    expect((await call("/privacy", settings)).status).toBe(200);
    expect((await call("/api/session", settings)).status).toBe(401);
    // The deployer's API behaves the same with and without the admin pages' settings.
    const sendAdmin = (extra: object) =>
      call("/api/admin/status", { ...extra, method: "POST", body: {}, origin: null });
    const [withPages, without] = [await sendAdmin(settings), await sendAdmin({})];
    expect(withPages.status).toBe(without.status);
    expect(await withPages.text()).toBe(await without.text());
  });

  test("escaped and re-cased spellings never reach a page", async () => {
    for (const path of [
      "/%61dmin/",
      "/%61dmin",
      "/Admin/",
      "/ADMIN",
      "/admin%2F",
      "/admin/%2e%2e/",
      "//admin/",
    ]) {
      const res = await gated(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("admin pages are set up");
    }
    // Even through the real app, with admin pages configured and no keys to sign with.
    for (const path of ["/%61dmin/", "/Admin/"]) {
      const res = await call(path, { base: ADMIN_BASE, env: ADMIN_ENV });
      expect(res.status, path).toBe(404);
    }
  });

  test("the real table holds the read-only pages", () => {
    expect(ADMIN_PAGES.map((entry) => `${entry.method} ${entry.pattern}`).sort()).toEqual([
      "GET /admin",
      "GET /admin/",
      "GET /admin/admin.css",
      "GET /admin/households",
      "GET /admin/households/:id",
      "GET /admin/households/new",
      "GET /admin/links",
      "POST /admin/households/:id/cancel-invitation",
      "POST /admin/households/:id/invite",
      "POST /admin/households/:id/remove-member",
      "POST /admin/households/:id/revoke-key",
      "POST /admin/households/:id/sign-out",
      "POST /admin/households/new",
      "POST /admin/links/:id/revoke",
      "POST /admin/links/new",
    ]);
  });
});

describe("POST (through a test-only table, no fake route ships)", () => {
  const seen: { operator: string; id: string; form: string }[] = [];
  const pages = [
    route("POST", "/admin/households/:id/act", { id: isHouseholdId }, (ctx) => {
      seen.push({
        operator: ctx.operator,
        id: ctx.params.id ?? "",
        form: ctx.form?.get("note") ?? "",
      });
      return new Response("done", { headers: { "Content-Type": "text/plain" } });
    }),
    route(
      "GET",
      "/admin/households/:id",
      { id: isHouseholdId },
      (ctx) => new Response(ctx.params.id),
    ),
  ];
  const app = () => gatedApp({ getKey: keyLookup(), pages });
  const FORM = "application/x-www-form-urlencoded";
  const post = (
    headers: Record<string, string> = {},
    body: BodyInit = "note=hello",
    path = "/admin/households/h1/act",
  ) =>
    gated(path, {
      app: app(),
      method: "POST",
      body,
      headers: { origin: ADMIN_BASE, "content-type": FORM, ...headers },
    });

  beforeEach(() => {
    seen.length = 0;
  });

  test("a good post reaches the handler with the operator, the parameter and the form", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("done");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(seen).toEqual([{ operator: OPERATOR, id: "h1", form: "hello" }]);
  });

  test("a charset parameter on the content type is fine; Sec-Fetch-Site same-origin is fine", async () => {
    const res = await post({
      "content-type": `${FORM}; charset=UTF-8`,
      "sec-fetch-site": "same-origin",
    });
    expect(res.status).toBe(200);
  });

  test.each([
    ["no Origin", { origin: "" }, "bad_origin"],
    ["another Origin", { origin: "https://list.example.com" }, "bad_origin"],
    ["Origin with a path", { origin: `${ADMIN_BASE}/` }, "bad_origin"],
    ["Origin http", { origin: `http://${ADMIN_HOST}` }, "bad_origin"],
    ["Origin null", { origin: "null" }, "bad_origin"],
    ["Sec-Fetch-Site cross-site", { "sec-fetch-site": "cross-site" }, "bad_origin"],
    ["Sec-Fetch-Site same-site", { "sec-fetch-site": "same-site" }, "bad_origin"],
    ["a JSON body", { "content-type": "application/json" }, "bad_form"],
    ["a multipart body", { "content-type": "multipart/form-data; boundary=x" }, "bad_form"],
    ["no content type", { "content-type": "" }, "bad_form"],
  ])("%s is 404 and nothing changes", async (_name, headers, reason) => {
    const sent: Record<string, string> = { ...headers };
    const res = await gated("/admin/households/h1/act", {
      app: app(),
      method: "POST",
      body: "note=hello",
      headers: { origin: ADMIN_BASE, "content-type": FORM, ...sent },
    });
    await expectNotFound(res);
    expect(seen).toEqual([]);
    expect(refusals()).toEqual([JSON.stringify({ event: "admin_page_refused", reason })]);
  });

  test("a missing Origin header (not just an empty one) is 404", async () => {
    const headers = new Headers({
      "content-type": FORM,
      "cf-access-jwt-assertion": await accessToken(),
    });
    const res = await app().request(
      `${ADMIN_BASE}/admin/households/h1/act`,
      { method: "POST", headers, body: "note=x" },
      { ...env, ...ADMIN_ENV },
    );
    await expectNotFound(res);
    expect(seen).toEqual([]);
  });

  test("a body over the cap is 404, by header and by bytes", async () => {
    const big = `note=${"a".repeat(MAX_ADMIN_FORM_BYTES)}`;
    await expectNotFound(await post({}, big));
    expect(seen).toEqual([]);
    logs.length = 0;
    const exactly = `note=${"a".repeat(MAX_ADMIN_FORM_BYTES - 5)}`;
    expect((await post({}, exactly)).status).toBe(200);
    // A body with no declared length (a stream) is counted as it is read.
    logs.length = 0;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const res = await app().request(
      `${ADMIN_BASE}/admin/households/h1/act`,
      {
        method: "POST",
        headers: {
          origin: ADMIN_BASE,
          "content-type": FORM,
          "cf-access-jwt-assertion": await accessToken(),
        },
        body: stream,
        // @ts-expect-error duplex is required for a streamed body
        duplex: "half",
      },
      { ...env, ...ADMIN_ENV },
    );
    await expectNotFound(res);
  });

  test("a body that is not UTF-8 is 404", async () => {
    await expectNotFound(await post({}, new Uint8Array([0x6e, 0x3d, 0xff, 0xfe])));
  });

  test("a bad path parameter is 404", async () => {
    await expectNotFound(await post({}, "note=x", "/admin/households/not%20valid/act"));
    await expectNotFound(await post({}, "note=x", "/admin/households//act"));
    await expectNotFound(await post({}, "note=x", `/admin/households/${"a".repeat(65)}/act`));
    expect(seen).toEqual([]);
  });

  test("a GET with a path parameter works, and its method must match", async () => {
    const res = await gated("/admin/households/abc_1-2", { app: app() });
    expect(await res.text()).toBe("abc_1-2");
    await expectNotFound(await gated("/admin/households/abc/act", { app: app() }));
  });

  test("a POST without a valid token never reads past the gate", async () => {
    const res = await gated("/admin/households/h1/act", {
      app: app(),
      method: "POST",
      token: null,
      body: "note=x",
      headers: { origin: ADMIN_BASE, "content-type": FORM },
    });
    await expectNotFound(res);
    expect(seen).toEqual([]);
  });
});
