// worker/join-routes.ts: POST /api/join/check and POST /api/join, through the real Worker. The exact
// answers, what a redemption makes and claims, what it must not reveal, the race for the last uses,
// and (the point of it all) that a person who redeemed a link can request a code, sign in with the
// ordinary routes and ends up the OWNER of a household with the name they gave.

import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { hashKey } from "../../worker/connector-keys.ts";
import { createHousehold, inviteAsMember } from "../../worker/households.ts";
import { LINK_MAX_USES, LINK_TTL_MS, makeLink, revokeLink } from "../../worker/invite-links.ts";
import { becomeMemberWith } from "./admin-helpers.ts";
import {
  call,
  cookieHeader,
  installFakePlunk,
  requestCode,
  resetDatabase,
  resetHousehold,
  submitCode,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const db = env.DB;
const NO_LIST = { ALLOWED_EMAILS: "" };
const PERSON = "willow-person@example.com";
const NAME = "Willow Family";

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
const joinLogs = () =>
  logs
    .filter((l) => l.includes('"join_link"'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** A DB whose `prepare` hides or breaks the statements the matcher picks; everything else is real. */
function proxyDb(hide: (sql: string) => "empty" | "throw" | null) {
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          const action = hide(sql);
          if (action === "throw") throw new Error("forced failure");
          return action === "empty"
            ? { bind: () => ({ first: async () => null }) }
            : target.prepare(sql);
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
const RELEASE_SQL = '"uses" = "uses" - 1';
const BROKEN_HOUSEHOLD = {
  getByName: () => ({ adminInit: async () => ({ ok: false, error: "internal" }) }),
};

const check = (token: unknown, settings: Record<string, unknown> = NO_LIST) =>
  call("/api/join/check", { body: { token }, env: settings });
const join = (body: unknown, settings: Record<string, unknown> = NO_LIST) =>
  call("/api/join", { body, env: settings });

const count = async (sql: string, ...binds: unknown[]) =>
  (
    await db
      .prepare(sql)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n;
const usesOf = async (id: string) =>
  (
    await db
      .prepare('SELECT "uses" FROM "invite_link" WHERE "id" = ?1')
      .bind(id)
      .first<{ uses: number }>()
  )?.uses;
const households = () => count('SELECT COUNT(*) AS n FROM "household"');
const invitesOf = (address: string) =>
  count('SELECT COUNT(*) AS n FROM "invite" WHERE "email" = ?1', address);

const OK = { ok: true };
const INVALID_LINK = { error: "invalid_link" };

async function expectAnswer(res: Response, status: number, body: unknown) {
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual(body);
  expect(res.headers.get("cache-control")).toBe("no-store");
}

describe("POST /api/join/check", () => {
  test("a usable link is ok", async () => {
    const link = await makeLink(db);
    await expectAnswer(await check(link.token), 200, OK);
  });

  test("unknown, expired, revoked and used-up links all give the same 404", async () => {
    const expired = await makeLink(db, Date.now() - LINK_TTL_MS - 1000);
    const revoked = await makeLink(db);
    await revokeLink(db, revoked.id);
    const full = await makeLink(db);
    await db
      .prepare('UPDATE "invite_link" SET "uses" = "max_uses" WHERE "id" = ?1')
      .bind(full.id)
      .run();
    for (const token of ["unknown-token", expired.token, revoked.token, full.token]) {
      await expectAnswer(await check(token), 404, INVALID_LINK);
    }
  });

  test("a link whose expiry time has just been reached is expired", async () => {
    const link = await makeLink(db);
    await db
      .prepare('UPDATE "invite_link" SET "expires_at" = ?2 WHERE "id" = ?1')
      .bind(link.id, Date.now())
      .run();
    await expectAnswer(await check(link.token), 404, INVALID_LINK);
  });

  test("malformed bodies and tokens give the same 404", async () => {
    const link = await makeLink(db);
    for (const token of [undefined, null, 5, true, {}, [link.token], "", "x".repeat(129)]) {
      await expectAnswer(await check(token), 404, INVALID_LINK);
    }
    for (const rawBody of ["", "not json", "[]", "null", '"text"', "{", '{"token":'] as const) {
      const res = await call("/api/join/check", {
        rawBody,
        headers: { "content-type": "application/json" },
        env: NO_LIST,
      });
      await expectAnswer(res, 404, INVALID_LINK);
    }
    const huge = await call("/api/join/check", {
      body: { token: link.token, pad: "x".repeat(5000) },
      env: NO_LIST,
    });
    await expectAnswer(huge, 404, INVALID_LINK);
  });

  test("it needs this app's Origin and a JSON body, like every other state-changing route", async () => {
    const link = await makeLink(db);
    const wrongOrigin = await call("/api/join/check", {
      body: { token: link.token },
      origin: "https://elsewhere.example.com",
    });
    expect(wrongOrigin.status).toBe(403);
    const form = await call("/api/join/check", {
      rawBody: `token=${link.token}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(form.status).toBe(403);
  });

  test("it makes nothing and claims nothing", async () => {
    const link = await makeLink(db);
    await check(link.token);
    expect(await usesOf(link.id)).toBe(0);
    expect(await households()).toBe(0);
    expect(joinLogs()).toEqual([]);
  });
});

describe("POST /api/join: what it answers", () => {
  test("success: 200 ok, one household with a waiting owner invitation for the address, one use taken", async () => {
    const link = await makeLink(db);
    await expectAnswer(await join({ token: link.token, email: PERSON, name: NAME }), 200, OK);
    expect(await households()).toBe(1);
    const row = await db
      .prepare(
        'SELECT "role", "link_id", "invited_by", "void", "used_at" FROM "invite" WHERE "email" = ?1',
      )
      .bind(PERSON)
      .first();
    expect(row).toEqual({
      role: "owner",
      link_id: link.id,
      invited_by: null,
      void: 0,
      used_at: null,
    });
    expect(await usesOf(link.id)).toBe(1);
    // No invitation email: the person asks for their own sign-in code next.
    expect(plunk.calls).toEqual([]);
  });

  test("the address is normalised and the name is cleaned, as the operator's are", async () => {
    const link = await makeLink(db);
    await join({
      token: link.token,
      email: `  ${PERSON.toUpperCase()} `,
      name: "  Willow   Family ",
    });
    expect(await invitesOf(PERSON)).toBe(1);
    expect(
      (await db.prepare('SELECT "name" FROM "household"').first<{ name: string }>())?.name,
    ).toBe(NAME);
  });

  test("the first answer for a bad link wins over a bad address or name", async () => {
    await expectAnswer(await join({ token: "nope", email: "bad", name: "" }), 404, INVALID_LINK);
    const empty = await call("/api/join", {
      method: "POST",
      rawBody: "",
      headers: { "content-type": "application/json" },
      env: NO_LIST,
    });
    await expectAnswer(empty, 404, INVALID_LINK);
    for (const body of [null, 5, "x"]) {
      await expectAnswer(await join(body), 404, INVALID_LINK);
    }
    const link = await makeLink(db);
    await db
      .prepare('UPDATE "invite_link" SET "expires_at" = 1 WHERE "id" = ?1')
      .bind(link.id)
      .run();
    await expectAnswer(
      await join({ token: link.token, email: PERSON, name: NAME }),
      404,
      INVALID_LINK,
    );
    expect(await households()).toBe(0);
  });

  test("a bad address is 400 invalid_address; a bad name is 400 invalid_name; nothing is made or claimed", async () => {
    const link = await makeLink(db);
    const badAddresses = [
      undefined,
      null,
      5,
      ["a@example.com"],
      "",
      "no-at",
      "a b@example.com",
      "a@b",
      "ünï@example.com",
      `${"a".repeat(250)}@example.com`,
    ];
    for (const email of badAddresses) {
      await expectAnswer(await join({ token: link.token, email, name: NAME }), 400, {
        error: "invalid_address",
      });
    }
    const badNames = [
      undefined,
      null,
      5,
      ["x"],
      "",
      "   ",
      "<b>x</b>",
      "a".repeat(41),
      "x".repeat(201),
      "a\u0000b!",
    ];
    for (const name of badNames) {
      await expectAnswer(await join({ token: link.token, email: PERSON, name }), 400, {
        error: "invalid_name",
      });
    }
    // An address is judged before the name when both are bad.
    await expectAnswer(await join({ token: link.token, email: "bad", name: "" }), 400, {
      error: "invalid_address",
    });
    expect(await usesOf(link.id)).toBe(0);
    expect(await households()).toBe(0);
    expect(joinLogs()).toEqual([]);
  });

  test("a bad address or name is refused the same whether or not the link is about to run out", async () => {
    // Input errors depend only on the input: a fresh link and a link with one use left answer alike.
    const fresh = await makeLink(db);
    const last = await makeLink(db);
    await db.prepare('UPDATE "invite_link" SET "uses" = 9 WHERE "id" = ?1').bind(last.id).run();
    for (const link of [fresh, last]) {
      await expectAnswer(await join({ token: link.token, email: "bad", name: NAME }), 400, {
        error: "invalid_address",
      });
    }
  });

  test("the answer is the same JSON for a made household and for every do-nothing case", async () => {
    const link = await makeLink(db);
    const made = await join({ token: link.token, email: PERSON, name: NAME });
    const nothing = await join({ token: link.token, email: PERSON, name: NAME });
    expect(await made.text()).toBe(await nothing.text());
    expect(made.status).toBe(nothing.status);
  });
});

describe("POST /api/join: addresses that must make nothing", () => {
  async function expectNothingMade(address: string, settings: Record<string, unknown> = NO_LIST) {
    const link = await makeLink(db);
    const before = {
      households: await households(),
      invites: await count('SELECT COUNT(*) AS n FROM "invite"'),
    };
    const res = await join({ token: link.token, email: address, name: NAME }, settings);
    await expectAnswer(res, 200, OK);
    expect(await usesOf(link.id)).toBe(0);
    expect(await households()).toBe(before.households);
    expect(await count('SELECT COUNT(*) AS n FROM "invite"')).toBe(before.invites);
    expect(plunk.calls).toEqual([]);
    expect(joinLogs().at(-1)).toEqual({ event: "join_link", created: 0 });
  }

  test("an address the allow-list does not permit", async () => {
    // A household exists already, so the first-household step has nothing left to do.
    await createHousehold(db, "Maple Family", ["maple-owner@example.com"], "");
    await expectNothingMade(PERSON, { ALLOWED_EMAILS: "someone-else@example.com" });
    expect(await invitesOf(PERSON)).toBe(0);
  });

  test("an address that is already a member", async () => {
    await createHousehold(db, "Maple Family", [PERSON], "");
    await becomeMemberWith(PERSON, NO_LIST);
    await expectNothingMade(PERSON);
  });

  test("an address with a waiting operator-made invitation", async () => {
    await createHousehold(db, "Maple Family", [PERSON], "");
    await expectNothingMade(PERSON);
  });

  test("an address with a waiting invitation made through another link", async () => {
    const other = await makeLink(db);
    await join({ token: other.token, email: PERSON, name: "Maple Family" });
    expect(await usesOf(other.id)).toBe(1);
    await expectNothingMade(PERSON);
    expect(await usesOf(other.id)).toBe(1);
  });

  test("a link holder cannot cancel a member's waiting invitation, and it still works afterwards", async () => {
    const owner = "maple-owner@example.com";
    const hid = (await createHousehold(db, "Maple Family", [owner], "")) as { id: string };
    await becomeMemberWith(owner, NO_LIST);
    const user = await db
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?1')
      .bind(owner)
      .first<{ id: string }>();
    const made = await inviteAsMember(db, hid.id, PERSON, user?.id ?? "");
    expect(made.outcome).toBe("invited");
    await expectNothingMade(PERSON);
    const waiting = await db
      .prepare(
        'SELECT "household_id", "cancelled_at", "invited_by" FROM "invite" WHERE "email" = ?1',
      )
      .bind(PERSON)
      .first();
    expect(waiting).toEqual({ household_id: hid.id, cancelled_at: null, invited_by: user?.id });
    // The invited person signs in the normal way and joins the member's household.
    await requestCode(PERSON, { env: NO_LIST });
    const signedIn = await submitCode(PERSON, plunk.lastCode(), { env: NO_LIST });
    expect(signedIn.status).toBe(200);
    const row = await db
      .prepare(
        'SELECT "household_id", "role" FROM "member" m JOIN "user" u ON u."id" = m."user_id" WHERE u."email" = ?1',
      )
      .bind(PERSON)
      .first();
    expect(row).toEqual({ household_id: hid.id, role: "member" });
  });

  test("the second redemption by the same address, while its invitation waits, makes nothing", async () => {
    const link = await makeLink(db);
    await join({ token: link.token, email: PERSON, name: NAME });
    const again = await join({ token: link.token, email: PERSON, name: "Another Family" });
    await expectAnswer(again, 200, OK);
    expect(await usesOf(link.id)).toBe(1);
    expect(await households()).toBe(1);
    expect(await invitesOf(PERSON)).toBe(1);
  });

  test("an invitation that has expired no longer blocks the address", async () => {
    await createHousehold(db, "Maple Family", [PERSON], "", Date.now() - 8 * 24 * 3600 * 1000);
    const link = await makeLink(db);
    await expectAnswer(await join({ token: link.token, email: PERSON, name: NAME }), 200, OK);
    expect(await usesOf(link.id)).toBe(1);
    expect(await households()).toBe(2);
  });
});

describe("POST /api/join: the uses of a link", () => {
  test("twelve people at once on a fresh link: exactly ten households, uses ten, two refused", async () => {
    const link = await makeLink(db);
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        join({ token: link.token, email: `p${n}-person@example.com`, name: `Family ${n}` }),
      ),
    );
    const statuses = answers.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(LINK_MAX_USES);
    expect(statuses.filter((s) => s === 404)).toHaveLength(2);
    for (const res of answers) {
      expect(await res.json()).toEqual(res.status === 200 ? OK : INVALID_LINK);
    }
    expect(await usesOf(link.id)).toBe(10);
    expect(await households()).toBe(10);
    expect(await count('SELECT COUNT(*) AS n FROM "invite" WHERE "link_id" = ?1', link.id)).toBe(
      10,
    );
    expect(joinLogs().filter((l) => l.created === 1)).toHaveLength(10);
    // The link is used up: the check says so, in the one way it says everything.
    await expectAnswer(await check(link.token), 404, INVALID_LINK);
  });

  test("a link with one use left makes one household and then is used up", async () => {
    const link = await makeLink(db);
    await db.prepare('UPDATE "invite_link" SET "uses" = 9 WHERE "id" = ?1').bind(link.id).run();
    await expectAnswer(await join({ token: link.token, email: PERSON, name: NAME }), 200, OK);
    await expectAnswer(
      await join({ token: link.token, email: "second-person@example.com", name: NAME }),
      404,
      INVALID_LINK,
    );
    expect(await usesOf(link.id)).toBe(10);
  });

  test("a revoked link makes nothing, and a household it already made stays", async () => {
    const link = await makeLink(db);
    await join({ token: link.token, email: PERSON, name: NAME });
    await revokeLink(db, link.id);
    await expectAnswer(
      await join({ token: link.token, email: "second-person@example.com", name: NAME }),
      404,
      INVALID_LINK,
    );
    expect(await households()).toBe(1);
    // The person who already entered their address can still finish signing in.
    await requestCode(PERSON, { env: NO_LIST });
    expect((await submitCode(PERSON, plunk.lastCode(), { env: NO_LIST })).status).toBe(200);
  });

  test("a household that cannot be made gives the use back and answers 500 internal", async () => {
    const link = await makeLink(db);
    const broken = {
      ...NO_LIST,
      HOUSEHOLD: {
        getByName: () => ({ adminInit: async () => ({ ok: false, error: "internal" }) }),
      },
    };
    const res = await join({ token: link.token, email: PERSON, name: NAME }, broken);
    await expectAnswer(res, 500, { error: "internal" });
    expect(await usesOf(link.id)).toBe(0);
    expect(await households()).toBe(0);
    expect(await invitesOf(PERSON)).toBe(0);
    expect(joinLogs().at(-1)).toEqual({ event: "join_link", created: 0 });
    // Nothing leaked into the answer or the log, and the next try works.
    expect(logs.join("\n")).not.toContain(PERSON);
    await expectAnswer(await join({ token: link.token, email: PERSON, name: NAME }), 200, OK);
    expect(await usesOf(link.id)).toBe(1);
  });

  test("a throw from the household object also gives the use back, with the same fixed answer", async () => {
    const link = await makeLink(db);
    const broken = {
      ...NO_LIST,
      HOUSEHOLD: {
        getByName: () => ({
          adminInit: async () => {
            throw new Error(`boom for ${PERSON}`);
          },
        }),
      },
    };
    const res = await join({ token: link.token, email: PERSON, name: NAME }, broken);
    await expectAnswer(res, 500, { error: "internal" });
    expect(await usesOf(link.id)).toBe(0);
    expect(await households()).toBe(0);
  });

  test("an owner who became unusable in a race answers 200 ok with nothing made and the use given back", async () => {
    // The address gets a waiting invitation between the route's look and the create: forced by
    // hiding that invitation from the route's own look only.
    const link = await makeLink(db);
    await createHousehold(db, "Maple Family", [PERSON], "");
    const blind = new Proxy(db, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) =>
            sql.includes('SELECT 1 AS found FROM "invite"')
              ? { bind: () => ({ first: async () => null }) }
              : target.prepare(sql);
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const res = await join(
      { token: link.token, email: PERSON, name: NAME },
      { ...NO_LIST, DB: blind },
    );
    await expectAnswer(res, 200, OK);
    expect(await usesOf(link.id)).toBe(0);
    expect(await households()).toBe(1);
    expect(await invitesOf(PERSON)).toBe(1);
    expect(joinLogs().at(-1)).toEqual({ event: "join_link", created: 0 });
  });
});

describe("POST /api/join: a link never cancels a member's invitation, even in a race", () => {
  test("a member invites the address between the look and the create: nothing is made, the member's invitation survives and still signs the person in", async () => {
    const owner = "maple-owner@example.com";
    const hid = (await createHousehold(db, "Maple Family", [owner], "")) as { id: string };
    await becomeMemberWith(owner, NO_LIST);
    const user = await db
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?1')
      .bind(owner)
      .first<{ id: string }>();
    expect((await inviteAsMember(db, hid.id, PERSON, user?.id ?? "")).outcome).toBe("invited");
    const link = await makeLink(db);
    // The route's own look at waiting invitations finds nothing (as if the member invited a moment
    // after it): the create then meets the member's usable invitation.
    const blind = proxyDb((sql) =>
      sql.includes('SELECT 1 AS found FROM "invite"') ? "empty" : null,
    );
    const res = await join(
      { token: link.token, email: PERSON, name: NAME },
      { ...NO_LIST, DB: blind },
    );
    await expectAnswer(res, 200, OK);
    expect(await usesOf(link.id)).toBe(0);
    expect(await households()).toBe(1);
    expect(await invitesOf(PERSON)).toBe(1);
    expect(
      await db
        .prepare(
          'SELECT "household_id", "cancelled_at", "void", "used_at", "invited_by", "link_id" FROM "invite" WHERE "email" = ?1',
        )
        .bind(PERSON)
        .first(),
    ).toEqual({
      household_id: hid.id,
      cancelled_at: null,
      void: 0,
      used_at: null,
      invited_by: user?.id,
      link_id: null,
    });
    expect(joinLogs().at(-1)).toEqual({ event: "join_link", created: 0 });
    // The invited person signs in the normal way and joins the member's household.
    await requestCode(PERSON, { env: NO_LIST });
    expect((await submitCode(PERSON, plunk.lastCode(), { env: NO_LIST })).status).toBe(200);
    expect(
      await db
        .prepare(
          'SELECT "household_id", "role" FROM "member" m JOIN "user" u ON u."id" = m."user_id" WHERE u."email" = ?1',
        )
        .bind(PERSON)
        .first(),
    ).toEqual({ household_id: hid.id, role: "member" });
  });
});

describe("POST /api/join: what happens to the use", () => {
  test("rollback_failed keeps the use taken; internal gives it back", async () => {
    const link = await makeLink(db);
    // The household object cannot be made ready and the rows cannot be taken back.
    const stuck = proxyDb((sql) =>
      sql.includes('DELETE FROM "household" WHERE') ? "throw" : null,
    );
    const res = await join(
      { token: link.token, email: PERSON, name: NAME },
      { ...NO_LIST, DB: stuck, HOUSEHOLD: BROKEN_HOUSEHOLD },
    );
    await expectAnswer(res, 500, { error: "internal" });
    expect(await usesOf(link.id)).toBe(1);
    expect(joinLogs().at(-1)).toEqual({ event: "join_link", created: 0 });
    // The same failure with a rollback that works gives the use back.
    const other = await makeLink(db);
    const again = await join(
      { token: other.token, email: "second-person@example.com", name: NAME },
      { ...NO_LIST, HOUSEHOLD: BROKEN_HOUSEHOLD },
    );
    await expectAnswer(again, 500, { error: "internal" });
    expect(await usesOf(other.id)).toBe(0);
  });

  test("a release that throws still gives the fixed 500 answer and writes the log line", async () => {
    const link = await makeLink(db);
    const failing = proxyDb((sql) => (sql.includes(RELEASE_SQL) ? "throw" : null));
    const res = await join(
      { token: link.token, email: PERSON, name: NAME },
      { ...NO_LIST, DB: failing, HOUSEHOLD: BROKEN_HOUSEHOLD },
    );
    await expectAnswer(res, 500, { error: "internal" });
    expect(joinLogs()).toEqual([{ event: "join_link", created: 0 }]);
    expect(await usesOf(link.id)).toBe(1);
  });

  test("a release that throws after a refused owner still answers 200 ok and logs", async () => {
    const link = await makeLink(db);
    await createHousehold(db, "Maple Family", [PERSON], "");
    const failing = proxyDb((sql) => {
      if (sql.includes('SELECT 1 AS found FROM "invite"')) return "empty";
      return sql.includes(RELEASE_SQL) ? "throw" : null;
    });
    const res = await join(
      { token: link.token, email: PERSON, name: NAME },
      { ...NO_LIST, DB: failing },
    );
    await expectAnswer(res, 200, OK);
    expect(joinLogs()).toEqual([{ event: "join_link", created: 0 }]);
  });
});

describe("POST /api/join: logs", () => {
  test("one line per request that reached the address check, with a count and the household, and never the address, name or token", async () => {
    const link = await makeLink(db);
    await join({ token: link.token, email: PERSON, name: NAME });
    await join({ token: link.token, email: PERSON, name: NAME });
    await join({ token: link.token, email: "bad", name: NAME });
    await join({ token: "nope", email: PERSON, name: NAME });
    const lines = joinLogs();
    const hid = (await db.prepare('SELECT "id" FROM "household"').first<{ id: string }>())?.id;
    expect(lines).toEqual([
      { event: "join_link", created: 1, household: hid },
      { event: "join_link", created: 0 },
    ]);
    const everything = logs.join("\n");
    for (const secret of [PERSON, NAME, "Willow", link.token, await hashKey(link.token)]) {
      expect(everything).not.toContain(secret);
    }
  });
});

describe("redeeming a link, then the ordinary sign-in", () => {
  test("the person asks for a code, signs in, and is the owner of a household with the name they gave", async () => {
    const link = await makeLink(db);
    await expectAnswer(await join({ token: link.token, email: PERSON, name: NAME }), 200, OK);

    // The existing routes, unchanged.
    const sent = await requestCode(PERSON, { env: NO_LIST });
    expect(sent.status).toBe(200);
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([PERSON]);
    const signedIn = await submitCode(PERSON, plunk.lastCode(), { env: NO_LIST });
    expect(signedIn.status).toBe(200);
    const cookie = cookieHeader(signedIn);

    const home = await call("/api/household", { cookie, env: NO_LIST });
    expect(home.status).toBe(200);
    expect(await home.json()).toMatchObject({
      name: NAME,
      role: "owner",
      members: [{ email: PERSON, role: "owner", you: true }],
    });
    const session = await call("/api/session", { cookie, env: NO_LIST });
    expect(await session.json()).toMatchObject({
      email: PERSON,
      householdName: NAME,
      role: "owner",
    });
    expect(await usesOf(link.id)).toBe(1);
    // The invitation is used up by the sign-in.
    expect(
      (
        await db
          .prepare('SELECT "used_at" FROM "invite" WHERE "email" = ?1')
          .bind(PERSON)
          .first<{ used_at: number | null }>()
      )?.used_at,
    ).not.toBeNull();
  });

  test("two people on one link each get a household of their own, each the owner of their own", async () => {
    const link = await makeLink(db);
    const people = [
      ["first-person@example.com", "First Family"],
      ["second-person@example.com", "Second Family"],
    ] as const;
    for (const [email, name] of people) await join({ token: link.token, email, name });
    const seen: { name: string; id: string }[] = [];
    for (const [email, name] of people) {
      await requestCode(email, { env: NO_LIST });
      const res = await submitCode(email, plunk.lastCode(), { env: NO_LIST });
      const home = (await (
        await call("/api/household", { cookie: cookieHeader(res), env: NO_LIST })
      ).json()) as { id: string; name: string; role: string };
      expect(home).toMatchObject({ name, role: "owner" });
      seen.push(home);
    }
    expect(new Set(seen.map((h) => h.id)).size).toBe(2);
    expect(await usesOf(link.id)).toBe(2);
  });

  test("the link path never resets someone's sign-in code allowance", async () => {
    const link = await makeLink(db);
    await db
      .prepare('INSERT INTO "code_request" ("email", "requested_at") VALUES (?1, ?2)')
      .bind(PERSON, Date.now())
      .run();
    await join({ token: link.token, email: PERSON, name: NAME });
    expect(await count('SELECT COUNT(*) AS n FROM "code_request" WHERE "email" = ?1', PERSON)).toBe(
      1,
    );
  });
});
