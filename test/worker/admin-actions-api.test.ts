// Characterization of the six operator actions as the /api/admin routes answer them: written
// against the code BEFORE the actions moved into worker/admin-actions.ts, and kept as the proof that
// the move changed nothing. The existing suites pin most success answers; this file adds what they
// leave open: which error wins when two things are wrong, the exact log lines, the exact success
// keys, what is left behind after a refusal, and the first-household step's place in each route.

import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FIRST_HOUSEHOLD_ID } from "../../shared/household-rules.ts";
import { admin, becomeMemberWith, memberKey } from "./admin-helpers.ts";
import { call, installFakePlunk, resetDatabase, resetHousehold } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const NO_LIST = { ALLOWED_EMAILS: "" };
const SITE = { ...NO_LIST, APP_URL: "https://list.example.com" };
const OWNER = "alder-owner@example.com";
const SECOND = "alder-second@example.com";
const GUEST = "alder-guest@example.com";
const OTHER_OWNER = "birch-owner@example.com";

const count = async (sql: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n;
const rows = (table: string, where = "") => count(`SELECT COUNT(*) AS n FROM "${table}" ${where}`);

let logged: string[];
beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  vi.spyOn(console, "log").mockImplementation(capture);
});
afterEach(() => vi.restoreAllMocks());

/** The `admin` log lines of the calls so far, parsed. */
const adminLines = () =>
  logged.filter((l) => l.startsWith('{"event":"admin"')).map((l) => JSON.parse(l));

type Answer = { status: number; body: Record<string, unknown> };
async function post(
  path: string,
  body: unknown,
  settings: Record<string, unknown> = SITE,
): Promise<Answer> {
  const res = await admin(path, body, { env: settings as never });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const create = (name: unknown, emails: unknown, settings?: Record<string, unknown>) =>
  post("/household/create", { name, emails }, settings);

/** A household with this owner who has signed in (so it has a member). */
async function householdWithOwner(name = "Alder Family", owner = OWNER) {
  const made = await create(name, [owner]);
  const id = made.body.id as string;
  const cookie = await becomeMemberWith(owner, NO_LIST);
  return { id, cookie };
}

// ---- household/create ---------------------------------------------------------------------------

describe("household/create: precedence", () => {
  test("name, then the list, then its size, then each address: the first fault found is the answer", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `p${i}@example.com`);
    const cases: [string, unknown, unknown, string][] = [
      ["bad name beats no addresses", 7, [], "invalid_name"],
      ["a name over 200 beats everything", "x".repeat(201), [OWNER, 5], "invalid_name"],
      ["no addresses beats a bad address", "Alder Family", "text", "no_addresses"],
      [
        "too many beats a non-text address among them",
        "Alder Family",
        [...eleven, 5],
        "too_many_addresses",
      ],
      ["a non-text address beats a malformed one", "Alder Family", ["bad", 5], "invalid_address"],
      [
        "an address over 254 characters is invalid_address",
        "Alder Family",
        [`${"a".repeat(250)}@example.com`],
        "invalid_address",
      ],
    ];
    for (const [what, name, emails, code] of cases) {
      const answer = await create(name, emails);
      expect(answer.status, what).toBe(400);
      expect(answer.body, what).toEqual({ error: code });
    }
    expect(await rows("household")).toBe(0);
    expect(adminLines(), "these refusals log nothing").toEqual([]);
  });

  test("the owner check runs before the name and address rules of the household rows", async () => {
    await householdWithOwner();
    plunk.calls = [];
    const before = [await rows("household"), await rows("invite")];
    // A bad name (markup) would be a 400, but the owner is already a member: 409 wins.
    const answer = await create("<b>Home</b>", [OWNER]);
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: "owner_unusable" });
    expect([await rows("household"), await rows("invite")]).toEqual(before);
    expect(adminLines().at(-1)).toEqual({
      event: "admin",
      action: "household-create",
      created: 0,
      ownerVoid: 1,
    });
    expect(plunk.calls).toEqual([]);
  });

  test("a bad name and a bad address together answer invalid_name, a bad first address alone invalid_address", async () => {
    expect((await create("<b>Home</b>", ["not-an-address"])).body).toEqual({
      error: "invalid_name",
    });
    expect((await create("Alder Family", ["not-an-address", OWNER])).body).toEqual({
      error: "invalid_address",
    });
    expect(await rows("household")).toBe(0);
    expect(await rows("deployment_state")).toBe(0);
    expect(adminLines()).toEqual([
      { event: "admin", action: "household-create", created: 0 },
      { event: "admin", action: "household-create", created: 0 },
    ]);
  });
});

describe("household/create: the answer and the log", () => {
  test("the success answer has exactly id, name and invitations, the name as stored", async () => {
    const answer = await create("  Alder   Family ", [OWNER, GUEST]);
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body).sort()).toEqual(["id", "invitations", "name"]);
    expect(answer.body.name).toBe("Alder Family");
    expect(adminLines()).toEqual([
      {
        event: "admin",
        action: "household-create",
        household: answer.body.id,
        created: 1,
        addresses: 2,
        emailed: 2,
      },
    ]);
  });

  test("outcomes per address: emailed and void, and each not-emailed reason keyed by address", async () => {
    await householdWithOwner();
    plunk.calls = [];
    logged = [];
    const answer = await create("Birch Family", [OTHER_OWNER, OWNER, GUEST], { ...NO_LIST });
    expect(answer.status).toBe(200);
    expect(answer.body.invitations).toEqual([
      { email: OTHER_OWNER, outcome: "not-emailed", reason: "no-site-address" },
      { email: OWNER, outcome: "void" },
      { email: GUEST, outcome: "not-emailed", reason: "no-site-address" },
    ]);
    expect(adminLines()[0]).toMatchObject({ created: 1, addresses: 3, emailed: 0 });
    plunk.mode = 500;
    const failed = await create("Cedar Family", ["cedar@example.com"]);
    expect(failed.body.invitations).toEqual([
      { email: "cedar@example.com", outcome: "not-emailed", reason: "failed" },
    ]);
  });

  test("a rolled-back create leaves no household, invitation or marker, logs rolledBack and no household id", async () => {
    const broken = {
      getByName: () => ({ adminInit: async () => ({ ok: false, error: "internal" }) }),
    };
    const answer = await create("Alder Family", [OWNER, GUEST], { ...SITE, HOUSEHOLD: broken });
    expect(answer).toEqual({ status: 500, body: { error: "internal" } });
    for (const table of ["household", "member", "invite", "deployment_state"]) {
      expect(await rows(table), table).toBe(0);
    }
    expect(adminLines()).toEqual([
      { event: "admin", action: "household-create", created: 0, rolledBack: 1 },
    ]);
    expect(plunk.calls).toEqual([]);
  });

  test("holds_earlier_list: nothing is made, the old object is neither re-initialised nor written", async () => {
    const stub = env.HOUSEHOLD.getByName(FIRST_HOUSEHOLD_ID);
    expect(await stub.adminInit()).toMatchObject({ ok: true, created: true });
    await stub.adminImportBegin(false);
    await stub.adminImportFinish();
    const before = await stub.adminStatus();
    // Make it hold something through a ready object that reports data on init.
    const holding = {
      getByName: () => ({ adminInit: async () => ({ ok: false, error: "importing" }) }),
    };
    const answer = await create("Birch Family", [OTHER_OWNER], { ...SITE, HOUSEHOLD: holding });
    expect(answer).toEqual({ status: 409, body: { error: "holds_earlier_list" } });
    expect(await rows("household")).toBe(0);
    expect(await rows("invite")).toBe(0);
    expect(await stub.adminStatus()).toEqual(before);
    expect(adminLines()).toEqual([
      { event: "admin", action: "household-create", created: 0, rolledBack: 1 },
    ]);
  });

  test("the first household: a fresh deployment's first create takes the marker, the id household", async () => {
    expect(await rows("deployment_state")).toBe(0);
    const answer = await create("Alder Family", [OWNER]);
    expect(answer.body.id).toBe(FIRST_HOUSEHOLD_ID);
    expect(await rows("deployment_state")).toBe(1);
    expect(await env.HOUSEHOLD.getByName(FIRST_HOUSEHOLD_ID).adminStatus()).toMatchObject({
      state: "ready",
    });
  });
});

// ---- invite -------------------------------------------------------------------------------------

describe("invite", () => {
  const invite = (email: unknown, settings: Record<string, unknown> = SITE, id?: string) =>
    post(id === undefined ? "/invite" : `/invite?household=${id}`, { email }, settings);

  test("a bad address beats has_members and logs nothing; has_members logs its own line", async () => {
    const { id } = await householdWithOwner();
    logged = [];
    const bad = await invite("not an address", SITE, id);
    expect(bad).toEqual({ status: 400, body: { error: "bad_request" } });
    expect(adminLines()).toEqual([]);
    const refused = await invite(GUEST, SITE, id);
    expect(refused).toEqual({ status: 409, body: { error: "has_members" } });
    expect(adminLines()).toEqual([
      { event: "admin", action: "invite", household: id, invited: 0, hasMembers: 1 },
    ]);
    expect(await rows("invite", `WHERE "email" = '${GUEST}'`)).toBe(0);
  });

  test("an address the route accepts but the rules refuse is a 400 that logs invited 0", async () => {
    const made = await create("Alder Family", [OWNER]);
    logged = [];
    const answer = await invite("a@b.c", SITE, made.body.id as string);
    expect(answer).toEqual({ status: 400, body: { error: "bad_request" } });
    expect(adminLines()).toEqual([
      { event: "admin", action: "invite", household: made.body.id, invited: 0 },
    ]);
  });

  test("the success answer has exactly usable, listed, expiresAt and emailed; a failure adds reason", async () => {
    const made = await create("Alder Family", [OWNER]);
    logged = [];
    plunk.calls = [];
    const sent = await invite(GUEST);
    expect(sent.status).toBe(200);
    expect(Object.keys(sent.body).sort()).toEqual(["emailed", "expiresAt", "listed", "usable"]);
    expect(sent.body).toMatchObject({ usable: true, listed: true, emailed: true });
    expect(typeof sent.body.expiresAt).toBe("number");
    expect(adminLines()).toEqual([
      {
        event: "admin",
        action: "invite",
        household: made.body.id,
        invited: 1,
        usable: 1,
        listed: 1,
        emailed: 1,
      },
    ]);
    const off = await invite("later@example.com", { ...SITE, EMAIL_SENDING: "off" });
    expect(Object.keys(off.body).sort()).toEqual([
      "emailed",
      "expiresAt",
      "listed",
      "reason",
      "usable",
    ]);
    expect(off.body).toMatchObject({ emailed: false, reason: "sending-off" });
    const void_ = await invite(OWNER);
    expect(void_.body).toMatchObject({ usable: false, emailed: false, reason: "void" });
    expect(adminLines().at(-1)).toMatchObject({ invited: 1, usable: 0, emailed: 0 });
  });

  test("the operator has no pending or daily cap: the eleventh pending invitation is accepted", async () => {
    // (So the route's `limit` and `no_household` answers from the rules are unreachable here, short of a race.)
    await create("Alder Family", [OWNER]);
    for (let i = 0; i < 11; i++) {
      expect((await invite(`fill${i}@example.com`)).status, String(i)).toBe(200);
    }
    expect(await rows("invite", `WHERE "cancelled_at" IS NULL`)).toBe(12);
  });

  test("with no household named, the first-household step runs first: an upgraded deployment's old family has members", async () => {
    const stamp = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES ('u-old', '', 'old-family@example.com', 1, ?1, ?1)`,
    )
      .bind(stamp)
      .run();
    const settings = { ...SITE, ALLOWED_EMAILS: "old-family@example.com" };
    expect(await rows("household")).toBe(0);
    const answer = await invite(GUEST, settings);
    expect(answer).toEqual({ status: 409, body: { error: "has_members" } });
    expect(await rows("household")).toBe(1);
  });

  test("with a household named that does not exist, the step does not run and the answer is no_household", async () => {
    const stamp = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES ('u-old', '', 'old-family@example.com', 1, ?1, ?1)`,
    )
      .bind(stamp)
      .run();
    const settings = { ...SITE, ALLOWED_EMAILS: "old-family@example.com" };
    const answer = await invite(GUEST, settings, FIRST_HOUSEHOLD_ID);
    expect(answer).toEqual({ status: 404, body: { error: "no_household" } });
    expect(await rows("household")).toBe(0);
  });

  test("a second operator invitation for the same address is void and does not reset the code allowance", async () => {
    await create("Alder Family", [OWNER]);
    await env.DB.prepare('INSERT INTO "code_request" ("email","requested_at") VALUES (?1, ?2)')
      .bind(OWNER, Date.now())
      .run();
    expect((await invite(OWNER)).body).toMatchObject({ usable: false });
    expect(await rows("code_request", `WHERE "email" = '${OWNER}'`)).toBe(1);
    await env.DB.prepare('INSERT INTO "code_request" ("email","requested_at") VALUES (?1, ?2)')
      .bind(GUEST, Date.now())
      .run();
    expect((await invite(GUEST)).body).toMatchObject({ usable: true });
    expect(await rows("code_request", `WHERE "email" = '${GUEST}'`)).toBe(0);
  });
});

// ---- invite/cancel ------------------------------------------------------------------------------

describe("invite/cancel", () => {
  test("cancels every pending invitation of the address, void ones included, and reports the count", async () => {
    const made = await create("Alder Family", [OWNER]);
    const id = made.body.id as string;
    await post("/invite", { email: GUEST });
    await post("/invite", { email: GUEST }); // void: GUEST already holds a usable one
    expect(await rows("invite", `WHERE "email" = '${GUEST}'`)).toBe(2);
    logged = [];
    const answer = await post(`/invite/cancel?household=${id}`, {
      email: ` ${GUEST.toUpperCase()} `,
    });
    expect(answer).toEqual({ status: 200, body: { cancelled: 2 } });
    expect(await rows("invite", `WHERE "email" = '${GUEST}' AND "cancelled_at" IS NULL`)).toBe(0);
    expect(adminLines()).toEqual([
      { event: "admin", action: "invite-cancel", household: id, cancelled: 2 },
    ]);
    // Nobody else's invitation was touched.
    expect(await rows("invite", `WHERE "email" = '${OWNER}' AND "cancelled_at" IS NULL`)).toBe(1);
  });

  test("not_invited is a 404 that is still logged with cancelled 0; a bad address is a 400 with no log", async () => {
    const made = await create("Alder Family", [OWNER]);
    logged = [];
    const nobody = await post("/invite/cancel", { email: "nobody@example.com" });
    expect(nobody).toEqual({ status: 404, body: { error: "not_invited" } });
    expect(adminLines()).toEqual([
      { event: "admin", action: "invite-cancel", household: made.body.id, cancelled: 0 },
    ]);
    logged = [];
    expect(await post("/invite/cancel", { email: "bad" })).toEqual({
      status: 400,
      body: { error: "bad_request" },
    });
    expect(await post("/invite/cancel", {})).toEqual({
      status: 400,
      body: { error: "bad_request" },
    });
    expect(adminLines()).toEqual([]);
  });

  test("a used invitation (the person joined) is not cancellable and a repeat is not_invited", async () => {
    const { id } = await householdWithOwner();
    expect((await post(`/invite/cancel?household=${id}`, { email: OWNER })).status).toBe(404);
    const made = await create("Birch Family", [OTHER_OWNER]);
    const q = `/invite/cancel?household=${made.body.id}`;
    expect((await post(q, { email: OTHER_OWNER })).status).toBe(200);
    expect((await post(q, { email: OTHER_OWNER })).status).toBe(404);
  });
});

// ---- member/remove ------------------------------------------------------------------------------

describe("member/remove", () => {
  test("the operator may remove the only owner: the household stays, empty, and the line is logged", async () => {
    const { id, cookie } = await householdWithOwner();
    logged = [];
    const answer = await post(`/member/remove?household=${id}`, { email: OWNER });
    expect(answer).toEqual({ status: 200, body: { removed: true } });
    expect(await rows("member", `WHERE "household_id" = '${id}'`)).toBe(0);
    expect(await rows("household", `WHERE "id" = '${id}'`)).toBe(1);
    expect((await call("/api/session", { cookie, env: NO_LIST as never })).status).toBe(401);
    expect(adminLines()).toEqual([
      { event: "admin", action: "member-remove", household: id, removed: 1 },
    ]);
  });

  test("removing an owner promotes the longest-standing member", async () => {
    await create("Alder Family", [OWNER, SECOND]);
    await becomeMemberWith(OWNER, NO_LIST);
    const second = await becomeMemberWith(SECOND, NO_LIST);
    expect((await post("/member/remove", { email: OWNER })).status).toBe(200);
    const role = await call("/api/session", { cookie: second, env: NO_LIST as never });
    expect(await role.json()).toMatchObject({ role: "owner" });
  });

  test("not_a_member (including a member of another household) logs removed 0; a bad address is a 400 with no log", async () => {
    const alder = await householdWithOwner();
    const birch = await householdWithOwner("Birch Family", OTHER_OWNER);
    logged = [];
    const wrong = await post(`/member/remove?household=${alder.id}`, { email: OTHER_OWNER });
    expect(wrong).toEqual({ status: 404, body: { error: "not_a_member" } });
    expect(adminLines()).toEqual([
      { event: "admin", action: "member-remove", household: alder.id, removed: 0 },
    ]);
    expect(await rows("member", `WHERE "household_id" = '${birch.id}'`)).toBe(1);
    logged = [];
    expect(await post(`/member/remove?household=${alder.id}`, { email: "bad" })).toEqual({
      status: 400,
      body: { error: "bad_request" },
    });
    expect(adminLines()).toEqual([]);
  });
});

// ---- sessions/end -------------------------------------------------------------------------------

describe("sessions/end", () => {
  test("a bad address beats not_configured; an unset or short secret answers 503 not_configured", async () => {
    expect(await post("/sessions/end", { email: "bad" }, { BETTER_AUTH_SECRET: "short" })).toEqual({
      status: 400,
      body: { error: "bad_request" },
    });
    for (const secret of ["short", ""]) {
      const answer = await post("/sessions/end", { email: OWNER }, { BETTER_AUTH_SECRET: secret });
      expect(answer, secret).toEqual({ status: 503, body: { error: "not_configured" } });
    }
    expect(adminLines()).toEqual([]);
  });

  test("ends only that person's sessions, creates no user for a stranger and logs one bare line", async () => {
    await create("Alder Family", [OWNER, SECOND]);
    const first = await becomeMemberWith(OWNER, NO_LIST);
    const second = await becomeMemberWith(SECOND, NO_LIST);
    const users = await rows("user");
    logged = [];
    expect(await post("/sessions/end", { email: ` ${OWNER.toUpperCase()} ` }, NO_LIST)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect((await call("/api/session", { cookie: first, env: NO_LIST as never })).status).toBe(401);
    expect((await call("/api/session", { cookie: second, env: NO_LIST as never })).status).toBe(
      200,
    );
    expect(await post("/sessions/end", { email: "nobody@example.com" }, NO_LIST)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(await rows("user")).toBe(users);
    expect(adminLines()).toEqual([
      { event: "admin", action: "end-sessions" },
      { event: "admin", action: "end-sessions" },
    ]);
  });
});

// ---- connector-key/revoke -----------------------------------------------------------------------

describe("connector-key/revoke", () => {
  test("revokes the member's key, answers revoked, logs the household and a count; a repeat is false", async () => {
    const { id } = await householdWithOwner();
    await memberKey(OWNER);
    logged = [];
    const q = `/connector-key/revoke?household=${id}`;
    expect(await post(q, { email: ` ${OWNER.toUpperCase()} ` }, NO_LIST)).toEqual({
      status: 200,
      body: { revoked: true },
    });
    expect(await post(q, { email: OWNER }, NO_LIST)).toEqual({
      status: 200,
      body: { revoked: false },
    });
    expect(await rows("connector_user_key")).toBe(0);
    expect(adminLines()).toEqual([
      { event: "admin", action: "connector-key-revoke", household: id, revoked: 1 },
      { event: "admin", action: "connector-key-revoke", household: id, revoked: 0 },
    ]);
  });

  test("a bad address is a 400 with no log; another household's member of that address is untouched", async () => {
    const alder = await householdWithOwner();
    const birch = await householdWithOwner("Birch Family", OTHER_OWNER);
    await memberKey(OTHER_OWNER);
    logged = [];
    expect(await post(`/connector-key/revoke?household=${alder.id}`, { email: "bad" })).toEqual({
      status: 400,
      body: { error: "bad_request" },
    });
    expect(
      await post(`/connector-key/revoke?household=${alder.id}`, { email: OTHER_OWNER }, NO_LIST),
    ).toEqual({ status: 200, body: { revoked: false } });
    expect(await rows("connector_user_key")).toBe(1);
    expect(birch.id).not.toBe(alder.id);
    expect(adminLines()).toEqual([
      { event: "admin", action: "connector-key-revoke", household: alder.id, revoked: 0 },
    ]);
  });
});

// ---- follow-ups: injected failures, rule-invalid addresses, bodies of the wrong shape ------------------

/**
 * The deployment's D1 with two kinds of injected failure, both at the D1 boundary: `throwOn` makes
 * `prepare` throw for SQL matching it; `failRollback` makes the next `batch` after the household-row
 * delete is prepared (the rollback's) reject; `ownerCheckPasses` makes `canOwnNewHousehold`'s query
 * answer "not blocked" whatever is stored (a lost race).
 */
function faultyDb(opts: { throwOn?: RegExp; failRollback?: boolean; ownerCheckPasses?: boolean }) {
  let armed = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "prepare") {
        return (sql: string) => {
          if (opts.throwOn?.test(sql)) throw new Error("db down");
          if (opts.failRollback && sql.includes('DELETE FROM "household" WHERE "id"')) armed = true;
          if (opts.ownerCheckPasses && sql.includes("AS blocked")) {
            const answer = { first: async () => ({ blocked: 0 }) };
            return { bind: () => answer };
          }
          return target.prepare(sql);
        };
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) =>
          armed ? Promise.reject(new Error("db down")) : target.batch(statements);
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}

describe("invite: the log line survives a failed end-date lookup", () => {
  test("the line is written once with its fields, then the API answers as an uncaught error (500 internal)", async () => {
    const made = await create("Alder Family", [OWNER]);
    logged = [];
    const db = faultyDb({ throwOn: /i\."invited_by" FROM "invite" i/ });
    const res = await admin(
      `/invite?household=${made.body.id}`,
      { email: GUEST },
      {
        env: { ...SITE, DB: db } as never,
      },
    );
    // The old handler logged, then awaited the same lookup inside the route: the throw reached the
    // app's error handler, which answers exactly this.
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    expect(adminLines()).toEqual([
      {
        event: "admin",
        action: "invite",
        household: made.body.id,
        invited: 1,
        usable: 1,
        listed: 1,
        emailed: 1,
      },
    ]);
    expect(await rows("invite", `WHERE "email" = '${GUEST}'`)).toBe(1);
    expect(plunk.calls.map((c) => c.payload.to)).toContain(GUEST);
  });
});

describe("household/create: a failed rollback is told, in both places it can happen", () => {
  test("the owner's invitation came out void and the rollback fails: 500 rollback_failed, rolledBack 0", async () => {
    await householdWithOwner();
    logged = [];
    const db = faultyDb({ failRollback: true, ownerCheckPasses: true });
    const res = await admin(
      "/household/create",
      { name: "Birch Family", emails: [OWNER] },
      {
        env: { ...SITE, DB: db } as never,
      },
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "rollback_failed" });
    expect(adminLines()).toEqual([
      { event: "admin", action: "household-create", created: 0, rolledBack: 0, ownerVoid: 1 },
    ]);
    // The half-made household is still there, as the answer warns.
    expect(await rows("household")).toBe(2);
  });

  test("the owner's invitation came out void and the rollback works: 409 owner_unusable, rolledBack 1", async () => {
    await householdWithOwner();
    logged = [];
    const db = faultyDb({ ownerCheckPasses: true });
    const res = await admin(
      "/household/create",
      { name: "Birch Family", emails: [OWNER] },
      {
        env: { ...SITE, DB: db } as never,
      },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "owner_unusable" });
    expect(adminLines()).toEqual([
      { event: "admin", action: "household-create", created: 0, rolledBack: 1, ownerVoid: 1 },
    ]);
    expect(await rows("household")).toBe(1);
  });

  test("the list cannot be readied and the rollback fails: 500 rollback_failed, rolledBack 0", async () => {
    const failing = {
      getByName: () => ({
        adminInit: async () => {
          throw new Error("object unreachable");
        },
      }),
    };
    const db = faultyDb({ failRollback: true });
    const res = await admin(
      "/household/create",
      { name: "Alder Family", emails: [OWNER] },
      {
        env: { ...SITE, HOUSEHOLD: failing, DB: db } as never,
      },
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "rollback_failed" });
    expect(adminLines()).toEqual([
      { event: "admin", action: "household-create", created: 0, rolledBack: 0 },
    ]);
  });
});

describe("household/create: addresses shaped like one that the rules refuse", () => {
  test.each(["a@b.c", "bad name@example.com".replace(" ", "!"), "ünï@example.com"])(
    "%s is 400 invalid_address from the rules, logged created 0, nothing made",
    async (address) => {
      const answer = await create("Alder Family", [address]);
      expect(answer).toEqual({ status: 400, body: { error: "invalid_address" } });
      expect(adminLines()).toEqual([{ event: "admin", action: "household-create", created: 0 }]);
      expect(await rows("household")).toBe(0);
      expect(await rows("deployment_state")).toBe(0);
    },
  );
});

describe("the five address routes with no address or a number for one", () => {
  test.each([
    "/sessions/end",
    "/invite",
    "/invite/cancel",
    "/member/remove",
    "/connector-key/revoke",
  ])(
    "%s answers 400 bad_request for {} and for a numeric email, and logs nothing",
    async (path) => {
      await create("Alder Family", [OWNER]);
      logged = [];
      for (const body of [{}, { email: 7 }, { email: null }, { email: ["a@example.com"] }]) {
        const answer = await post(path, body);
        expect(answer, `${path} ${JSON.stringify(body)}`).toEqual({
          status: 400,
          body: { error: "bad_request" },
        });
      }
      expect(adminLines()).toEqual([]);
    },
  );
});
