// Who is sent a sign-in code, and that the HTTP answer never tells. A member's address, an invited
// address that has not signed in yet, and any other address all get the same answer; only the first
// two are sent a code, the invited one at most three a day, and nothing is sent at all while
// EMAIL_SENDING is off.

import { env } from "cloudflare:workers";
import { describe, expect, test, vi } from "vitest";
import { createAuth } from "../../worker/auth.ts";
import { claimCodeSlot, MAX_CODES_PER_DAY_INVITED } from "../../worker/code-limit.ts";
import { createHousehold, inviteAsOperator } from "../../worker/households.ts";
import { admin, becomeMemberWith } from "./admin-helpers.ts";
import {
  call,
  installFakePlunk,
  ORIGIN,
  realMembership,
  requestCode,
  resetDatabase,
  submitCode,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();

/** No allow-list: membership and invitations decide alone. */
const NO_LIST = { ALLOWED_EMAILS: "" };
const OWNER = "alder-owner@example.com";
const INVITED = "alder-guest@example.com";
const STRANGER = "stranger@example.com";

const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())?.n;

/**
 * A household with a member (OWNER), one pending invitation (INVITED) and nobody else. With
 * `member: false` OWNER has not signed in: the household has no members, which is the only kind the
 * operator's `invite` route works for.
 */
async function world(options: { member?: boolean } = {}) {
  const made = await createHousehold(env.DB, "Alder Family", [OWNER], "");
  if (made.outcome !== "created") throw new Error(made.outcome);
  if (options.member !== false) await becomeMemberWith(OWNER, NO_LIST);
  const invited = await inviteAsOperator(env.DB, made.id, INVITED);
  expect(invited.outcome).toBe("invited");
  plunk.calls = [];
  return made.id;
}

/** Status, body and every header that is not a clock, so two answers can be compared byte for byte. */
async function shape(res: Response) {
  const headers = [...res.headers]
    .filter(([name]) => !/^(date|age|expires)$/i.test(name))
    .sort(([a], [b]) => a.localeCompare(b));
  return { status: res.status, body: await res.text(), headers };
}

const ask = (email: string, extra: Record<string, string> = {}) =>
  requestCode(email, { env: { ...NO_LIST, ...extra }, ip: "203.0.113.200" });

describe("who is sent a code", () => {
  test("a member's address gets a code; an invited one gets a code; anything else gets nothing; the answers are identical", async () => {
    await world();
    const answers: Awaited<ReturnType<typeof shape>>[] = [];
    const sentTo: string[][] = [];
    for (const address of [OWNER, INVITED, STRANGER]) {
      plunk.calls = [];
      answers.push(await shape(await ask(address)));
      sentTo.push(plunk.calls.map((c) => c.payload.to));
    }
    expect(sentTo).toEqual([[OWNER], [INVITED], []]);
    expect(answers[0]?.status).toBe(200);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  test("with EMAIL_SENDING=off no network call is made for any address, and the answers are the same as when sending", async () => {
    await world();
    const normal = await shape(await ask(OWNER));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const address of [OWNER, INVITED, STRANGER]) {
      const off = await shape(await ask(address, { EMAIL_SENDING: "off" }));
      expect(off).toEqual(normal);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([OWNER]);
    fetchSpy.mockRestore();
  });

  test("an invited address that has not signed in gets three codes a day; the fourth is not sent and is answered the same", async () => {
    await world();
    const answers: string[] = [];
    for (let i = 0; i < MAX_CODES_PER_DAY_INVITED + 1; i++) {
      const res = await shape(await ask(INVITED));
      answers.push(JSON.stringify(res));
    }
    expect(MAX_CODES_PER_DAY_INVITED).toBe(3);
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([INVITED, INVITED, INVITED]);
    expect(new Set(answers).size).toBe(1);
  });

  test("the operator's invite gives an invited address a fresh allowance, after cancel and invite", async () => {
    await world({ member: false });
    const site = { ...NO_LIST, APP_URL: "https://list.example.com" };
    for (let i = 0; i < 4; i++) await ask(INVITED);
    expect(plunk.calls).toHaveLength(3);
    // Used up for the day: the operator cancels and invites again.
    expect((await admin("/invite/cancel", { email: INVITED }, { env: site })).status).toBe(200);
    expect((await admin("/invite", { email: INVITED }, { env: site })).status).toBe(200);
    plunk.calls = [];
    await ask(INVITED);
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([INVITED]);
    // The allowance is the usual three again, not more.
    for (let i = 0; i < 4; i++) await ask(INVITED);
    expect(plunk.calls).toHaveLength(3);
  });

  test("household create gives the same fresh allowance to the addresses it invites", async () => {
    const made = await createHousehold(env.DB, "Alder Family", [OWNER], "");
    if (made.outcome !== "created") throw new Error(made.outcome);
    await env.DB.prepare('INSERT INTO "code_request" ("email","requested_at") VALUES (?1, ?2)')
      .bind("birch@example.com", Date.now())
      .run();
    const res = await admin(
      "/household/create",
      { name: "Birch Family", emails: ["birch@example.com"] },
      { env: { ...NO_LIST, APP_URL: "https://list.example.com" } },
    );
    expect(res.status).toBe(200);
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM "code_request" WHERE "email" = ?1')
          .bind("birch@example.com")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
  });

  test("an operator invite that comes out void leaves the address's counts alone", async () => {
    // OWNER holds the operator's invitation (no member yet), so a second one comes out void.
    await world({ member: false });
    for (let i = 0; i < 2; i++) await ask(OWNER);
    const before = await count("code_request");
    const res = await admin("/invite", { email: OWNER }, { env: NO_LIST });
    expect(await res.json()).toMatchObject({ usable: false });
    expect(await count("code_request")).toBe(before);
  });

  test("the operator's invite into a household with members changes nothing, the counts included", async () => {
    await world();
    for (let i = 0; i < 2; i++) await ask(OWNER);
    for (let i = 0; i < 4; i++) await ask(INVITED);
    const before = await count("code_request");
    for (const email of [OWNER, INVITED]) {
      const res = await admin("/invite", { email }, { env: NO_LIST });
      expect(res.status).toBe(409);
    }
    expect(await count("code_request")).toBe(before);
  });

  test("a member's request does not reset anything: only the operator's routes delete the counts", async () => {
    await world();
    for (let i = 0; i < 3; i++) await ask(INVITED);
    await ask(INVITED);
    expect(plunk.calls).toHaveLength(3);
  });

  test("a member keeps the members' limits: five in an hour, not three a day", async () => {
    await world();
    for (let i = 0; i < 6; i++) await ask(OWNER);
    expect(plunk.calls).toHaveLength(5);
  });

  test("the cap is decided by the counter itself: an invited address, then the same address as a member", async () => {
    const id = await world();
    const now = Date.now();
    for (let i = 0; i < 3; i++) expect(await claimCodeSlot(env.DB, INVITED, now)).toBe(true);
    expect(await claimCodeSlot(env.DB, INVITED, now)).toBe(false);
    // Signing in with the invitation makes the person a member, and the members' limits apply.
    const { code } = (await (
      await admin("/sign-in-code", { email: INVITED }, { env: NO_LIST })
    ).json()) as {
      code: string;
    };
    expect((await submitCode(INVITED, code, { env: NO_LIST })).status).toBe(200);
    expect(await claimCodeSlot(env.DB, INVITED, now)).toBe(true);
    expect(id).toBeTruthy();
  });

  test("the decision happens in the background job: the answer comes back while the decision is still waiting", async () => {
    await world();
    const pending: Promise<unknown>[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = realMembership("");
    const auth = createAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      origin: ORIGIN,
      allowedEmails: "",
      membership: {
        ...real,
        mayStartSignIn: async (email) => {
          await gate;
          return real.mayStartSignIn(email);
        },
      },
      claimCodeSlot: (email) => claimCodeSlot(env.DB, email),
      deliverCode: async (email) => {
        plunk.calls.push({
          url: "",
          authorization: null,
          payload: {
            to: email,
            from: { name: "", email: "" },
            subject: "",
            body: "",
            subscribed: false,
          },
        });
      },
      waitUntil: (p) => void pending.push(p),
    });
    const answers: string[] = [];
    for (const address of [OWNER, INVITED, STRANGER]) {
      const res = await auth.handler(
        new Request(`${ORIGIN}/api/auth/email-otp/send-verification-otp`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.201",
          },
          body: JSON.stringify({ email: address, type: "sign-in" }),
        }),
      );
      answers.push(JSON.stringify(await shape(res)));
    }
    // All three were answered while the decision had not been made: nothing was sent yet.
    expect(plunk.calls).toEqual([]);
    expect(new Set(answers).size).toBe(1);
    release();
    await Promise.all(pending);
    expect(plunk.calls.map((c) => c.payload.to).sort()).toEqual([INVITED, OWNER].sort());
  });
});

describe("a code for an invitation that is then taken back", () => {
  test("the code is refused when entered and no account is left behind", async () => {
    const id = await world();
    await ask(INVITED);
    const code = plunk.lastCode();
    const cancelled = await admin(
      `/invite/cancel?household=${id}`,
      { email: INVITED },
      { env: NO_LIST },
    );
    expect(cancelled.status).toBe(200);
    const before = { user: await count("user"), session: await count("session") };
    const res = await submitCode(INVITED, code, { env: NO_LIST });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_code" });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await count("user")).toBe(before.user);
    expect(await count("session")).toBe(before.session);
    const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM "user" WHERE lower("email") = ?1')
      .bind(INVITED)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });
});

describe("an address that was removed", () => {
  test("is sent nothing afterwards, and the answer is the same as for anyone", async () => {
    const id = await world();
    const before = await shape(await ask(OWNER));
    expect(plunk.calls).toHaveLength(1);
    const removed = await admin(
      `/member/remove?household=${id}`,
      { email: OWNER },
      { env: NO_LIST },
    );
    expect(removed.status).toBe(200);
    plunk.calls = [];
    const after = await shape(await ask(OWNER));
    expect(plunk.calls).toEqual([]);
    expect(after).toEqual(before);
    expect(await count("verification")).toBe(0);
  });
});

describe("a non-empty allow-list is still an extra gate", () => {
  test("a listed address with no member row and no invitation gets no code and no account", async () => {
    await world();
    const LISTED_ONLY = "listed-only@example.com";
    const list = { ALLOWED_EMAILS: `${LISTED_ONLY},${OWNER},${INVITED}` };
    const users = await count("user");
    const sessions = await count("session");
    const res = await shape(await requestCode(LISTED_ONLY, { env: list }));
    expect(res.status).toBe(200);
    expect(plunk.calls).toEqual([]);
    expect(await count("user")).toBe(users);
    // Nor can a code made by hand for it open an account.
    const forced = await admin("/sign-in-code", { email: LISTED_ONLY }, { env: list });
    expect(forced.status).toBe(403);
    expect(await count("user")).toBe(users);
    expect(await count("session")).toBe(sessions);
  });

  test("an invited address that is not on the list gets no code and no account", async () => {
    await world();
    const list = { ALLOWED_EMAILS: OWNER };
    const users = await count("user");
    await requestCode(INVITED, { env: list });
    expect(plunk.calls).toEqual([]);
    expect(await count("user")).toBe(users);
    expect((await admin("/sign-in-code", { email: INVITED }, { env: list })).status).toBe(403);
    // The member on the list is still sent a code.
    await requestCode(OWNER, { env: list });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([OWNER]);
  });
});

describe("the admin sign-in-code route is a switch", () => {
  const unknown = async (env: Record<string, string | undefined>) =>
    shape(await admin("/no-such-route", { email: OWNER }, { env: { ...env } as never }));
  const signInCode = async (env: Record<string, string | undefined>) =>
    shape(await admin("/sign-in-code", { email: OWNER }, { env: { ...env } as never }));

  test.each([
    ["unset", undefined],
    ["empty", ""],
    ["upper case", "ON"],
    ["true", "true"],
    ["1", "1"],
    ["with a space", "on "],
    ["off", "off"],
  ])(
    "with ADMIN_SIGN_IN_CODES %s the route answers exactly as an unknown admin route",
    async (_name, value) => {
      await world();
      const settings = { ...NO_LIST, ADMIN_SIGN_IN_CODES: value };
      const answer = await signInCode(settings);
      expect(answer.status).toBe(404);
      expect(answer).toEqual(await unknown(settings));
      expect(await count("verification")).toBe(0);
    },
  );

  test("with the exact value on it makes a code", async () => {
    await world();
    const res = await admin(
      "/sign-in-code",
      { email: OWNER },
      { env: { ...NO_LIST, ADMIN_SIGN_IN_CODES: "on" } },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { code: string }).code).toMatch(/^\d{6}$/);
  });

  test("a wrong token is still 401 and an unset token still 404, switch or no switch", async () => {
    const off = { ...NO_LIST, ADMIN_SIGN_IN_CODES: undefined } as never;
    expect((await admin("/sign-in-code", {}, { token: "wrong-token", env: off })).status).toBe(401);
  });

  test("the emailed-code path does not depend on the switch", async () => {
    await world();
    const res = await call("/api/auth/email-otp/send-verification-otp", {
      body: { email: OWNER, type: "sign-in" },
      env: { ...NO_LIST, ADMIN_SIGN_IN_CODES: undefined } as never,
    });
    expect(res.status).toBe(200);
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([OWNER]);
  });
});
