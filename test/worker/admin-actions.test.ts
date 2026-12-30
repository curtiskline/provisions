// The operator actions called directly, with no Hono context and no request: this is how a web page
// calls them. Each action's success result and every refusal it can give.

import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { FIRST_HOUSEHOLD_ID } from "../../shared/household-rules.ts";
import {
  type ActionDeps,
  cancelInviteAction,
  createHouseholdAction,
  emailAnswer,
  endSessionsAction,
  inviteAction,
  MAX_CREATE_ADDRESSES,
  parseAddress,
  removeMemberAction,
  revokeConnectorKeyAction,
} from "../../worker/admin-actions.ts";
import { existingHouseholdId, type HouseholdId } from "../../worker/household-ref.ts";
import { operatorInvitesSince } from "../../worker/households.ts";
import { becomeMemberWith, memberKey } from "./admin-helpers.ts";
import { call, installFakePlunk, resetDatabase, resetHousehold } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const OWNER = "maple-owner@example.com";
const SECOND = "maple-second@example.com";
const GUEST = "maple-guest@example.com";
const NO_LIST = { ALLOWED_EMAILS: "" };

const depsWith = (settings: Record<string, unknown> = {}): ActionDeps => ({
  env: { ...env, ALLOWED_EMAILS: "", APP_URL: "https://list.example.com", ...settings } as never,
  origin: "https://list.example.com",
  waitUntil: () => {},
});

const rows = async (sql: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n;

async function newHousehold(name = "Maple Family", emails: string[] = [OWNER]) {
  const result = await createHouseholdAction(depsWith(), name, emails);
  if (!result.ok) throw new Error(result.error);
  return result.id;
}

describe("parseAddress", () => {
  test("normalises, and refuses what is not an address", () => {
    expect(parseAddress("  Maple-Owner@Example.com ")).toBe(OWNER);
    for (const bad of [
      "",
      "no-at",
      "a b@example.com",
      "a@b",
      5,
      null,
      undefined,
      "a@b.c".padEnd(300, "x"),
    ]) {
      expect(parseAddress(bad), String(bad)).toBeNull();
    }
  });
  test("the email answer says emailed, or why not", () => {
    expect(emailAnswer("sent")).toEqual({ emailed: true });
    expect(emailAnswer("sending-off")).toEqual({ emailed: false, reason: "sending-off" });
  });
});

describe("createHouseholdAction", () => {
  test("success: the id, the stored name, each address's outcome and reason, and the one log line to emit", async () => {
    const result = await createHouseholdAction(depsWith(), " Maple  Family ", [OWNER, GUEST]);
    expect(result).toEqual({
      ok: true,
      id: FIRST_HOUSEHOLD_ID,
      name: "Maple Family",
      invitations: [
        { email: OWNER, outcome: "emailed" },
        { email: GUEST, outcome: "emailed" },
      ],
      log: {
        counts: { created: 1, addresses: 2, emailed: 2 },
        household: FIRST_HOUSEHOLD_ID,
      },
    });
    expect(plunk.calls.map((c) => c.payload.to).sort()).toEqual([GUEST, OWNER]);
  });

  test("not emailed carries its reason; a void address is void", async () => {
    const off = await createHouseholdAction(depsWith({ EMAIL_SENDING: "off" }), "Maple Family", [
      OWNER,
    ]);
    expect(off).toMatchObject({
      ok: true,
      invitations: [{ email: OWNER, outcome: "not-emailed", reason: "sending-off" }],
    });
    await becomeMemberWith(OWNER, NO_LIST);
    const second = await createHouseholdAction(depsWith(), "Birch Family", [SECOND, OWNER]);
    expect(second).toMatchObject({
      ok: true,
      invitations: [
        { email: SECOND, outcome: "emailed" },
        { email: OWNER, outcome: "void" },
      ],
    });
  });

  test("refusals: each code, without a log for the early ones and with one for the later ones", async () => {
    const eleven = Array.from({ length: MAX_CREATE_ADDRESSES + 1 }, (_, i) => `p${i}@example.com`);
    const early: [unknown, unknown, string][] = [
      [7, [OWNER], "invalid_name"],
      ["Maple", [], "no_addresses"],
      ["Maple", eleven, "too_many_addresses"],
      ["Maple", [OWNER, 5], "invalid_address"],
    ];
    for (const [name, emails, error] of early) {
      expect(await createHouseholdAction(depsWith(), name, emails)).toEqual({ ok: false, error });
    }
    expect(await createHouseholdAction(depsWith(), "<b>x</b>", [OWNER])).toEqual({
      ok: false,
      error: "invalid_name",
      log: { counts: { created: 0 } },
    });
    expect(await createHouseholdAction(depsWith(), "Maple", ["nope"])).toEqual({
      ok: false,
      error: "invalid_address",
      log: { counts: { created: 0 } },
    });
    await newHousehold();
    await becomeMemberWith(OWNER, NO_LIST);
    expect(await createHouseholdAction(depsWith(), "Birch", [OWNER])).toEqual({
      ok: false,
      error: "owner_unusable",
      log: { counts: { created: 0, ownerVoid: 1 } },
    });
  });

  test("a household whose object cannot be readied is taken back (internal), and nothing is sent", async () => {
    const broken = {
      getByName: () => ({ adminInit: async () => ({ ok: false, error: "internal" }) }),
    };
    plunk.calls = [];
    const result = await createHouseholdAction(depsWith({ HOUSEHOLD: broken }), "Maple", [OWNER]);
    expect(result).toEqual({
      ok: false,
      error: "internal",
      log: { counts: { created: 0, rolledBack: 1 } },
    });
    expect(await rows('SELECT COUNT(*) AS n FROM "household"')).toBe(0);
    expect(await rows('SELECT COUNT(*) AS n FROM "invite"')).toBe(0);
    expect(plunk.calls).toEqual([]);
  });

  test("an object that holds an earlier list is refused (holds_earlier_list)", async () => {
    const holding = {
      getByName: () => ({ adminInit: async () => ({ ok: false, error: "has_data" }) }),
    };
    const result = await createHouseholdAction(depsWith({ HOUSEHOLD: holding }), "Maple", [OWNER]);
    expect(result).toMatchObject({ ok: false, error: "holds_earlier_list" });
    expect(await rows('SELECT COUNT(*) AS n FROM "household"')).toBe(0);
  });
});

describe("inviteAction", () => {
  test("success: usable, listed, expiry and whether it was emailed; a void one says why not", async () => {
    const id = await newHousehold();
    plunk.calls = [];
    const sent = await inviteAction(depsWith(), id, ` ${GUEST.toUpperCase()} `);
    expect(sent).toEqual({
      ok: true,
      usable: true,
      listed: true,
      expiresAt: expect.any(Number),
      emailed: true,
      log: {
        counts: { invited: 1, usable: 1, listed: 1, emailed: 1 },
        household: id,
      },
    });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([GUEST]);
    const off = await inviteAction(depsWith({ APP_URL: "" }), id, "later@example.com");
    expect(off).toMatchObject({ ok: true, emailed: false, reason: "no-site-address" });
    const void_ = await inviteAction(depsWith(), id, OWNER);
    expect(void_).toMatchObject({ ok: true, usable: false, emailed: false, reason: "void" });
  });

  test("refusals: bad_request, has_members (nothing written or sent)", async () => {
    const id = await newHousehold();
    expect(await inviteAction(depsWith(), id, "nope")).toEqual({ ok: false, error: "bad_request" });
    expect(await inviteAction(depsWith(), id, "a@b.c")).toEqual({
      ok: false,
      error: "bad_request",
      log: { counts: { invited: 0 }, household: id },
    });
    await becomeMemberWith(OWNER, NO_LIST);
    plunk.calls = [];
    const before = await rows('SELECT COUNT(*) AS n FROM "invite"');
    expect(await inviteAction(depsWith(), id, GUEST)).toEqual({
      ok: false,
      error: "has_members",
      log: { counts: { invited: 0, hasMembers: 1 }, household: id },
    });
    expect(await rows('SELECT COUNT(*) AS n FROM "invite"')).toBe(before);
    expect(plunk.calls).toEqual([]);
  });

  test("a household that does not exist is no_household (the caller normally checks first)", async () => {
    const id = "00000000-0000-4000-8000-000000000000" as HouseholdId;
    expect(await inviteAction(depsWith(), id, GUEST)).toEqual({
      ok: false,
      error: "no_household",
      log: { counts: { invited: 0 }, household: id },
    });
  });
});

describe("cancelInviteAction", () => {
  test("cancels every pending invitation of the address and counts them", async () => {
    const id = await newHousehold();
    await inviteAction(depsWith(), id, GUEST);
    await inviteAction(depsWith(), id, GUEST);
    expect(await cancelInviteAction(depsWith(), id, GUEST)).toEqual({
      ok: true,
      cancelled: 2,
      log: { counts: { cancelled: 2 }, household: id },
    });
  });

  test("refusals: not_invited (logged) and bad_request", async () => {
    const id = await newHousehold();
    expect(await cancelInviteAction(depsWith(), id, GUEST)).toEqual({
      ok: false,
      error: "not_invited",
      log: { counts: { cancelled: 0 }, household: id },
    });
    expect(await cancelInviteAction(depsWith(), id, 3)).toEqual({
      ok: false,
      error: "bad_request",
    });
  });
});

describe("removeMemberAction", () => {
  test("removes a member, an owner included, and promotes the next", async () => {
    const id = await newHousehold("Maple Family", [OWNER, SECOND]);
    await becomeMemberWith(OWNER, NO_LIST);
    const second = await becomeMemberWith(SECOND, NO_LIST);
    expect(await removeMemberAction(depsWith(), id, OWNER)).toEqual({
      ok: true,
      log: { counts: { removed: 1 }, household: id },
    });
    const session = await call("/api/session", { cookie: second, env: NO_LIST as never });
    expect(await session.json()).toMatchObject({ role: "owner" });
  });

  test("refusals: not_a_member (logged) and bad_request", async () => {
    const id = await newHousehold();
    expect(await removeMemberAction(depsWith(), id, SECOND)).toEqual({
      ok: false,
      error: "not_a_member",
      log: { counts: { removed: 0 }, household: id },
    });
    expect(await removeMemberAction(depsWith(), id, "")).toEqual({
      ok: false,
      error: "bad_request",
    });
  });
});

describe("endSessionsAction", () => {
  test("ends the person's sessions without a request context; a stranger gets the same answer", async () => {
    await newHousehold();
    const cookie = await becomeMemberWith(OWNER, NO_LIST);
    const users = await rows('SELECT COUNT(*) AS n FROM "user"');
    expect(await endSessionsAction(depsWith(), OWNER)).toEqual({ ok: true, log: { counts: {} } });
    expect((await call("/api/session", { cookie, env: NO_LIST as never })).status).toBe(401);
    expect(await endSessionsAction(depsWith(), "nobody@example.com")).toEqual({
      ok: true,
      log: { counts: {} },
    });
    expect(await rows('SELECT COUNT(*) AS n FROM "user"')).toBe(users);
  });

  test("refusals: bad_request first, then not_configured", async () => {
    const unset = depsWith({ BETTER_AUTH_SECRET: "short" });
    expect(await endSessionsAction(unset, "bad")).toEqual({ ok: false, error: "bad_request" });
    expect(await endSessionsAction(unset, OWNER)).toEqual({ ok: false, error: "not_configured" });
  });
});

describe("revokeConnectorKeyAction", () => {
  test("revokes the member's key in this household only", async () => {
    const id = await newHousehold();
    await becomeMemberWith(OWNER, NO_LIST);
    await memberKey(OWNER);
    const other = await newHousehold("Birch Family", ["birch-owner@example.com"]);
    expect(await revokeConnectorKeyAction(depsWith(), other, OWNER)).toEqual({
      ok: true,
      revoked: false,
      log: { counts: { revoked: 0 }, household: other },
    });
    expect(await revokeConnectorKeyAction(depsWith(), id, OWNER)).toEqual({
      ok: true,
      revoked: true,
      log: { counts: { revoked: 1 }, household: id },
    });
    expect(await revokeConnectorKeyAction(depsWith(), id, OWNER)).toMatchObject({ revoked: false });
  });

  test("a bad address is bad_request", async () => {
    const id = await newHousehold();
    expect(await revokeConnectorKeyAction(depsWith(), id, "x")).toEqual({
      ok: false,
      error: "bad_request",
    });
  });
});

describe("operatorInvitesSince", () => {
  test("counts the operator's invitations at or after the time, void and cancelled included, never a member's", async () => {
    const id = await newHousehold(); // one operator invitation (the owner's)
    const start = Date.now();
    await inviteAction(depsWith(), id, GUEST);
    await inviteAction(depsWith(), id, GUEST); // void
    await cancelInviteAction(depsWith(), id, GUEST);
    expect(await operatorInvitesSince(env.DB, start - 1000)).toBe(3);
    expect(await operatorInvitesSince(env.DB, Date.now() + 60_000)).toBe(0);
    await env.DB.prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at","void")
       VALUES ('m1', 'by-member@example.com', ?1, 'member', 'some-user', ?2, ?3, 0)`,
    )
      .bind(id, Date.now(), Date.now() + 1000)
      .run();
    expect(await operatorInvitesSince(env.DB, start - 1000)).toBe(3);
    expect(await existingHouseholdId(env.DB, id)).toBe(id);
  });

  test("never counts a row made through an invite link, so redemptions cannot use up the admin pages' ceiling", async () => {
    const id = await newHousehold(); // one operator invitation (the owner's)
    const start = Date.now() - 1000;
    // An invitation row with no inviter, made through a link: the shape `createHousehold` writes for one.
    await env.DB.prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at","void","link_id")
       VALUES ('l1', 'by-link@example.com', ?1, 'owner', NULL, ?2, ?3, 0, 'some-link')`,
    )
      .bind(id, Date.now(), Date.now() + 1000)
      .run();
    expect(await operatorInvitesSince(env.DB, start)).toBe(1);
    await inviteAction(depsWith(), id, GUEST);
    expect(await operatorInvitesSince(env.DB, start)).toBe(2);
  });
});

describe("inviteAction: the end date cannot be read", () => {
  test("the invitation is made and emailed, and the result carries the log, a null end date and the thrown value", async () => {
    const id = await newHousehold();
    plunk.calls = [];
    const thrown = new Error("db down");
    const db = new Proxy(env.DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === "prepare") {
          return (sql: string) => {
            if (/i\."invited_by" FROM "invite" i/.test(sql)) throw thrown;
            return target.prepare(sql);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
    const result = await inviteAction(depsWith({ DB: db }), id, GUEST);
    expect(result).toEqual({
      ok: true,
      usable: true,
      listed: true,
      expiresAt: null,
      emailed: true,
      log: { counts: { invited: 1, usable: 1, listed: 1, emailed: 1 }, household: id },
      expiryLookupFailed: { error: thrown },
    });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([GUEST]);
    expect(await rows('SELECT COUNT(*) AS n FROM "invite" WHERE "email" = ?1', GUEST)).toBe(1);
  });
});
