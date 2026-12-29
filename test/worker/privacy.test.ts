// The privacy page (worker/privacy.ts) and the facts it states about the sign-in records.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { CODE_SECONDS, SESSION_SECONDS } from "../../worker/auth.ts";
import app from "../../worker/index.ts";
import { PRIVACY_CHANGED, renderPrivacyPage } from "../../worker/privacy.ts";
import { call, installFakePlunk, resetDatabase, signIn } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();

const text = async (res: Response) => await res.text();

describe("GET /privacy", () => {
  test("answers a browser with no session, no cookie and no Origin, as HTML", async () => {
    const res = await call("/privacy", { ip: null });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.getSetCookie()).toEqual([]);
    const body = await text(res);
    expect(body).toContain("<h1>Privacy at ");
    expect(body).toContain(PRIVACY_CHANGED);
    // A sign-in cookie that is garbage changes nothing: the page never looks at a session.
    const withCookie = await call("/privacy", { cookie: "__Secure-better-auth.session_token=x" });
    expect(withCookie.status).toBe(200);
  });

  test("works with a trailing slash and for a HEAD request", async () => {
    expect((await call("/privacy/")).status).toBe(200);
    expect((await call("/privacy", { method: "HEAD" })).status).toBe(200);
  });

  test("is not cached anywhere without a check, and carries the app's security headers", async () => {
    const res = await call("/privacy");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
    expect(res.headers.get("strict-transport-security")).toContain("max-age=");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  test("has no script, no inline style, no event handler and loads nothing from another site", async () => {
    const body = await text(await call("/privacy", { env: { CONTACT_EMAIL: "help@example.com" } }));
    expect(body).not.toMatch(/<script/i);
    expect(body).not.toMatch(/\sstyle=/i);
    expect(body).not.toMatch(/\son[a-z]+=/i);
    // Every link, image and stylesheet stays on this site (the one mail link is not a page).
    const addresses = [...body.matchAll(/(?:href|src)="([^"]*)"/g)].map((m) => m[1] as string);
    for (const address of addresses) {
      expect(address.startsWith("/") || address.startsWith("mailto:"), address).toBe(true);
    }
    expect(body).toContain('href="/"');
    expect(body).toContain('href="/privacy.css"');
  });

  test("shows the deployment's own name, escaped", async () => {
    const hostile = `Our <b>List</b> & "Co"`;
    const body = await text(await call("/privacy", { env: { APP_NAME: hostile } }));
    expect(body).toContain("Our &lt;b&gt;List&lt;/b&gt; &amp; &quot;Co&quot;");
    expect(body).not.toContain("<b>");
    expect(body).toContain("<title>Privacy - Our &lt;b&gt;");
    const plain = await text(await call("/privacy", { env: { APP_NAME: "Pantry Pal" } }));
    expect(plain).toContain("Privacy at Pantry Pal");
    expect(plain).not.toContain("Provisions");
  });

  test("shows the contact address as a mail link, and escapes one that is not a plain address", async () => {
    const good = await text(await call("/privacy", { env: { CONTACT_EMAIL: "help@example.com" } }));
    expect(good).toContain('<a href="mailto:help@example.com">help@example.com</a>');
    expect(good).not.toContain("Ask the person who invited you");

    const hostile = `a"<img src=x>&@example.com`;
    const bad = await text(await call("/privacy", { env: { CONTACT_EMAIL: hostile } }));
    expect(bad).not.toContain("<img");
    expect(bad).toContain("a&quot;&lt;img src=x&gt;&amp;@example.com");
    expect(bad).not.toContain("mailto:");
  });

  test("with no contact address it says to ask the person who invited you", async () => {
    for (const unset of [undefined, "", "   "]) {
      const body = await text(await call("/privacy", { env: { CONTACT_EMAIL: unset } }));
      expect(body).toContain("Ask the person who invited you");
      expect(body).not.toContain("mailto:");
    }
  });

  test("states the durations the code actually uses", () => {
    const body = renderPrivacyPage({ APP_NAME: "X" });
    expect(body).toContain(`${SESSION_SECONDS / 86400} days`);
    expect(body).toContain(`${CODE_SECONDS / 60} minutes`);
    expect(body).toContain("7 days");
    expect(body).toContain("30 days");
  });

  test("says what the sign-in records and the notes of requests are", () => {
    const body = renderPrivacyPage({ APP_NAME: "X" });
    expect(body).not.toContain("run by one person");
    expect(body).toContain("X is a shared shopping list for households.");
    expect(body).toContain(
      "One that has run out is deleted the next time anyone who is invited or a member asks for a sign-in code.",
    );
    expect(body).toContain(
      `A note stops counting after 24 hours and is deleted the next time someone who is invited or already a member asks for a code.`,
    );
    expect(body).toContain("is free, and comes with no promise");
    expect(body).toContain("A few records that name your address");
  });

  test("says what the operator's admin pages show and never show, in the who-can-see-what list", () => {
    const body = renderPrivacyPage({ APP_NAME: "X" });
    const section = body.slice(
      body.indexOf("<h2>Who can see what</h2>"),
      body.indexOf("<h2>What is not done</h2>"),
    );
    expect(section).toContain("has switched on its admin web pages");
    expect(section).toContain(
      "the email address, the role, the day the member was last active, how many phones or browsers the member is signed in on, and whether the member has a Claude connector key, with the days it was made and last used.",
    );
    expect(section).toContain(
      "how many items were ever added, how many items and stores it knows, and how big it is.",
    );
    expect(section).toContain(
      "The admin pages never show what is on a list (no item names, notes or store names), and they do not show network addresses or browser details.",
    );
    expect(section).toContain("It does not limit what the person who runs the service can reach");
    // The older sentence about what the operator can technically reach is still there.
    expect(section).toContain(
      "The person who runs this service can read any household's list and everyone's email address.",
    );
    expect(PRIVACY_CHANGED).toBe("29 December 2026");
  });

  test("is a plain GET route outside /api/, so no sign-in rule reaches it", () => {
    expect(app.routes.some((r) => r.method === "GET" && r.path === "/privacy")).toBe(true);
  });
});

describe("what the page says about sign-in records", () => {
  test("a session row holds the network address and the browser, and the one cookie is the sign-in cookie", async () => {
    await signIn(plunk, "test@example.com", {
      ip: "203.0.113.77",
      headers: { "user-agent": "ExampleBrowser/1.0" },
    });
    const row = await env.DB.prepare(
      'SELECT "ipAddress", "userAgent", "expiresAt", "createdAt" FROM "session"',
    ).first<{ ipAddress: string; userAgent: string; expiresAt: string; createdAt: string }>();
    expect(row?.ipAddress).toBe("203.0.113.77");
    expect(row?.userAgent).toBe("ExampleBrowser/1.0");
    const lasts = new Date(row?.expiresAt ?? 0).getTime() - new Date(row?.createdAt ?? 0).getTime();
    expect(Math.round(lasts / 1000)).toBeGreaterThanOrEqual(SESSION_SECONDS - 5);
    expect(Math.round(lasts / 1000)).toBeLessThanOrEqual(SESSION_SECONDS + 5);
  });

  test("signing in sets exactly one cookie, named for the session", async () => {
    await call("/api/auth/email-otp/send-verification-otp", {
      body: { email: "test@example.com", type: "sign-in" },
    });
    const res = await call("/api/auth/sign-in/email-otp", {
      body: { email: "test@example.com", otp: plunk.lastCode() },
    });
    const names = res.headers.getSetCookie().map((c) => c.split("=")[0]);
    expect(names).toEqual(["__Secure-better-auth.session_token"]);
  });

  test("the user row keeps no name or picture, only the address", async () => {
    await signIn(plunk);
    const user = await env.DB.prepare('SELECT "email", "name", "image" FROM "user"').first();
    expect(user).toEqual({ email: "test@example.com", name: "", image: null });
  });
});
