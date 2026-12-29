import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FIRST_HOUSEHOLD_ID } from "../../shared/household-rules.ts";
import { CODE_LENGTH, createAuth, issueSignInCode } from "../../worker/auth.ts";
import { claimCodeSlot } from "../../worker/code-limit.ts";
import { sendSignInCode } from "../../worker/email/send.ts";
import { inviteAsOperator } from "../../worker/households.ts";
import { becomeMember } from "./admin-helpers.ts";
import {
  CODE_PATTERN,
  call,
  cookieHeader,
  installFakePlunk,
  LISTED,
  ORIGIN,
  realMembership,
  requestCode,
  resetDatabase,
  submitCode,
  wrongCode,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();

const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())?.n;

/** Better Auth wired to the real counter and the real sender, as the Worker wires it. */
const realAuth = (origin = ORIGIN) =>
  createAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    origin,
    allowedEmails: env.ALLOWED_EMAILS,
    membership: realMembership(),
    claimCodeSlot: (email) => claimCodeSlot(env.DB, email),
    deliverCode: async (email, code) => {
      await sendSignInCode(env, email, code);
    },
    waitUntil: () => {},
  });

async function readBody(res: Response) {
  return { status: res.status, body: await res.text() };
}

describe("requesting a code", () => {
  test("a listed address gets one message to that address with a code of the configured length", async () => {
    const res = await requestCode(LISTED);
    expect(res.status).toBe(200);
    expect(plunk.calls).toHaveLength(1);
    expect(plunk.calls[0]?.payload.to).toBe(LISTED);
    expect(plunk.calls[0]?.payload.from).toEqual({
      name: "Provisions",
      email: "sender@example.com",
    });
    expect(plunk.lastCode()).toMatch(CODE_PATTERN);
  });

  test("the stored code is a keyed HMAC: not the plain digits, not a plain SHA-256, and it still signs in", async () => {
    await requestCode(LISTED);
    const code = plunk.lastCode();
    const row = await env.DB.prepare("SELECT value FROM verification").first<{ value: string }>();
    const [stored, attempts] = (row?.value ?? "").split(":");
    expect(attempts).toBe("0");
    expect(row?.value).not.toContain(code);

    const bytes = new TextEncoder().encode(code);
    const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    const base64url = (b: Uint8Array) =>
      btoa(String.fromCharCode(...b))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    expect(stored).not.toBe(hex(sha));
    expect(stored).not.toBe(base64url(sha));

    // It is HMAC-SHA-256 of the code keyed with the auth secret (hex).
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.BETTER_AUTH_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    expect(stored).toBe(hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes))));

    expect((await submitCode(LISTED, code)).status).toBe(200);
  });

  test("an unlisted address gets the same status and body, and nothing is sent or stored", async () => {
    const listed = await readBody(await requestCode(LISTED));
    plunk.calls = [];
    await env.DB.batch([
      env.DB.prepare('DELETE FROM "verification"'),
      env.DB.prepare("DELETE FROM code_request"),
    ]);
    const unlisted = await readBody(await requestCode("stranger@example.com"));
    expect(unlisted).toEqual(listed);
    expect(plunk.calls).toEqual([]);
    expect(await count("verification")).toBe(0);
    expect(await count("code_request")).toBe(0);
    expect(await count("user")).toBe(0);
  });

  test("an address with different case and surrounding spaces is treated as the listed one", async () => {
    await requestCode("  TEST@Example.COM ");
    expect(plunk.calls).toHaveLength(1);
    expect(plunk.calls[0]?.payload.to).toBe("test@example.com");
  });

  test("a plus-suffixed variant of a listed address is unlisted", async () => {
    const res = await requestCode("test+shopping@example.com");
    expect(res.status).toBe(200);
    expect(plunk.calls).toEqual([]);
  });

  test("a malformed address or a type other than sign-in is rejected the same for every address", async () => {
    const bad = await call("/api/auth/email-otp/send-verification-otp", {
      body: { email: "not-an-address", type: "sign-in" },
    });
    expect(bad.status).toBe(400);
    const wrongType = await call("/api/auth/email-otp/send-verification-otp", {
      body: { email: LISTED, type: "forget-password" },
    });
    expect(wrongType.status).toBe(400);
    expect(plunk.calls).toEqual([]);
    expect(await count("verification")).toBe(0);
  });

  test("with an empty allow-list no address can request a code", async () => {
    const res = await requestCode(LISTED, { env: { ALLOWED_EMAILS: "" } });
    expect(res.status).toBe(200);
    expect(plunk.calls).toEqual([]);
    expect(await count("verification")).toBe(0);
  });

  test("a new request replaces the outstanding code: the old one no longer works", async () => {
    await requestCode(LISTED);
    const first = plunk.lastCode();
    // Draw again until the new code differs (a repeat is a one in a million chance).
    for (let i = 0; i < 3 && plunk.lastCode() === first; i++) await requestCode(LISTED);
    const second = plunk.lastCode();
    expect(second).not.toBe(first);
    expect(await count("verification")).toBe(1);
    expect((await submitCode(LISTED, first)).status).toBe(400);
    expect((await submitCode(LISTED, second)).status).toBe(200);
  });
});

describe("the per-address limit", () => {
  // These are the MEMBERS' limits (5 an hour, 10 a day). An address that is only invited gets fewer
  // codes (test/worker/invitation-codes.test.ts), so the address is made a member first.
  beforeEach(async () => {
    await becomeMember();
  });

  test("the sixth request in an hour sends nothing but answers the same", async () => {
    const answers: string[] = [];
    for (let i = 0; i < 6; i++) answers.push((await readBody(await requestCode(LISTED))).body);
    expect(plunk.calls).toHaveLength(5);
    expect(new Set(answers).size).toBe(1);
    expect(await count("code_request")).toBe(5);
  });

  test("requests older than an hour no longer count against the hour", async () => {
    const old = Date.now() - 61 * 60 * 1000;
    await env.DB.batch(
      Array.from({ length: 5 }, () =>
        env.DB.prepare("INSERT INTO code_request (email, requested_at) VALUES (?, ?)").bind(
          LISTED,
          old,
        ),
      ),
    );
    await requestCode(LISTED);
    expect(plunk.calls).toHaveLength(1);
    // The five old rows stay until they are a day old: they still count towards the daily cap.
    expect(await count("code_request")).toBe(6);
  });

  test("twenty requests for unlisted addresses do not stop a listed address receiving a code", async () => {
    for (let i = 0; i < 20; i++) await requestCode(`stranger${i}@example.com`);
    expect(plunk.calls).toEqual([]);
    await requestCode(LISTED);
    expect(plunk.calls).toHaveLength(1);
  });

  test("another listed address has its own count", async () => {
    const both = "test@example.com,second@example.com";
    await inviteAsOperator(env.DB, FIRST_HOUSEHOLD_ID, "second@example.com");
    for (let i = 0; i < 5; i++) await requestCode(LISTED, { env: { ALLOWED_EMAILS: both } });
    await requestCode("second@example.com", { env: { ALLOWED_EMAILS: both } });
    expect(plunk.calls).toHaveLength(6);
  });

  test("when the counter cannot be read, no code is sent and the response is unchanged", async () => {
    const normal = await readBody(await requestCode(LISTED));
    plunk.calls = [];
    await env.DB.prepare('DELETE FROM "verification"').run();
    await env.DB.prepare("ALTER TABLE code_request RENAME TO code_request_gone").run();
    try {
      const res = await readBody(await requestCode(LISTED));
      expect(res).toEqual(normal);
      expect(plunk.calls).toEqual([]);
      expect(await count("verification")).toBe(0);
    } finally {
      await env.DB.prepare("ALTER TABLE code_request_gone RENAME TO code_request").run();
    }
  });

  test("a code made with issueSignInCode (admin use) does not count against the limit and sends nothing", async () => {
    const auth = realAuth();
    const code = await issueSignInCode(auth, env.ALLOWED_EMAILS, LISTED, realMembership());
    expect(code).toMatch(CODE_PATTERN);
    // Real counter, real sender: neither was touched.
    expect(await count("code_request")).toBe(0);
    expect(plunk.calls).toEqual([]);
    expect(await count("verification")).toBe(1);
    expect((await submitCode(LISTED, code as string)).status).toBe(200);
    // An unlisted address gets no code at all: no verification row, no outbound request.
    await env.DB.prepare('DELETE FROM "verification"').run();
    expect(
      await issueSignInCode(auth, env.ALLOWED_EMAILS, "stranger@example.com", realMembership()),
    ).toBeNull();
    expect(await count("verification")).toBe(0);
    expect(plunk.calls).toEqual([]);
  });

  test("after five emailed codes in the hour, issueSignInCode still returns a working code", async () => {
    for (let i = 0; i < 5; i++) await requestCode(LISTED);
    expect(plunk.calls).toHaveLength(5);
    const code = await issueSignInCode(realAuth(), env.ALLOWED_EMAILS, LISTED, realMembership());
    expect(code).toMatch(CODE_PATTERN);
    expect(await count("code_request")).toBe(5);
    expect(plunk.calls).toHaveLength(5);
    expect((await submitCode(LISTED, code as string)).status).toBe(200);
  });
});

describe("signing in", () => {
  test("the correct code signs in with an HttpOnly, Secure, SameSite=Lax cookie that lasts 180 days", async () => {
    await requestCode(LISTED);
    const res = await submitCode(LISTED, plunk.lastCode());
    expect(res.status).toBe(200);
    const [cookie] = res.headers.getSetCookie();
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain(`Max-Age=${60 * 60 * 24 * 180}`);
    expect(cookie).toContain("Path=/");
  });

  test("a first sign-in for a listed address creates the user", async () => {
    expect(await count("user")).toBe(0);
    await requestCode(LISTED);
    await submitCode(LISTED, plunk.lastCode());
    const user = await env.DB.prepare("SELECT email FROM user").first<{ email: string }>();
    expect(user?.email).toBe(LISTED);
  });

  test("a wrong code is rejected and does not sign in", async () => {
    await requestCode(LISTED);
    const wrong = wrongCode(plunk.lastCode());
    const res = await submitCode(LISTED, wrong);
    expect(res.status).toBe(400);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await count("session")).toBe(0);
  });

  test("the sixth attempt on one code is rejected even when it is correct", async () => {
    await requestCode(LISTED);
    const right = plunk.lastCode();
    const wrong = wrongCode(right);
    for (let i = 0; i < 5; i++) expect((await submitCode(LISTED, wrong)).status).toBe(400);
    const res = await submitCode(LISTED, right);
    // Better Auth says 403 TOO_MANY_ATTEMPTS here; the Worker shows the uniform failure.
    expect(await readBody(res)).toEqual({ status: 400, body: '{"error":"invalid_code"}' });
    expect(await count("session")).toBe(0);
  });

  test("a code older than ten minutes is rejected", async () => {
    await requestCode(LISTED);
    // Move the code's expiry into the past instead of waiting ten minutes.
    await env.DB.prepare("UPDATE verification SET expiresAt = ?")
      .bind(new Date(Date.now() - 1000).toISOString())
      .run();
    const res = await submitCode(LISTED, plunk.lastCode());
    expect(res.status).toBe(400);
    expect(await count("session")).toBe(0);
  });

  test("a code expires ten minutes after it is issued", async () => {
    const before = Date.now();
    await requestCode(LISTED);
    const row = await env.DB.prepare("SELECT expiresAt FROM verification").first<{
      expiresAt: string;
    }>();
    const lifetime = Date.parse(row?.expiresAt ?? "") - before;
    expect(lifetime).toBeGreaterThan(9 * 60 * 1000);
    expect(lifetime).toBeLessThanOrEqual(10 * 60 * 1000 + 5000);
  });

  test("a used code cannot be used again", async () => {
    await requestCode(LISTED);
    const code = plunk.lastCode();
    expect((await submitCode(LISTED, code)).status).toBe(200);
    expect((await submitCode(LISTED, code)).status).toBe(400);
    expect(await count("session")).toBe(1);
  });

  test("a code for one address does not sign in another", async () => {
    await requestCode(LISTED);
    const res = await submitCode("second@example.com", plunk.lastCode(), {
      env: { ALLOWED_EMAILS: "test@example.com,second@example.com" },
    });
    expect(res.status).toBe(400);
  });

  test("an unlisted address cannot sign in or create a user, whatever code it sends", async () => {
    const res = await submitCode("stranger@example.com", "1".repeat(CODE_LENGTH));
    expect(res.status).toBe(400);
    expect(await count("user")).toBe(0);
  });
});

describe("what is exposed", () => {
  test.each([
    ["short", "too-short-secret"],
    ["empty", ""],
  ])("with a %s auth secret the auth routes answer not_configured", async (_name, secret) => {
    const res = await requestCode(LISTED, { env: { BETTER_AUTH_SECRET: secret } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "not_configured" });
    expect(plunk.calls).toEqual([]);
  });

  test("a missing secret is also not_configured", async () => {
    const res = await requestCode(LISTED, { env: { BETTER_AUTH_SECRET: undefined } });
    expect(res.status).toBe(503);
  });

  test("the secret may be exactly 32 characters", async () => {
    const res = await requestCode(LISTED, { env: { BETTER_AUTH_SECRET: "x".repeat(32) } });
    expect(res.status).toBe(200);
    expect(plunk.calls).toHaveLength(1);
  });

  test("every Better Auth route we do not use is refused by the Worker and by Better Auth itself", async () => {
    const auth = realAuth();
    const used = new Set(["/email-otp/send-verification-otp", "/sign-in/email-otp", "/sign-out"]);
    const paths = Object.values(auth.api as Record<string, { path?: string }>)
      .map((e) => e.path)
      .filter((p): p is string => typeof p === "string" && !used.has(p));
    expect(paths.length).toBeGreaterThan(10);
    expect(paths).toContain("/get-session");
    for (const path of paths) {
      const concrete = path.replace(/:[A-Za-z]+/g, "x");
      for (const method of ["GET", "POST"]) {
        // Through the Worker.
        const viaWorker = await call(`/api/auth${concrete}`, { method });
        expect(viaWorker.status, `${method} ${path} via the Worker`).toBe(404);
        // Straight to Better Auth, bypassing the Worker's list. Better Auth cannot disable a
        // path with a parameter, so those rely on the Worker's list alone.
        if (path.includes(":")) continue;
        const direct = await auth.handler(
          new Request(`${ORIGIN}/api/auth${concrete}`, {
            method,
            headers: {
              origin: ORIGIN,
              "content-type": "application/json",
              "cf-connecting-ip": "203.0.113.250",
            },
            body: method === "POST" ? "{}" : undefined,
          }),
        );
        expect(direct.status, `${method} ${path} direct`).toBe(404);
      }
    }
    // None of that created a code, a user, a session or an email.
    expect(await count("verification")).toBe(0);
    expect(await count("user")).toBe(0);
    expect(await count("session")).toBe(0);
    expect(plunk.calls).toEqual([]);
  });

  test("a sign-in from a foreign Origin is refused", async () => {
    await requestCode(LISTED);
    const res = await submitCode(LISTED, plunk.lastCode(), { origin: "https://evil.example.net" });
    expect(res.status).toBe(403);
    expect(await count("session")).toBe(0);
  });

  // Better Auth's own origin check is switched off under NODE_ENV=test and cannot be turned
  // back on here, so the Origin tests in this file exercise csrfGuard (worker/session.ts),
  // which is the check that actually runs first in production as well.
  test("the sign-in routes work from a different hostname, and an Origin from one host is refused on another", async () => {
    const hostA = "https://host-a.example.com";
    const hostB = "https://host-b.example.org";

    // Host A: the full flow, with its own origin.
    await requestCode(LISTED, { base: hostA });
    const cookieA = cookieHeader(await submitCode(LISTED, plunk.lastCode(), { base: hostA }));
    expect((await call("/api/session", { base: hostA, cookie: cookieA })).status).toBe(200);

    // Host B: the whole flow works there too, with no configuration of that name anywhere.
    await requestCode(LISTED, { base: hostB });
    const signedInB = await submitCode(LISTED, plunk.lastCode(), { base: hostB });
    expect(signedInB.status).toBe(200);
    const cookieB = cookieHeader(signedInB);
    expect((await call("/api/session", { base: hostB, cookie: cookieB })).status).toBe(200);
    expect(plunk.calls).toHaveLength(2);

    // An Origin that is host A's does not pass on host B, for sign-in, send and sign-out alike.
    const before = plunk.calls.length;
    const crossSend = await requestCode(LISTED, { base: hostB, origin: hostA });
    expect(crossSend.status).toBe(403);
    expect(plunk.calls).toHaveLength(before);
    const crossSignIn = await submitCode(LISTED, wrongCode(plunk.lastCode()), {
      base: hostB,
      origin: hostA,
    });
    expect(crossSignIn.status).toBe(403);
    const sessions = await count("session");
    const crossOut = await call("/api/auth/sign-out", {
      base: hostB,
      origin: hostA,
      body: {},
      cookie: cookieB,
    });
    expect(crossOut.status).toBe(403);
    expect(await count("session")).toBe(sessions);
    // Host B's own origin still works.
    const out = await call("/api/auth/sign-out", { base: hostB, body: {}, cookie: cookieB });
    expect(out.status).toBe(200);
  });

  test("Better Auth's own per-client limit answers 429 when one address floods a route", async () => {
    const ip = "203.0.113.200";
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++)
      statuses.push((await requestCode("stranger@example.com", { ip })).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
    const stored = await env.DB.prepare('SELECT COUNT(*) AS n FROM "rateLimit"').first<{
      n: number;
    }>();
    expect(stored?.n).toBeGreaterThan(0);
  });

  test("no CORS headers are sent", async () => {
    const res = await requestCode(LISTED, {
      headers: { origin: "https://evil.example.net" },
      origin: "https://evil.example.net",
    });
    for (const [name] of res.headers) expect(name.toLowerCase()).not.toMatch(/^access-control-/);
  });
});

describe("email trouble does not change what the client sees", () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.spyOn(console, "log").mockImplementation(capture);
  });
  afterEach(() => vi.restoreAllMocks());

  test("Plunk returning an error leaves the response unchanged and logs no code", async () => {
    const normal = await readBody(await requestCode(LISTED));
    plunk.calls = [];
    plunk.mode = 500;
    const res = await readBody(
      await requestCode(LISTED, { env: { ALLOWED_EMAILS: "test@example.com" } }),
    );
    expect(res).toEqual(normal);
    const code = plunk.lastCode();
    expect(logged.join("\n")).toContain("email.send_failed");
    expect(logged.join("\n")).not.toContain(code);
    expect(logged.join("\n")).not.toContain(LISTED);
  });

  test("a rejected fetch to Plunk leaves the response unchanged, throws nothing and logs no code", async () => {
    const normal = await readBody(await requestCode(LISTED));
    plunk.calls = [];
    plunk.mode = "throw";
    const res = await readBody(await requestCode(LISTED));
    expect(res).toEqual(normal);
    const code = plunk.lastCode();
    expect(logged.join("\n")).not.toContain(code);
    expect(logged.join("\n")).not.toContain(LISTED);
  });

  test("a missing sender address sends nothing and the response is unchanged", async () => {
    const res = await requestCode(LISTED, { env: { EMAIL_FROM: "" } });
    expect(res.status).toBe(200);
    expect(plunk.calls).toEqual([]);
  });
});

test("sign out ends the session", async () => {
  await requestCode(LISTED);
  const cookie = cookieHeader(await submitCode(LISTED, plunk.lastCode()));
  expect((await call("/api/session", { cookie })).status).toBe(200);
  const out = await call("/api/auth/sign-out", { body: {}, cookie });
  expect(out.status).toBe(200);
  expect((await call("/api/session", { cookie })).status).toBe(401);
});
