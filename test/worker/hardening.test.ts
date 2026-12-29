import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CODE_LENGTH, createAuth, issueSignInCode } from "../../worker/auth.ts";
import { claimCodeSlot, MAX_CODES_PER_DAY, MAX_CODES_PER_HOUR } from "../../worker/code-limit.ts";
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
  signIn,
  submitCode,
  wrongCode,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();

const HOUR = 60 * 60 * 1000;
const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())?.n;
const STRANGER = "stranger@example.com";
const INVALID = { status: 400, body: '{"error":"invalid_code"}' };

/** Status, body and every header except Date-like ones, so two responses can be compared. */
async function shape(res: Response) {
  const headers = [...res.headers]
    .filter(([name]) => !/^(date|age|expires)$/i.test(name))
    .sort(([a], [b]) => a.localeCompare(b));
  return { status: res.status, body: await res.text(), headers };
}

const insertRequests = (email: string, timestamps: number[]) =>
  env.DB.batch(
    timestamps.map((t) =>
      env.DB.prepare("INSERT INTO code_request (email, requested_at) VALUES (?, ?)").bind(email, t),
    ),
  );

describe("fix 1: every sign-in failure looks the same", () => {
  test("request a code then six wrong guesses: a listed and an unlisted address get byte-identical answers", async () => {
    const run = async (email: string) => {
      const out = [await shape(await requestCode(email))];
      // For the unlisted address no code exists; any guess is wrong. For the listed one, avoid the real code.
      const guess = email === LISTED ? wrongCode(plunk.lastCode()) : "7".repeat(CODE_LENGTH);
      for (let i = 0; i < 6; i++) out.push(await shape(await submitCode(email, guess)));
      return out;
    };
    const listed = await run(LISTED);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM "verification"'),
      env.DB.prepare("DELETE FROM code_request"),
    ]);
    const unlisted = await run(STRANGER);
    expect(unlisted).toEqual(listed);
    for (const failure of listed.slice(1)) {
      expect({ status: failure.status, body: failure.body }).toEqual(INVALID);
      expect(failure.headers.map(([n]) => n)).not.toContain("set-cookie");
      expect(failure.headers.map(([n]) => n)).not.toContain("x-retry-after");
    }
    expect(await count("session")).toBe(0);
  });

  test("an expired code on a listed address gives the same 400 as an unlisted address", async () => {
    await requestCode(LISTED);
    await env.DB.prepare("UPDATE verification SET expiresAt = ?")
      .bind(new Date(Date.now() - 1000).toISOString())
      .run();
    const expired = await shape(await submitCode(LISTED, plunk.lastCode()));
    const unlisted = await shape(await submitCode(STRANGER, "1".repeat(CODE_LENGTH)));
    expect({ status: expired.status, body: expired.body }).toEqual(INVALID);
    expect(expired).toEqual(unlisted);
  });

  test("a malformed sign-in body is the same uniform failure", async () => {
    for (const body of [{}, { email: LISTED }, { email: 5, otp: 1 }]) {
      const res = await call("/api/auth/sign-in/email-otp", { body });
      expect({ status: res.status, body: await res.text() }).toEqual(INVALID);
    }
  });

  test("the per-IP limit on the sign-in route answers 429 rate_limited", async () => {
    await requestCode(LISTED);
    const wrong = wrongCode(plunk.lastCode());
    const ip = "203.0.113.201";
    const results: Response[] = [];
    for (let i = 0; i < 12; i++) results.push(await submitCode(LISTED, wrong, { ip }));
    expect(results.slice(0, 10).map((r) => r.status)).toEqual(Array(10).fill(400));
    for (const limited of results.slice(10)) {
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: "rate_limited" });
      expect(limited.headers.getSetCookie()).toEqual([]);
      expect(limited.headers.get("x-retry-after")).toBeNull();
      expect(limited.headers.get("retry-after") ?? "1").toMatch(/^\d+$/);
    }
    expect(await count("session")).toBe(0);
  });
});

describe("fix 2: the guessing budget", () => {
  // The members' limits; an address that is only invited gets fewer (test/worker/invitation-codes.test.ts).
  beforeEach(async () => {
    await becomeMember();
  });

  test("the limits are exported: 5 an hour, 10 a day", () => {
    expect(MAX_CODES_PER_HOUR).toBe(5);
    expect(MAX_CODES_PER_DAY).toBe(10);
  });

  test("the sixth request in an hour sends nothing", async () => {
    for (let i = 0; i < 6; i++) await requestCode(LISTED);
    expect(plunk.calls).toHaveLength(MAX_CODES_PER_HOUR);
  });

  test("ten requests spread over the last 24 hours block the next one although the last hour is empty", async () => {
    const now = Date.now();
    await insertRequests(
      LISTED,
      Array.from({ length: MAX_CODES_PER_DAY }, (_, i) => now - (2 + i * 2) * HOUR),
    );
    await requestCode(LISTED);
    expect(plunk.calls).toEqual([]);
    expect(await count("code_request")).toBe(MAX_CODES_PER_DAY);
    expect(await count("verification")).toBe(0);
  });

  test("nine in the last 24 hours still leave room for one more", async () => {
    const now = Date.now();
    await insertRequests(
      LISTED,
      Array.from({ length: MAX_CODES_PER_DAY - 1 }, (_, i) => now - (2 + i * 2) * HOUR),
    );
    await requestCode(LISTED);
    expect(plunk.calls).toHaveLength(1);
  });

  test("rows older than 24 hours do not count and are pruned", async () => {
    const old = Date.now() - 25 * HOUR;
    await insertRequests(LISTED, Array(MAX_CODES_PER_DAY).fill(old));
    await requestCode(LISTED);
    expect(plunk.calls).toHaveLength(1);
    expect(await count("code_request")).toBe(1);
  });

  test("another address's rows do not count", async () => {
    await insertRequests("second@example.com", Array(MAX_CODES_PER_DAY).fill(Date.now() - HOUR));
    await requestCode(LISTED);
    expect(plunk.calls).toHaveLength(1);
  });

  test("twelve parallel requests still yield exactly five codes", async () => {
    await Promise.all(Array.from({ length: 12 }, () => requestCode(LISTED)));
    expect(plunk.calls).toHaveLength(MAX_CODES_PER_HOUR);
    expect(await count("code_request")).toBe(MAX_CODES_PER_HOUR);
  });

  test("claimCodeSlot itself: the hour and the day are both enforced with a chosen clock", async () => {
    const now = Date.now();
    for (let i = 0; i < MAX_CODES_PER_HOUR; i++) {
      expect(await claimCodeSlot(env.DB, LISTED, now)).toBe(true);
    }
    expect(await claimCodeSlot(env.DB, LISTED, now)).toBe(false);
    // Ninety minutes later the hour is free again; the daily cap now binds after five more.
    const later = now + 90 * 60 * 1000;
    for (let i = 0; i < MAX_CODES_PER_DAY - MAX_CODES_PER_HOUR; i++) {
      expect(await claimCodeSlot(env.DB, LISTED, later)).toBe(true);
    }
    expect(await claimCodeSlot(env.DB, LISTED, later)).toBe(false);
    // A day after the first batch, the first five have aged out.
    expect(await claimCodeSlot(env.DB, LISTED, now + 24 * HOUR + 1000)).toBe(true);
  });
});

describe("fix 3: delisting", () => {
  const OTHER = { ALLOWED_EMAILS: "someone-else@example.com" };

  test("a delisted existing user holding a pre-delisting code gets the uniform 400 and no session", async () => {
    // The user exists from an earlier sign-in; its session is gone.
    await signIn(plunk);
    await env.DB.prepare('DELETE FROM "session"').run();
    expect(await count("user")).toBe(1);
    await requestCode(LISTED);
    const code = plunk.lastCode();
    const res = await submitCode(LISTED, code, { env: OTHER });
    expect({ status: res.status, body: await res.text() }).toEqual(INVALID);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await count("session")).toBe(0);
  });

  test("two sessions for one user: delisting ends both, and re-listing does not revive the second", async () => {
    const first = await signIn(plunk);
    const second = await signIn(plunk);
    expect(await count("session")).toBe(2);
    const gone = await call("/api/session", { cookie: first, env: OTHER });
    expect(gone.status).toBe(401);
    expect(await count("session")).toBe(0);
    const relisted = await call("/api/session", { cookie: second });
    expect(relisted.status).toBe(401);
  });

  test("another user's sessions are not touched", async () => {
    const both = { ALLOWED_EMAILS: `${LISTED},second@example.com` };
    const mine = await signIn(plunk);
    // The second person joins by invitation, as every new member does.
    await inviteAsOperator(env.DB, "household", "second@example.com");
    await requestCode("second@example.com", { env: both });
    const other = cookieHeader(
      await submitCode("second@example.com", plunk.lastCode(), { env: both }),
    );
    expect(await count("session")).toBe(2);
    expect(
      (await call("/api/session", { cookie: mine, env: { ALLOWED_EMAILS: "second@example.com" } }))
        .status,
    ).toBe(401);
    expect(await count("session")).toBe(1);
    expect((await call("/api/session", { cookie: other, env: both })).status).toBe(200);
  });

  test("Better Auth's own get-session route is not exposed", async () => {
    const cookie = await signIn(plunk);
    for (const method of ["GET", "POST"]) {
      const res = await call("/api/auth/get-session", { method, cookie });
      expect(res.status, method).toBe(404);
    }
    // Directly against Better Auth it is switched off as well.
    const auth = createAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      origin: ORIGIN,
      allowedEmails: env.ALLOWED_EMAILS,
      membership: realMembership(),
      claimCodeSlot: async () => false,
      deliverCode: async () => {},
      waitUntil: () => {},
    });
    const direct = await auth.handler(
      new Request(`${ORIGIN}/api/auth/get-session`, {
        headers: { cookie, "cf-connecting-ip": "203.0.113.251" },
      }),
    );
    expect(direct.status).toBe(404);
  });
});

describe("fix 4: escaped paths", () => {
  const variants = [
    "/api/auth/sign%2Din/email-otp",
    "/api/auth/sign-in%2Femail-otp",
    "/api/auth/%73ign-in/email-otp",
    "/api/auth/email-otp/send%2Dverification%2Dotp",
    "/api/auth/sign-in/email-otp/",
    "/api/auth//sign-in/email-otp",
  ];

  test.each(variants)("%s is a 404 that never reaches Better Auth", async (path) => {
    const before = await count("rateLimit");
    const res = await call(path, { body: { email: LISTED, type: "sign-in", otp: "1" } });
    expect(res.status).toBe(404);
    expect(await count("rateLimit")).toBe(before);
    expect(await count("verification")).toBe(0);
    expect(plunk.calls).toEqual([]);
  });

  test("an escaped spelling of the auth prefix is not the auth prefix", async () => {
    const before = await count("rateLimit");
    const res = await call("/api/%61uth/sign-in/email-otp", {
      body: { email: LISTED, otp: "1" },
    });
    // Not literally /api/auth/, so it is an ordinary protected path: no session, no entry.
    expect([401, 404]).toContain(res.status);
    expect(await count("rateLimit")).toBe(before);
  });

  test("an escaped spelling of the admin prefix gets no CSRF exemption", async () => {
    const res = await call("/api/%61dmin/anything", { body: {}, origin: null });
    expect(res.status).toBe(403);
    const literal = await call("/api/admin/anything", { body: {}, origin: null });
    expect(literal.status).toBe(404);
  });

  test("an escaped spelling of a protected path still needs a session", async () => {
    for (const path of ["/api/%73ession", "/api/session%2F", "/%61pi/session"]) {
      const res = await call(path);
      expect([401, 404], path).toContain(res.status);
      expect(await res.text()).not.toContain("@");
    }
    const cookie = await signIn(plunk);
    expect((await call("/api/%73ession", { cookie })).status).toBe(200);
    expect((await call("/api/%73ession")).status).toBe(401);
  });
});

describe("fix 7: client-supplied profile fields", () => {
  test("name and image in the first sign-in body are not stored", async () => {
    await requestCode(LISTED);
    const res = await call("/api/auth/sign-in/email-otp", {
      body: {
        email: LISTED,
        otp: plunk.lastCode(),
        name: "Mallory <script>",
        image: "https://evil.example.net/x.png",
      },
    });
    expect(res.status).toBe(200);
    const user = await env.DB.prepare('SELECT name, image FROM "user"').first<{
      name: string;
      image: string | null;
    }>();
    expect(user).toEqual({ name: "", image: null });
  });
});

describe("fix 8: more behaviour", () => {
  test("30 parallel wrong guesses never yield a session; the attempt counter never passes five and five more exhaust the code", async () => {
    await requestCode(LISTED);
    const right = plunk.lastCode();
    const wrong = wrongCode(right);
    const results = await Promise.all(Array.from({ length: 30 }, () => submitCode(LISTED, wrong)));
    for (const res of results) {
      expect({ status: res.status, body: await res.text() }).toEqual(INVALID);
    }
    expect(await count("session")).toBe(0);
    // Better Auth consumes the stored code atomically: racers that lose are refused without
    // being compared (and without counting), so the counter is between 0 and 5, never more.
    const row = await env.DB.prepare("SELECT value FROM verification").first<{ value: string }>();
    if (row) expect(Number(row.value.split(":").at(-1))).toBeLessThanOrEqual(5);
    // Whatever the burst used, five further sequential wrong guesses exhaust the code for good.
    for (let i = 0; i < 5; i++) await submitCode(LISTED, wrong);
    const after = await submitCode(LISTED, right);
    expect({ status: after.status, body: await after.text() }).toEqual(INVALID);
    expect(await count("session")).toBe(0);
    expect(await count("user")).toBe(0);
  });

  test("15 parallel submissions of the correct code give exactly one 200 and one session", async () => {
    await requestCode(LISTED);
    const right = plunk.lastCode();
    const results = await Promise.all(Array.from({ length: 15 }, () => submitCode(LISTED, right)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 400)).toHaveLength(14);
    expect(await count("session")).toBe(1);
    expect(await count("user")).toBe(1);
  });

  test("a request with no cf-connecting-ip shares one rate-limit bucket (Better Auth cannot name a client)", async () => {
    const ok = await requestCode(STRANGER, { ip: null });
    expect(ok.status).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await requestCode(STRANGER, { ip: null })).status);
    // Never an error or a crash: it is limited, together with every other header-less request.
    expect(statuses.slice(0, 9).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(9).every((s) => s === 429)).toBe(true);
  });

  test("x-forwarded-for is ignored: it neither names the client nor escapes the limit", async () => {
    const ip = "203.0.113.202";
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await requestCode(STRANGER, {
        ip,
        headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(10)).toEqual([429, 429]);
    // And with no cf-connecting-ip, a spoofed x-forwarded-for does not buy a bucket of its own.
    const bare: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await requestCode(STRANGER, {
        ip: null,
        headers: { "x-forwarded-for": `198.51.100.${100 + i}` },
      });
      bare.push(res.status);
    }
    expect(bare.at(-1)).toBe(429);
  });

  test("the wrong HTTP method on each allowed auth path is a 404", async () => {
    for (const path of [
      "/api/auth/email-otp/send-verification-otp",
      "/api/auth/sign-in/email-otp",
      "/api/auth/sign-out",
    ]) {
      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const res = await call(path, { method });
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    }
    expect(await count("rateLimit")).toBe(0);
  });

  test("requireSession with a short or missing secret is a 401, never a pass", async () => {
    const cookie = await signIn(plunk);
    for (const secret of ["short", "", undefined]) {
      const res = await call("/api/session", { cookie, env: { BETTER_AUTH_SECRET: secret } });
      expect(res.status, String(secret)).toBe(401);
    }
    expect(await count("session")).toBe(1);
  });

  describe("when D1 fails", () => {
    beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    test("requireSession answers 500 internal and never lets the request through", async () => {
      const cookie = await signIn(plunk);
      const broken = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare" || prop === "batch" || prop === "exec") {
            return () => {
              throw new Error("D1 is down");
            };
          }
          return Reflect.get(target, prop);
        },
      });
      const res = await call("/api/anything", { cookie, env: { DB: broken } });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal" });
      const session = await call("/api/session", { cookie, env: { DB: broken } });
      expect(session.status).toBe(500);
      expect(await session.json()).toEqual({ error: "internal" });
    });
  });

  test("the send route answers a listed and an unlisted address with equal headers", async () => {
    const listed = await shape(await requestCode(LISTED));
    await env.DB.batch([
      env.DB.prepare('DELETE FROM "verification"'),
      env.DB.prepare("DELETE FROM code_request"),
    ]);
    const unlisted = await shape(await requestCode(STRANGER));
    expect(unlisted.headers).toEqual(listed.headers);
    expect(unlisted).toEqual(listed);
  });

  test("sendSignInCode and the counter are not reached for an unlisted address", async () => {
    const auth = createAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      origin: ORIGIN,
      allowedEmails: env.ALLOWED_EMAILS,
      membership: realMembership(),
      claimCodeSlot: (email) => claimCodeSlot(env.DB, email),
      deliverCode: async (email, code) => void (await sendSignInCode(env, email, code)),
      waitUntil: () => {},
    });
    expect(await issueSignInCode(auth, env.ALLOWED_EMAILS, STRANGER, realMembership())).toBeNull();
    expect(await count("code_request")).toBe(0);
    expect(plunk.calls).toEqual([]);
  });
});

describe("the sign-in success response", () => {
  test("carries the session cookie and never the session token in its body", async () => {
    await requestCode(LISTED);
    const res = await submitCode(LISTED, plunk.lastCode());
    expect(res.status).toBe(200);
    expect(cookieHeader(res)).not.toBe("");
    const body = await res.text();
    expect(body).toBe('{"ok":true}');
    const row = await env.DB.prepare("SELECT token FROM session").first<{ token: string }>();
    expect(row?.token.length).toBeGreaterThan(10);
    expect(body).not.toContain(row?.token ?? "missing");
  });
});

describe("a failed sign-in email is logged without anything private", () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.spyOn(console, "log").mockImplementation(capture);
  });
  afterEach(() => vi.restoreAllMocks());

  /** Better Auth with the given counter and sender; the request runs to the end of its background work. */
  async function request(deps: {
    claimCodeSlot: (email: string) => Promise<boolean>;
    deliverCode: (email: string, code: string) => Promise<void>;
  }) {
    const pending: Promise<unknown>[] = [];
    const auth = createAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      origin: ORIGIN,
      allowedEmails: env.ALLOWED_EMAILS,
      membership: realMembership(),
      ...deps,
      waitUntil: (p) => void pending.push(p),
    });
    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.77",
        },
        body: JSON.stringify({ email: LISTED, type: "sign-in" }),
      }),
    );
    await Promise.all(pending);
    return { status: res.status, body: await res.text() };
  }

  const failureLines = () => logged.filter((line) => line.includes("email.request_failed"));

  test("a counter that throws logs stage claim, sends nothing and the answer is unchanged", async () => {
    const normal = await request({
      claimCodeSlot: async () => true,
      deliverCode: async () => {},
    });
    const failed = await request({
      claimCodeSlot: async () => {
        throw new TypeError(`database down for ${LISTED}`);
      },
      deliverCode: async () => {
        throw new Error("must not be reached");
      },
    });
    expect(failed).toEqual(normal);
    const lines = failureLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      event: "email.request_failed",
      stage: "claim",
      error: "TypeError",
    });
    expect(logged.join("\n")).not.toContain(LISTED);
    expect(plunk.calls).toEqual([]);
  });

  test("a delivery that throws logs stage deliver without the address or the code", async () => {
    let issued = "";
    const normal = await request({
      claimCodeSlot: async () => true,
      deliverCode: async () => {},
    });
    const failed = await request({
      claimCodeSlot: async () => true,
      deliverCode: async (email, code) => {
        issued = code;
        throw new RangeError(`cannot send ${code} to ${email}`);
      },
    });
    expect(failed).toEqual(normal);
    expect(issued).toMatch(CODE_PATTERN);
    const lines = failureLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      event: "email.request_failed",
      stage: "deliver",
      error: "RangeError",
    });
    const text = logged.join("\n");
    expect(text).not.toContain(LISTED);
    expect(text).not.toContain(issued);
  });

  test("a sender that times out is logged once by the sender and not again here", async () => {
    plunk.mode = "timeout";
    const res = await requestCode(LISTED);
    expect(res.status).toBe(200);
    expect(failureLines()).toEqual([]);
    expect(logged.filter((line) => line.includes("email.send_failed"))).toHaveLength(1);
    const text = logged.join("\n");
    expect(text).not.toContain(LISTED);
    expect(text).not.toContain(plunk.lastCode());
  });
});
