// The operator's side of invite links: the admin API routes (/api/admin/link/create, /links,
// /link/revoke) and the admin pages (/admin/links, /admin/links/new, /admin/links/:id/revoke).

import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ADMIN_PAGES } from "../../worker/admin-pages.ts";
import { makeLink, revokeLink } from "../../worker/invite-links.ts";
import { ADMIN_ENV, ADMIN_HOST, accessToken, gatedApp } from "./access-helpers.ts";
import { admin, TOKEN } from "./admin-helpers.ts";
import { call, resetDatabase } from "./helpers.ts";

resetDatabase();
const db = env.DB;
const BASE = `https://${ADMIN_HOST}`;
const SITE = { APP_URL: "https://list.example.com" };

const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});
afterEach(() => vi.restoreAllMocks());
const logged = (event: string) =>
  logs
    .filter((l) => l.includes(`"event":"${event}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
const linkRows = async () => (await db.prepare('SELECT * FROM "invite_link"').all()).results;

// ---- the API -----------------------------------------------------------------------------------

describe("POST /api/admin/link/create", () => {
  test("makes a link: ok, id, the url from APP_URL, expiry and the limit; the token is stored only as a hash", async () => {
    const res = await admin("/link/create", {}, { env: SITE });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "id", "maxUses", "ok", "url"]);
    expect(body).toMatchObject({ ok: true, maxUses: 10 });
    expect(body.url).toMatch(/^https:\/\/list\.example\.com\/join\/[A-Za-z0-9_-]{43}$/);
    const rows = await linkRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: body.id,
      expires_at: body.expiresAt,
      max_uses: 10,
      uses: 0,
    });
    expect(JSON.stringify(rows)).not.toContain(tokenOf(body.url as string));
    expect((body.expiresAt as number) - (rows[0]?.created_at as number)).toBe(
      30 * 24 * 3600 * 1000,
    );
  });

  test("the link works: the public check accepts its token", async () => {
    const res = await admin("/link/create", {}, { env: SITE });
    const { url } = (await res.json()) as { url: string };
    expect((await call("/api/join/check", { body: { token: tokenOf(url) } })).status).toBe(200);
  });

  test("without APP_URL it is refused with 409 no_site_address and makes nothing", async () => {
    for (const bad of [undefined, "", "not a url"]) {
      const res = await admin("/link/create", {}, { env: { APP_URL: bad } });
      expect(res.status, String(bad)).toBe(409);
      expect(await res.json()).toEqual({ error: "no_site_address" });
    }
    expect(await linkRows()).toEqual([]);
  });

  test("the address in the link is APP_URL, never the host the request arrived on", async () => {
    const res = await admin("/link/create", {}, { env: SITE, base: "https://evil.example.net" });
    const { url } = (await res.json()) as { url: string };
    expect(url.startsWith("https://list.example.com/join/")).toBe(true);
    expect(url).not.toContain("evil");
  });

  test("it logs a count only: never the url, the token or the id", async () => {
    const res = await admin("/link/create", {}, { env: SITE });
    const { url, id } = (await res.json()) as { url: string; id: string };
    expect(logged("admin")).toEqual([{ event: "admin", action: "link-create", created: 1 }]);
    expect(logs.join("\n")).not.toContain(tokenOf(url));
    expect(logs.join("\n")).not.toContain(id);
  });

  test("it needs the admin token", async () => {
    const res = await admin("/link/create", {}, { env: SITE, token: "wrong" });
    expect(res.status).toBe(401);
    expect(await linkRows()).toEqual([]);
  });
});

describe("POST /api/admin/links", () => {
  test("lists newest first with exactly the contract's fields, and never a token or a hash", async () => {
    const first = await makeLink(db, Date.now() - 2000);
    const second = await makeLink(db, Date.now() - 1000);
    await revokeLink(db, first.id);
    const res = await admin("/links");
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { ok: boolean; links: Record<string, unknown>[] };
    expect(body.ok).toBe(true);
    expect(body.links.map((l) => l.id)).toEqual([second.id, first.id]);
    expect(Object.keys(body.links[0] ?? {}).sort()).toEqual([
      "createdAt",
      "expiresAt",
      "id",
      "maxUses",
      "revokedAt",
      "status",
      "uses",
    ]);
    expect(body.links.map((l) => [l.status, l.uses, l.revokedAt === null])).toEqual([
      ["active", 0, true],
      ["revoked", 0, false],
    ]);
    for (const secret of [first.token, second.token, "token", "hash"])
      expect(text).not.toContain(secret);
    expect(logged("admin")).toEqual([{ event: "admin", action: "links", links: 2 }]);
  });

  test("an empty deployment lists nothing", async () => {
    expect(await (await admin("/links")).json()).toEqual({ ok: true, links: [] });
  });

  test("the statuses: expired, used up", async () => {
    const old = await makeLink(db, Date.now() - 31 * 24 * 3600 * 1000);
    const full = await makeLink(db);
    await db.prepare('UPDATE "invite_link" SET "uses" = 10 WHERE "id" = ?1').bind(full.id).run();
    const { links } = (await (await admin("/links")).json()) as {
      links: { id: string; status: string }[];
    };
    expect(Object.fromEntries(links.map((l) => [l.id, l.status]))).toEqual({
      [old.id]: "expired",
      [full.id]: "used-up",
    });
  });
});

describe("POST /api/admin/link/revoke", () => {
  test("revokes: true the first time, false after, and the link stops working", async () => {
    const link = await makeLink(db);
    expect(await (await admin("/link/revoke", { id: link.id })).json()).toEqual({
      ok: true,
      revoked: true,
    });
    expect(await (await admin("/link/revoke", { id: link.id })).json()).toEqual({
      ok: true,
      revoked: false,
    });
    expect((await call("/api/join/check", { body: { token: link.token } })).status).toBe(404);
    expect(logged("admin")).toEqual([
      { event: "admin", action: "link-revoke", revoked: 1 },
      { event: "admin", action: "link-revoke", revoked: 0 },
    ]);
  });

  test("an unknown id is 404 not_found; a missing or malformed id is 400 bad_request", async () => {
    const unknown = await admin("/link/revoke", { id: "no-such-link" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "not_found" });
    for (const body of [{}, { id: 5 }, { id: "" }, { id: "x".repeat(65) }]) {
      const res = await admin("/link/revoke", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request" });
    }
  });
});

// ---- the pages ---------------------------------------------------------------------------------

type Opts = { settings?: Record<string, unknown>; origin?: string | null; token?: string | null };
async function send(method: string, path: string, form: Record<string, string>, o: Opts = {}) {
  const token = o.token === undefined ? await accessToken() : o.token;
  const headers = new Headers();
  if (token !== null) headers.set("cf-access-jwt-assertion", token);
  let body: string | undefined;
  if (method === "POST") {
    if (o.origin !== null) headers.set("origin", o.origin ?? BASE);
    headers.set("content-type", "application/x-www-form-urlencoded");
    body = new URLSearchParams(form).toString();
  }
  const res = await gatedApp().request(
    `${BASE}${path}`,
    { method, headers, body },
    { ...env, ...ADMIN_ENV, ADMIN_TOKEN: TOKEN, ...SITE, ALLOWED_EMAILS: "", ...o.settings },
  );
  return { res, status: res.status, text: await res.text() };
}
const get = (path: string, o?: Opts) => send("GET", path, {}, o);
const post = (path: string, form: Record<string, string>, o?: Opts) => send("POST", path, form, o);
const confirm = (path: string, o?: Opts) => post(path, { confirm: "yes" }, o);
const pageLogs = () => logged("admin_page");

describe("GET /admin/links", () => {
  test("is in the table and the nav, explains the rules and offers the button; empty at first", async () => {
    expect(ADMIN_PAGES.some((p) => p.method === "GET" && p.pattern === "/admin/links")).toBe(true);
    const { status, text } = await get("/admin/links");
    expect(status).toBe(200);
    expect(text).toContain("<h1>Invite links</h1>");
    expect(text).toContain('<a href="/admin/links" aria-current="page">Invite links</a>');
    expect(text).toContain("Each link lasts 30 days and can start up to 10 households.");
    expect(text).toContain("owner of the household they make");
    expect(text).toContain("shown once");
    expect(text).toContain('<form method="post" action="/admin/links/new">');
    expect(text).toContain("Make an invite link");
    expect(text).toContain("No invite links yet.");
  });

  test("the wording: known addresses get no household, the allow-list line only when a list is set, uses and the 7-day wait", async () => {
    const without = (await get("/admin/links")).text;
    expect(without).toContain(
      "Someone who already has an account or a waiting invitation is not given a new household: they just sign in.",
    );
    expect(without).not.toContain("allow-list");
    expect(without).toContain(
      "A use is counted when someone submits their address and a household is made for it",
    );
    expect(without).toContain("The invitation made for them waits 7 days.");
    expect(without).toContain("you cancel it from that household's page");
    const withList = (await get("/admin/links", { settings: { ALLOWED_EMAILS: "a@example.com" } }))
      .text;
    expect(withList).toContain("Addresses that are not on the allow-list cannot use the link.");
    const confirmText = (
      await post("/admin/links/new", {}, { settings: { ALLOWED_EMAILS: "a@example.com" } })
    ).text;
    expect(confirmText).toContain("they just sign in.");
    expect(confirmText).toContain("not on the allow-list cannot use the link");
    expect((await post("/admin/links/new", {})).text).not.toContain("allow-list");
  });

  test("when 100 links are shown a note says only the newest are", async () => {
    expect((await get("/admin/links")).text).not.toContain("Only the newest");
    for (let i = 0; i < 100; i++) await makeLink(db, Date.now() - i);
    expect((await get("/admin/links")).text).toContain("Only the newest 100 links are shown.");
  });

  test("the table: created, expires, used as N of 10, status, and a revoke button only for active links", async () => {
    const active = await makeLink(db);
    const used = await makeLink(db);
    await db.prepare('UPDATE "invite_link" SET "uses" = 3 WHERE "id" = ?1').bind(used.id).run();
    const revoked = await makeLink(db);
    await revokeLink(db, revoked.id);
    const expired = await makeLink(db, Date.now() - 40 * 24 * 3600 * 1000);
    const { text } = await get("/admin/links");
    for (const heading of ["Created", "Expires", "Used", "Status", "Actions"]) {
      expect(text).toContain(`>${heading}</th>`);
    }
    expect(text).toContain("3 of 10");
    expect(text).toContain("0 of 10");
    for (const word of ["active", "revoked", "expired"]) expect(text).toContain(`>${word}</td>`);
    expect(text).toContain(`action="/admin/links/${active.id}/revoke"`);
    expect(text).toContain(`action="/admin/links/${used.id}/revoke"`);
    expect(text).not.toContain(`/admin/links/${revoked.id}/revoke`);
    expect(text).not.toContain(`/admin/links/${expired.id}/revoke`);
    // No token and no hash anywhere on the page.
    for (const link of [active, used, revoked, expired]) expect(text).not.toContain(link.token);
    expect(text).not.toContain("token_hash");
    expect(pageLogs()).toEqual([]);
  });

  test("the overview counts active links", async () => {
    await makeLink(db);
    await makeLink(db);
    const revoked = await makeLink(db);
    await revokeLink(db, revoked.id);
    const { text } = await get("/admin/");
    expect(text).toContain("Invite links");
    expect(text).toContain("2 active");
  });
});

describe("POST /admin/links/new", () => {
  test("the first POST shows a confirmation and changes and logs nothing", async () => {
    const { status, text } = await post("/admin/links/new", {});
    expect(status).toBe(200);
    expect(text).toContain("Make an invite link?");
    expect(text).toContain("30 days");
    expect(text).toContain("up to 10 households");
    expect(text).toContain('<input type="hidden" name="confirm" value="yes">');
    expect(await linkRows()).toEqual([]);
    expect(pageLogs()).toEqual([]);
  });

  test("only confirm exactly `yes` makes a link", async () => {
    for (const value of ["", "YES", "Yes", "true", "1", "yes "]) {
      const { text } = await post("/admin/links/new", { confirm: value });
      expect(text, value).toContain("Make an invite link?");
    }
    expect(await linkRows()).toEqual([]);
  });

  test("the second POST makes one link and shows it once, with its expiry, in a copyable block", async () => {
    const { status, text } = await confirm("/admin/links/new");
    expect(status).toBe(200);
    const rows = await linkRows();
    expect(rows).toHaveLength(1);
    const match =
      /<code class="link">(https:\/\/list\.example\.com\/join\/[A-Za-z0-9_-]{43})<\/code>/.exec(
        text,
      );
    expect(match).not.toBeNull();
    const url = match?.[1] as string;
    expect(text.split(url)).toHaveLength(2);
    expect(text).toContain("will not be shown again");
    const expires = new Date(rows[0]?.expires_at as number).toISOString().slice(0, 10);
    expect(text).toContain(`works until ${expires}`);
    expect(text).not.toContain("<script");
    // Only its hash is stored, and the list never shows it again.
    expect(JSON.stringify(rows)).not.toContain(tokenOf(url));
    expect((await get("/admin/links")).text).not.toContain(tokenOf(url));
    // The log has counts only.
    expect(pageLogs()).toEqual([{ event: "admin_page", action: "create_link", created: 1 }]);
    expect(logs.join("\n")).not.toContain(tokenOf(url));
  });

  test("the address on the page is APP_URL's, with its port, and nothing is escaped twice", async () => {
    const { text } = await confirm("/admin/links/new", {
      settings: { APP_URL: "https://list.example.com:8443" },
    });
    expect(text).toContain("https://list.example.com:8443/join/");
    expect(text).not.toContain("&amp;amp;");
  });

  test("without APP_URL both POSTs are refused or say so, and nothing is made", async () => {
    const { status, text } = await confirm("/admin/links/new", { settings: { APP_URL: "" } });
    expect(status).toBe(409);
    expect(text).toContain("APP_URL");
    expect(await linkRows()).toEqual([]);
    expect(pageLogs()).toEqual([]);
  });

  test("a GET to a POST path is the admin 404", async () => {
    expect((await get("/admin/links/new")).status).toBe(404);
  });
});

describe("POST /admin/links/:id/revoke", () => {
  test("the first POST says what will happen and changes nothing", async () => {
    const link = await makeLink(db);
    const { status, text } = await post(`/admin/links/${link.id}/revoke`, {});
    expect(status).toBe(200);
    expect(text).toContain("Revoke this invite link?");
    expect(text).toContain("Households already made from it stay");
    expect(text).toContain("People who already entered their address can still finish signing in");
    expect((await linkRows())[0]?.revoked_at).toBeNull();
    expect(pageLogs()).toEqual([]);
  });

  test("only confirm exactly `yes` revokes; then the link stops working; repeating is a harmless no-op", async () => {
    const link = await makeLink(db);
    const path = `/admin/links/${link.id}/revoke`;
    await post(path, { confirm: "YES" });
    expect((await linkRows())[0]?.revoked_at).toBeNull();
    const done = await confirm(path);
    expect(done.status).toBe(200);
    expect(done.text).toContain("no longer works");
    expect((await linkRows())[0]?.revoked_at).not.toBeNull();
    const first = (await linkRows())[0]?.revoked_at;
    const again = await confirm(path);
    expect(again.status).toBe(200);
    expect(again.text).toContain("already revoked");
    expect((await linkRows())[0]?.revoked_at).toBe(first);
    expect(pageLogs()).toEqual([
      { event: "admin_page", action: "revoke_link", revoked: 1 },
      { event: "admin_page", action: "revoke_link", revoked: 0 },
    ]);
    expect((await call("/api/join/check", { body: { token: link.token } })).status).toBe(404);
  });

  test("an id that names no link, or is not an id at all, is the admin 404 and nothing happens", async () => {
    const link = await makeLink(db);
    for (const id of ["no-such-link", "x".repeat(64), "has.dot", "a%20b", "x".repeat(65)]) {
      for (const form of [{}, { confirm: "yes" }] as Record<string, string>[]) {
        const { status, text } = await post(`/admin/links/${id}/revoke`, form);
        expect(status, id).toBe(404);
        expect(text).not.toContain("Revoke this invite link?");
      }
    }
    expect((await linkRows())[0]?.revoked_at).toBeNull();
    expect(pageLogs()).toEqual([]);
    expect((await get(`/admin/links/${link.id}/revoke`)).status).toBe(404);
  });
});

describe("the gate still applies to every link page", () => {
  test("no token, a wrong origin or a non-operator: the same 404, and no link is made", async () => {
    const link = await makeLink(db);
    const wrongOperator = await accessToken({ claims: { email: "stranger@example.com" } });
    const cases: [string, string, Record<string, string>, Opts][] = [
      ["GET", "/admin/links", {}, { token: null }],
      ["POST", "/admin/links/new", { confirm: "yes" }, { token: null }],
      ["POST", "/admin/links/new", { confirm: "yes" }, { origin: "https://evil.example.com" }],
      ["POST", "/admin/links/new", { confirm: "yes" }, { origin: null }],
      ["POST", "/admin/links/new", { confirm: "yes" }, { token: wrongOperator }],
      ["POST", `/admin/links/${link.id}/revoke`, { confirm: "yes" }, { token: null }],
      [
        "POST",
        `/admin/links/${link.id}/revoke`,
        { confirm: "yes" },
        { origin: "https://evil.example.com" },
      ],
      ["POST", `/admin/links/${link.id}/revoke`, { confirm: "yes" }, { token: wrongOperator }],
    ];
    for (const [method, path, form, opts] of cases) {
      const { status, text } = await send(method, path, form, opts);
      expect(status, `${method} ${path}`).toBe(404);
      expect(text).toBe("Not found");
    }
    expect(await linkRows()).toHaveLength(1);
    expect((await linkRows())[0]?.revoked_at).toBeNull();
    expect(pageLogs()).toEqual([]);
  });

  test("the pages answer 404 on the app's host, where the admin pages do not exist", async () => {
    const res = await gatedApp().request(
      "https://list.example.com/admin/links",
      { headers: { "cf-access-jwt-assertion": await accessToken() } },
      { ...env, ...ADMIN_ENV },
    );
    expect(res.status).toBe(404);
  });
});
