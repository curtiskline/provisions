import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { call, installFakePlunk, LISTED, ORIGIN, resetDatabase, signIn } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();

const DAY = 24 * 60 * 60 * 1000;
const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())?.n;

describe("the session check", () => {
  test("a request with no session gets a JSON 401", async () => {
    const res = await call("/api/session");
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("a garbage session cookie gets a JSON 401", async () => {
    const res = await call("/api/session", {
      cookie: "__Secure-better-auth.session_token=forged.value",
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("a REAL session token with a wrong signature, unsigned, or in a Bearer header is a 401", async () => {
    const cookie = await signIn(plunk);
    expect((await call("/api/session", { cookie })).status).toBe(200);
    const row = await env.DB.prepare("SELECT token FROM session").first<{ token: string }>();
    const token = row?.token ?? "";
    expect(token.length).toBeGreaterThan(10);
    const name = "__Secure-better-auth.session_token";
    // The genuine cookie value is "<token>.<signature>" (percent-encoded). Keep the token, break the signature.
    const signed = decodeURIComponent(cookie.split("=").slice(1).join("="));
    expect(signed.startsWith(`${token}.`)).toBe(true);
    const signature = signed.slice(token.length + 1);
    const flipped = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    const attempts: Record<string, Parameters<typeof call>[1]> = {
      "wrong signature, same length": {
        cookie: `${name}=${encodeURIComponent(`${token}.${flipped}`)}`,
      },
      "empty signature": { cookie: `${name}=${token}.` },
      "bare unsigned token": { cookie: `${name}=${token}` },
      "bearer, bare token": { headers: { authorization: `Bearer ${token}` } },
      "bearer, signed token": { headers: { authorization: `Bearer ${signed}` } },
    };
    for (const [label, opts] of Object.entries(attempts)) {
      const res = await call("/api/session", opts);
      expect(res.status, label).toBe(401);
      expect(await res.json(), label).toEqual({ error: "unauthorized" });
    }
    // The real session was untouched by all that.
    expect(await count("session")).toBe(1);
    expect((await call("/api/session", { cookie })).status).toBe(200);
  });

  test("a signed-in request is let through and reports its address", async () => {
    const cookie = await signIn(plunk);
    const res = await call("/api/session", { cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      email: LISTED,
      householdId: "household",
      householdName: "Household",
      role: "owner",
    });
  });

  test("every other /api/ path needs a session too, even one that does not exist", async () => {
    expect((await call("/api/sync")).status).toBe(401);
    expect((await call("/api/anything/else")).status).toBe(401);
    expect((await call("/api/health/")).status).toBe(401);
    const cookie = await signIn(plunk);
    const res = await call("/api/anything/else", { cookie });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("health and the auth routes need no session; the reserved admin prefix answers 404", async () => {
    expect((await call("/api/health")).status).toBe(200);
    // Better Auth's own session route is not exposed: the app reads GET /api/session.
    expect((await call("/api/auth/get-session")).status).toBe(404);
    const admin = await call("/api/admin/anything");
    expect(admin.status).toBe(404);
    const adminPost = await call("/api/admin/anything", { body: {}, origin: null });
    expect(adminPost.status).toBe(404);
    expect((await call("/api/admin")).status).toBe(404);
  });

  test("responses carry nosniff and no-store and no CORS headers", async () => {
    const res = await call("/api/session");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    for (const [name] of res.headers) expect(name.toLowerCase()).not.toMatch(/^access-control-/);
  });
});

describe("an address that is no longer listed", () => {
  test("gets a 401 and its session row is gone", async () => {
    const cookie = await signIn(plunk);
    expect(await count("session")).toBe(1);
    const res = await call("/api/session", {
      cookie,
      env: { ALLOWED_EMAILS: "someone-else@example.com" },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(await count("session")).toBe(0);
    // The phone is told to drop its cookie.
    expect(res.headers.getSetCookie().join("\n")).toMatch(/Max-Age=0/);
  });

  // The list is a secondary gate now: an empty one means membership alone decides, so emptying it
  // (a later release stops reading it) must not lock out or remove anyone.
  test("an empty allow-list ends nothing: the member keeps working", async () => {
    const cookie = await signIn(plunk);
    const res = await call("/api/session", { cookie, env: { ALLOWED_EMAILS: "" } });
    expect(res.status).toBe(200);
    expect(await count("session")).toBe(1);
    expect(await count("user")).toBe(1);
    expect(await count("member")).toBe(1);
  });

  test("removed, then re-added: the earlier session stays dead", async () => {
    const cookie = await signIn(plunk);
    await call("/api/session", { cookie, env: { ALLOWED_EMAILS: "someone-else@example.com" } });
    const readded = await call("/api/session", { cookie });
    expect(readded.status).toBe(401);
    expect(await count("session")).toBe(0);
  });

  test("a user who signs in again after being re-added gets a fresh working session", async () => {
    const cookie = await signIn(plunk);
    await call("/api/session", { cookie, env: { ALLOWED_EMAILS: "someone-else@example.com" } });
    const fresh = await signIn(plunk);
    expect((await call("/api/session", { cookie: fresh })).status).toBe(200);
  });
});

describe("renewal", () => {
  const setSession = (expiresAt: number, updatedAt: number) =>
    env.DB.prepare("UPDATE session SET expiresAt = ?, updatedAt = ?")
      .bind(new Date(expiresAt).toISOString(), new Date(updatedAt).toISOString())
      .run();

  test("a request after the refresh interval extends the stored expiry and sets a fresh cookie", async () => {
    const cookie = await signIn(plunk);
    // Pretend the session was last renewed ten days ago.
    const now = Date.now();
    await setSession(now + 170 * DAY, now - 10 * DAY);
    const res = await call("/api/session", { cookie });
    expect(res.status).toBe(200);
    const renewed = res.headers.getSetCookie();
    expect(renewed).toHaveLength(1);
    expect(renewed[0]).toContain(`Max-Age=${180 * 24 * 60 * 60}`);
    expect(renewed[0]).toContain("HttpOnly");
    expect(renewed[0]).toContain("Secure");
    expect(renewed[0]).toContain("SameSite=Lax");
    const row = await env.DB.prepare("SELECT expiresAt FROM session").first<{
      expiresAt: string;
    }>();
    const stored = Date.parse(row?.expiresAt ?? "");
    expect(stored).toBeGreaterThan(now + 179 * DAY);
    expect(stored).toBeLessThanOrEqual(Date.now() + 180 * DAY);
  });

  test("the renewed cookie keeps working", async () => {
    const cookie = await signIn(plunk);
    const now = Date.now();
    await setSession(now + 170 * DAY, now - 10 * DAY);
    const res = await call("/api/session", { cookie });
    const renewedCookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect((await call("/api/session", { cookie: renewedCookie })).status).toBe(200);
  });

  test("a request within the interval changes nothing and sets no cookie", async () => {
    const cookie = await signIn(plunk);
    const before = await env.DB.prepare("SELECT expiresAt, updatedAt FROM session").first();
    const res = await call("/api/session", { cookie });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await env.DB.prepare("SELECT expiresAt, updatedAt FROM session").first()).toEqual(
      before,
    );
  });

  test("a session past its 180 days gets a 401", async () => {
    const cookie = await signIn(plunk);
    await setSession(Date.now() - 1000, Date.now() - 181 * DAY);
    expect((await call("/api/session", { cookie })).status).toBe(401);
  });
});

// Stand-in for state-changing routes: POST /api/session exists only as a 404 behind the middleware.
describe("state-changing requests", () => {
  test("a POST with a foreign Origin is refused", async () => {
    const cookie = await signIn(plunk);
    const res = await call("/api/session", {
      body: {},
      cookie,
      origin: "https://evil.example.net",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "bad_origin" });
  });

  test("a POST with a look-alike Origin is refused", async () => {
    const cookie = await signIn(plunk);
    for (const origin of [
      `${ORIGIN}.evil.example.net`,
      "http://list.example.com",
      `${ORIGIN}:8443`,
    ]) {
      expect((await call("/api/session", { body: {}, cookie, origin })).status).toBe(403);
    }
  });

  test("a POST without an Origin is refused", async () => {
    const cookie = await signIn(plunk);
    expect((await call("/api/session", { body: {}, cookie, origin: null })).status).toBe(403);
  });

  test("a POST with a body that is not JSON is refused", async () => {
    const cookie = await signIn(plunk);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const res = await call("/api/session", {
        rawBody: "a=b",
        headers: { "content-type": type },
        cookie,
      });
      expect(res.status, type).toBe(403);
      expect(await res.json()).toEqual({ error: "bad_content_type" });
    }
    const none = await call("/api/session", { rawBody: "a=b", cookie });
    expect(none.status).toBe(403);
  });

  test("a POST with the right Origin and a JSON body gets past the guard", async () => {
    const cookie = await signIn(plunk);
    const res = await call("/api/session", {
      body: { a: 1 },
      cookie,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    // Past the guard and the session check, into the router: no such POST route.
    expect(res.status).toBe(404);
  });

  test("a POST with no session and a good Origin is a 401, not a 404", async () => {
    expect((await call("/api/session", { body: {} })).status).toBe(401);
  });

  test("a GET needs no Origin", async () => {
    const cookie = await signIn(plunk);
    expect((await call("/api/session", { cookie, origin: null })).status).toBe(200);
  });
});
