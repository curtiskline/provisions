// The operator makes households (`household/create`) and deletes them (`household/delete`).
// Making one readies its list and emails the invitations; deleting one empties its list, then
// removes every row that belonged to it, and leaves every other household exactly as it was.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FIRST_HOUSEHOLD_ID } from "../../shared/household-rules.ts";
import { MAX_CREATE_ADDRESSES } from "../../worker/admin.ts";
import { inviteAsOperator } from "../../worker/households.ts";
import { op } from "../shared/op-helpers.ts";
import { admin, becomeMemberWith, memberKey } from "./admin-helpers.ts";
import {
  call,
  installFakePlunk,
  requestCode,
  resetDatabase,
  resetHousehold,
  syncRequest,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const NO_LIST = { ALLOWED_EMAILS: "" };
const SITE = { ...NO_LIST, APP_URL: "https://list.example.com" };
const OWNER = "alder-owner@example.com";
const GUEST = "alder-guest@example.com";
const OTHER_OWNER = "birch-owner@example.com";

const count = async (table: string, where = "") =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}" ${where}`).first<{ n: number }>())?.n;

type Created = {
  id: string;
  name: string;
  invitations: { email: string; outcome: string; reason?: string }[];
};

async function create(
  name: string,
  emails: unknown,
  settings: Record<string, unknown> = SITE,
): Promise<{ status: number; body: Created & { error?: string } }> {
  const res = await admin("/household/create", { name, emails }, { env: settings as never });
  return { status: res.status, body: (await res.json()) as Created & { error?: string } };
}

async function nothingMade() {
  for (const table of ["household", "member", "invite", "deployment_state"]) {
    expect(await count(table), table).toBe(0);
  }
  expect(plunk.calls).toEqual([]);
}

let logged: string[];
beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  vi.spyOn(console, "log").mockImplementation(capture);
});
afterEach(() => vi.restoreAllMocks());

describe("household create", () => {
  test("makes the household, readies its list, invites the addresses and emails exactly them", async () => {
    const { status, body } = await create("Alder Family", [OWNER, GUEST]);
    expect(status).toBe(200);
    expect(body).toEqual({
      id: FIRST_HOUSEHOLD_ID,
      name: "Alder Family",
      invitations: [
        { email: OWNER, outcome: "emailed" },
        { email: GUEST, outcome: "emailed" },
      ],
    });
    const row = await env.DB.prepare('SELECT "name" FROM "household" WHERE "id" = ?1')
      .bind(body.id)
      .first<{ name: string }>();
    expect(row?.name).toBe("Alder Family");
    const invites = (
      await env.DB.prepare('SELECT "email", "role", "void" FROM "invite" ORDER BY "email"').all()
    ).results;
    expect(invites).toEqual([
      { email: GUEST, role: "member", void: 0 },
      { email: OWNER, role: "owner", void: 0 },
    ]);
    const status2 = await env.HOUSEHOLD.getByName(body.id).adminStatus();
    expect(status2).toMatchObject({ state: "ready", hasData: false });
    expect(plunk.calls.map((c) => c.payload.to).sort()).toEqual([GUEST, OWNER].sort());
    expect(plunk.calls[0]?.payload.subject).toBe("You're invited to a shopping list on Provisions");
    expect(plunk.calls[0]?.payload.body).toContain("You have been invited to the shopping list");
  });

  test("the first household of a fresh deployment gets the id `household`, the next a random one", async () => {
    const first = await create("Alder Family", [OWNER]);
    const second = await create("Birch Family", [OTHER_OWNER]);
    expect(first.body.id).toBe(FIRST_HOUSEHOLD_ID);
    expect(second.status).toBe(200);
    expect(second.body.id).not.toBe(FIRST_HOUSEHOLD_ID);
    expect(second.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await env.HOUSEHOLD.getByName(second.body.id).adminStatus()).toMatchObject({
      state: "ready",
    });
  });

  test("an upgraded deployment (allow-list, accounts, no household yet) gets the old family's household first, keeping `household`", async () => {
    const stamp = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES ('u-old', '', 'old-family@example.com', 1, ?1, ?1)`,
    )
      .bind(stamp)
      .run();
    const { status, body } = await create("Birch Family", [OTHER_OWNER], {
      ...SITE,
      ALLOWED_EMAILS: "old-family@example.com",
    });
    expect(status).toBe(200);
    expect(body.id).not.toBe(FIRST_HOUSEHOLD_ID);
    const old = await env.DB.prepare(
      `SELECT h."name" AS name, u."email" AS email FROM "household" h
         JOIN "member" m ON m."household_id" = h."id" JOIN "user" u ON u."id" = m."user_id"
        WHERE h."id" = ?1`,
    )
      .bind(FIRST_HOUSEHOLD_ID)
      .first<{ name: string; email: string }>();
    expect(old).toEqual({ name: "Household", email: "old-family@example.com" });
    expect(await count("household")).toBe(2);
  });

  test("an address that already belongs somewhere is void and is not emailed", async () => {
    await create("Alder Family", [OWNER]);
    await becomeMemberWith(OWNER, NO_LIST);
    plunk.calls = [];
    // Later addresses may be void; the first one (the owner) may not.
    const { status, body } = await create("Birch Family", [OTHER_OWNER, OWNER]);
    expect(status).toBe(200);
    expect(body.invitations).toEqual([
      { email: OTHER_OWNER, outcome: "emailed" },
      { email: OWNER, outcome: "void" },
    ]);
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([OTHER_OWNER]);
  });

  test("an owner's address that is already a member, or already invited by the operator, is refused and nothing is left", async () => {
    const alder = await create("Alder Family", [OWNER]);
    await becomeMemberWith(OWNER, NO_LIST);
    // (The operator's `invite` route no longer works for a household with members, so this is the
    // rule it used: an operator-made invitation the address already holds.)
    const invited = await inviteAsOperator(env.DB, alder.body.id, GUEST);
    expect(invited.outcome).toBe("invited");
    plunk.calls = [];
    const before = [
      await count("household"),
      await count("member"),
      await count("invite"),
      await count("invite", 'WHERE "cancelled_at" IS NOT NULL'),
    ];
    for (const first of [OWNER, GUEST]) {
      const { status, body } = await create("Birch Family", [first, OTHER_OWNER]);
      expect(status, first).toBe(409);
      expect(body.error).toBe("owner_unusable");
    }
    expect([
      await count("household"),
      await count("member"),
      await count("invite"),
      await count("invite", 'WHERE "cancelled_at" IS NOT NULL'),
    ]).toEqual(before);
    expect(plunk.calls).toEqual([]);
  });

  test("an owner's address refused on a fresh deployment leaves no marker, so the next household is still the first", async () => {
    const { status } = await create("Alder Family", ["a@example.com", "b@example.com"]);
    expect(status).toBe(200);
    await env.DB.prepare('DELETE FROM "household"').run();
    await env.DB.prepare('DELETE FROM "deployment_state"').run();
    await env.DB.prepare('DELETE FROM "invite"').run();
    const bad = await create("Alder Family", ["not an address"]);
    expect(bad.status).toBe(400);
    expect(await count("deployment_state")).toBe(0);
  });

  test("addresses are normalised and repeats are one invitation, answered in the order given", async () => {
    const { body } = await create("Alder Family", ["  Alder-Owner@Example.com ", GUEST, OWNER]);
    expect(body.invitations.map((i) => i.email)).toEqual([OWNER, GUEST]);
    expect(await count("invite")).toBe(2);
    expect(plunk.calls).toHaveLength(2);
  });

  test.each([
    ["no site address", { ...NO_LIST }, "no-site-address"],
    ["email switched off", { ...SITE, EMAIL_SENDING: "off" }, "sending-off"],
  ])(
    "with %s the household and invitations exist, nothing is sent, and the answer says why",
    async (_name, settings, reason) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const { status, body } = await create("Alder Family", [OWNER], settings);
      expect(status).toBe(200);
      expect(body.invitations).toEqual([{ email: OWNER, outcome: "not-emailed", reason }]);
      expect(await count("invite", 'WHERE "void" = 0')).toBe(1);
      expect(plunk.calls).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  test("a send that fails is reported as failed and the invitation stays", async () => {
    plunk.mode = 500;
    const { status, body } = await create("Alder Family", [OWNER]);
    expect(status).toBe(200);
    expect(body.invitations).toEqual([{ email: OWNER, outcome: "not-emailed", reason: "failed" }]);
    expect(await count("invite")).toBe(1);
  });

  test("when the household's list cannot be made ready, every row is taken back and nothing is sent", async () => {
    const broken = {
      getByName: () => ({ adminInit: async () => ({ ok: false, error: "internal" }) }),
    };
    const res = await admin(
      "/household/create",
      { name: "Alder Family", emails: [OWNER, GUEST] },
      { env: { ...SITE, HOUSEHOLD: broken } as never },
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    await nothingMade();
    // Nothing is left behind, so the next household is again the first one.
    const again = await create("Alder Family", [OWNER]);
    expect(again.body.id).toBe(FIRST_HOUSEHOLD_ID);
  });

  test("a failed attempt on a deployment that already has a household leaves that household alone", async () => {
    await create("Alder Family", [OWNER]);
    plunk.calls = [];
    const before = JSON.stringify(
      (await env.DB.prepare('SELECT * FROM "invite" ORDER BY "id"').all()).results,
    );
    const broken = {
      getByName: () => ({ adminInit: async () => ({ ok: false, error: "internal" }) }),
    };
    const res = await admin(
      "/household/create",
      { name: "Birch Family", emails: [OTHER_OWNER] },
      { env: { ...SITE, HOUSEHOLD: broken } as never },
    );
    expect(res.status).toBe(500);
    expect(await count("household")).toBe(1);
    expect(await count("deployment_state")).toBe(1);
    expect(
      JSON.stringify((await env.DB.prepare('SELECT * FROM "invite" ORDER BY "id"').all()).results),
    ).toBe(before);
    expect(plunk.calls).toEqual([]);
  });

  test.each([
    ["an empty name", "", [OWNER], "invalid_name"],
    ["a name with markup", "<b>Home</b>", [OWNER], "invalid_name"],
    ["a name that is too long", "A".repeat(41), [OWNER], "invalid_name"],
    ["a name that is not text", 7, [OWNER], "invalid_name"],
    ["no addresses", "Alder Family", [], "no_addresses"],
    ["addresses that are not a list", "Alder Family", OWNER, "no_addresses"],
    ["an address that is not one", "Alder Family", ["not-an-address"], "invalid_address"],
    ["an address that is not text", "Alder Family", [OWNER, 5], "invalid_address"],
    [
      `${MAX_CREATE_ADDRESSES + 1} addresses`,
      "Alder Family",
      Array.from({ length: MAX_CREATE_ADDRESSES + 1 }, (_, i) => `person${i}@example.com`),
      "too_many_addresses",
    ],
  ])("is refused for %s: 400, nothing made, nothing sent", async (_what, name, emails, code) => {
    const res = await admin("/household/create", { name, emails }, { env: SITE as never });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: code });
    await nothingMade();
  });

  test("exactly the most addresses is accepted", async () => {
    const emails = Array.from({ length: MAX_CREATE_ADDRESSES }, (_, i) => `person${i}@example.com`);
    const { status, body } = await create("Alder Family", emails);
    expect(status).toBe(200);
    expect(body.invitations).toHaveLength(MAX_CREATE_ADDRESSES);
  });

  test("a body that is not JSON, or has no fields, is refused", async () => {
    const res = await admin("/household/create", undefined, {
      rawBody: "{nope",
      env: SITE as never,
    });
    expect(res.status).toBe(400);
    const empty = await admin("/household/create", {}, { env: SITE as never });
    expect(empty.status).toBe(400);
    await nothingMade();
  });

  test("the log has the household id and counts, never an address or the name", async () => {
    await create("Alder Family", [OWNER, GUEST]);
    const text = logged.join("\n");
    expect(text).toContain("household-create");
    for (const secret of [OWNER, GUEST, "Alder Family", "list.example.com"]) {
      expect(text, secret).not.toContain(secret);
    }
  });
});

// ---- delete -------------------------------------------------------------------------------------

interface Household {
  id: string;
  owner: string;
  cookie: string;
  item: string;
}

const NOW = Date.now();

/** A household made through the route, with a signed-in owner, a connector key and one item. */
async function populated(name: string, owner: string, item: string): Promise<Household> {
  const { body } = await create(name, [owner]);
  const cookie = await becomeMemberWith(owner, NO_LIST);
  await memberKey(owner);
  const state = await env.HOUSEHOLD.getByName(body.id).adminStatus();
  if ("error" in state) throw new Error(state.error);
  const pushed = await call("/api/sync", {
    cookie,
    env: NO_LIST as never,
    body: syncRequest(state.epoch, {
      deviceId: "phone-1",
      householdId: body.id,
      operations: [op.addTyped("phone-1", NOW, `add-${body.id}`, `item-${body.id}`, item)],
    }),
  });
  expect(pushed.status).toBe(200);
  // A request that names another household is answered 200 too, and applies nothing.
  expect(await pushed.json()).toMatchObject({ kind: "ok" });
  return { id: body.id, owner, cookie, item };
}

/** Every D1 row that belongs to a household, as text, so two moments can be compared. */
async function rowsOf(household: Household): Promise<string> {
  const q = async (sql: string, value: string) =>
    (await env.DB.prepare(sql).bind(value).all()).results;
  const { id, owner } = household;
  return JSON.stringify({
    household: await q('SELECT * FROM "household" WHERE "id" = ?1', id),
    member: await q('SELECT * FROM "member" WHERE "household_id" = ?1 ORDER BY "user_id"', id),
    invite: await q('SELECT * FROM "invite" WHERE "household_id" = ?1 ORDER BY "id"', id),
    user: await q('SELECT * FROM "user" WHERE lower("email") = ?1', owner),
    session: await q(
      'SELECT s.* FROM "session" s JOIN "user" u ON u."id" = s."userId" WHERE lower(u."email") = ?1',
      owner,
    ),
    key: await q(
      `SELECT k.* FROM "connector_user_key" k JOIN "user" u ON u."id" = k."user_id"
        WHERE lower(u."email") = ?1`,
      owner,
    ),
  });
}

const deleteIt = (
  id: string | null,
  confirm: unknown,
  settings: Record<string, unknown> = NO_LIST,
) =>
  admin(
    id === null ? "/household/delete" : `/household/delete?household=${id}`,
    { confirm },
    {
      env: settings as never,
    },
  );

describe("household delete", () => {
  test("empties the list, removes every row of that household and leaves the other household as it was", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    const b = await populated("Birch Family", OTHER_OWNER, "Blueberry tart");
    const otherBefore = await rowsOf(b);
    const otherStatus = await env.HOUSEHOLD.getByName(b.id).adminStatus();
    expect(await env.HOUSEHOLD.getByName(a.id).adminStatus()).toMatchObject({ hasData: true });

    const res = await deleteIt(a.id, a.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, members: 1 });

    // The object's data is gone, and the object still answers with an empty, valid list.
    expect(await env.HOUSEHOLD.getByName(a.id).adminStatus()).toMatchObject({
      state: "empty",
      hasData: false,
      sequence: 0,
      wiping: false,
    });
    // The rows: household, member, invitations, account, sessions, connector key.
    expect(await count("household", `WHERE "id" = '${a.id}'`)).toBe(0);
    expect(await count("member", `WHERE "household_id" = '${a.id}'`)).toBe(0);
    expect(await count("invite", `WHERE "household_id" = '${a.id}'`)).toBe(0);
    expect(await count("user", `WHERE lower("email") = '${OWNER}'`)).toBe(0);
    expect(await count("user")).toBe(1);
    expect(await count("account", `WHERE "userId" NOT IN (SELECT "id" FROM "user")`)).toBe(0);
    // Only the other household's key is left, in either table.
    expect(await count("connector_user_key")).toBe(1);
    expect(await count("connector_key")).toBe(0);
    const stale = await call("/api/session", { cookie: a.cookie, env: NO_LIST as never });
    expect(stale.status).toBe(401);
    // The other household: every row, and its object, as they were.
    expect(await rowsOf(b)).toBe(otherBefore);
    expect(await env.HOUSEHOLD.getByName(b.id).adminStatus()).toEqual(otherStatus);
    const stillIn = await call("/api/session", { cookie: b.cookie, env: NO_LIST as never });
    expect(stillIn.status).toBe(200);
  });

  test("a deleted household's object can be reached again and is a valid, empty list", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    expect((await deleteIt(a.id, a.id)).status).toBe(200);
    const stub = env.HOUSEHOLD.getByName(a.id);
    expect(await stub.adminInit()).toMatchObject({ ok: true, created: true });
    expect(await stub.adminStatus()).toMatchObject({ state: "ready", hasData: false });
  });

  test("a wrong confirm is a 400 and nothing is deleted", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    const b = await populated("Birch Family", OTHER_OWNER, "Blueberry tart");
    const before = [await rowsOf(a), await rowsOf(b)];
    for (const confirm of [b.id, "", "household-that-is-not", undefined, 7, a.id.toUpperCase()]) {
      const res = await deleteIt(a.id, confirm);
      expect(res.status, JSON.stringify(confirm)).toBe(400);
      expect(await res.json()).toEqual({ error: "confirm_mismatch" });
    }
    expect([await rowsOf(a), await rowsOf(b)]).toEqual(before);
    expect(await env.HOUSEHOLD.getByName(a.id).adminStatus()).toMatchObject({ hasData: true });
  });

  test("the household must be named in the query, even with only one household, and nothing is deleted", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    const before = await rowsOf(a);
    const res = await deleteIt(null, a.id);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "household_required" });
    const twice = await admin(
      `/household/delete?household=${a.id}&household=${a.id}`,
      { confirm: a.id },
      { env: NO_LIST as never },
    );
    expect(twice.status).toBe(400);
    expect(await rowsOf(a)).toBe(before);
    expect(await env.HOUSEHOLD.getByName(a.id).adminStatus()).toMatchObject({ hasData: true });
  });

  test("an unknown household is a 404 and no object is made", async () => {
    const res = await deleteIt("no-such-household", "no-such-household");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "no_household" });
  });

  test("running it twice is harmless", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    const b = await populated("Birch Family", OTHER_OWNER, "Blueberry tart");
    expect((await deleteIt(a.id, a.id)).status).toBe(200);
    const again = await deleteIt(a.id, a.id);
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "no_household" });
    expect(await count("household")).toBe(1);
    expect(await env.HOUSEHOLD.getByName(b.id).adminStatus()).toMatchObject({ hasData: true });
  });

  test("if the rows cannot be removed after the list was emptied, running it again finishes the job", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    const broken = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async () => {
            throw new Error("database unavailable");
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failed = await deleteIt(a.id, a.id, { ...NO_LIST, DB: broken });
    expect(failed.status).toBe(500);
    // The list is empty, the household and its people are still there.
    expect(await env.HOUSEHOLD.getByName(a.id).adminStatus()).toMatchObject({
      state: "empty",
      hasData: false,
    });
    expect(await count("household", `WHERE "id" = '${a.id}'`)).toBe(1);
    const finished = await deleteIt(a.id, a.id);
    expect(finished.status).toBe(200);
    expect(await count("household")).toBe(0);
    expect(await count("user")).toBe(0);
  });

  test("an emptied household is not sent codes, and its people cannot sign in", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    await deleteIt(a.id, a.id);
    plunk.calls = [];
    await requestCode(OWNER, { env: NO_LIST as never });
    expect(plunk.calls).toEqual([]);
  });

  test("the log has the household id and counts, never an address or a name", async () => {
    const a = await populated("Alder Family", OWNER, "Apricot jam");
    logged.length = 0;
    await deleteIt(a.id, a.id);
    const text = logged.join("\n");
    expect(text).toContain("household-delete");
    for (const secret of [OWNER, "Alder Family", "Apricot jam"]) {
      expect(text, secret).not.toContain(secret);
    }
  });
});

describe("household create refuses to adopt an existing list, and undoes a throw", () => {
  const seed: Record<string, string> = {
    "one item": "INSERT INTO items (id, data) VALUES ('i1', '{}')",
    "only history (a purchase)":
      "INSERT INTO purchases (id, item_id, date) VALUES ('p1', 'i1', '2026-01-01')",
    "only a custom store": "INSERT INTO stores (id, data) VALUES ('s1', '{}')",
    "only an applied change": "INSERT INTO op_log VALUES ('o1', 'd1', NULL, 1, 'applied')",
  };
  test.each(Object.keys(seed))(
    "on a deployment whose first-id list holds data (%s), nothing is made and the old list is untouched",
    async (what) => {
      // What an upgraded single-household deployment looks like before any request: no marker, an
      // empty allow-list, and an object that is already ready and holds the old family's list.
      const stub = env.HOUSEHOLD.getByName(FIRST_HOUSEHOLD_ID);
      expect(await stub.adminInit()).toMatchObject({ ok: true, created: true });
      await runInDurableObject(stub, (_i, state) => {
        state.storage.sql.exec(seed[what] as string);
      });
      const before = await stub.adminStatus();
      const { status, body } = await create("Birch Family", [OTHER_OWNER]);
      expect(status).toBe(409);
      expect(body.error).toBe("holds_earlier_list");
      await nothingMade();
      expect(await stub.adminStatus()).toEqual(before);
      expect(before).toMatchObject({ state: "ready", hasData: true });
    },
  );

  test("a retry after a lost answer succeeds: a ready object that holds nothing is the new household's list", async () => {
    // The first attempt made the object ready, then its answer was lost and its rows were taken back.
    const stub = env.HOUSEHOLD.getByName(FIRST_HOUSEHOLD_ID);
    expect(await stub.adminInit()).toMatchObject({ ok: true, created: true });
    expect(await stub.adminStatus()).toMatchObject({ state: "ready", hasData: false });
    const { status, body } = await create("Birch Family", [OTHER_OWNER]);
    expect(status).toBe(200);
    expect(body.id).toBe(FIRST_HOUSEHOLD_ID);
  });

  test("a status that cannot be read is a refusal", async () => {
    const odd = {
      getByName: () => ({
        adminInit: async () => ({ ok: true, created: false, epoch: "e" }),
        adminStatus: async () => ({ error: "internal" }),
      }),
    };
    const { status, body } = await create("Birch Family", [OTHER_OWNER], {
      ...SITE,
      HOUSEHOLD: odd,
    });
    expect(status).toBe(409);
    expect(body.error).toBe("holds_earlier_list");
    await nothingMade();
  });

  test("an object that reports data it did not create is refused the same way", async () => {
    const holding = {
      getByName: () => ({ adminInit: async () => ({ ok: false, error: "has_data" }) }),
    };
    const { status, body } = await create("Birch Family", [OTHER_OWNER], {
      ...SITE,
      HOUSEHOLD: holding,
    });
    expect(status).toBe(409);
    expect(body.error).toBe("holds_earlier_list");
    await nothingMade();
  });

  test("a genuinely fresh deployment always reports created, so the first household is made", async () => {
    const { status, body } = await create("Birch Family", [OTHER_OWNER]);
    expect(status).toBe(200);
    expect(body.id).toBe(FIRST_HOUSEHOLD_ID);
  });

  test("an object call that throws takes everything back, and the next household is again the first", async () => {
    const throwing = {
      getByName: () => ({
        adminInit: async () => {
          throw new Error("object unreachable");
        },
      }),
    };
    const { status, body } = await create("Alder Family", [OWNER], {
      ...SITE,
      HOUSEHOLD: throwing,
    });
    expect(status).toBe(500);
    expect(body.error).toBe("internal");
    await nothingMade();
    expect((await create("Alder Family", [OWNER])).body.id).toBe(FIRST_HOUSEHOLD_ID);
  });
});

// ---- invite ------------------------------------------------------------------------------------

describe("invite sends the invitation email", () => {
  const invite = async (email: string, settings: Record<string, unknown> = SITE, id?: string) => {
    const res = await admin(
      id === undefined ? "/invite" : `/invite?household=${id}`,
      { email },
      { env: settings as never },
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  test("an invitation that is usable is emailed, and the operator is told", async () => {
    await create("Alder Family", [OWNER]);
    plunk.calls = [];
    const { status, body } = await invite(GUEST);
    expect(status).toBe(200);
    expect(body).toMatchObject({ usable: true, emailed: true });
    expect(body).not.toHaveProperty("reason");
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([GUEST]);
    expect(plunk.calls[0]?.payload.body).toContain("Alder Family");
  });

  test.each([
    ["no site address", { ...NO_LIST }, "no-site-address"],
    ["email switched off", { ...SITE, EMAIL_SENDING: "off" }, "sending-off"],
  ])(
    "with %s the invitation exists, nothing is sent and the reason is given",
    async (_name, settings, reason) => {
      await create("Alder Family", [OWNER]);
      plunk.calls = [];
      const { body } = await invite(GUEST, settings);
      expect(body).toMatchObject({ usable: true, emailed: false, reason });
      expect(plunk.calls).toEqual([]);
      expect(await count("invite", `WHERE "email" = '${GUEST}' AND "void" = 0`)).toBe(1);
    },
  );

  test("a failed send says failed and keeps the invitation", async () => {
    await create("Alder Family", [OWNER]);
    plunk.mode = 503;
    const { body } = await invite(GUEST);
    expect(body).toMatchObject({ usable: true, emailed: false, reason: "failed" });
    expect(await count("invite", `WHERE "email" = '${GUEST}'`)).toBe(1);
  });

  test("a void invitation (the address already holds a usable one) is not emailed, and the operator is told it is void", async () => {
    // The household has no members yet (so the operator's invite is allowed) and OWNER already holds
    // the operator's invitation made by `create`.
    await create("Alder Family", [OWNER]);
    plunk.calls = [];
    const { body } = await invite(OWNER);
    expect(body).toMatchObject({ usable: false, emailed: false, reason: "void" });
    expect(plunk.calls).toEqual([]);
  });

  test("a stored name that is not fit for an email is refused, and nothing is sent", async () => {
    await create("Alder Family", [OWNER]);
    await env.DB.prepare('UPDATE "household" SET "name" = ?1').bind("https://evil.example").run();
    plunk.calls = [];
    const { body } = await invite(GUEST);
    expect(body).toMatchObject({ usable: true, emailed: false, reason: "refused-name" });
    expect(plunk.calls).toEqual([]);
  });

  test("the answer to the operator is the only place the reason appears", async () => {
    await create("Alder Family", [OWNER]);
    await invite(GUEST, { ...NO_LIST });
    const text = logged.join("\n");
    expect(text).not.toContain(GUEST);
    expect(text).not.toContain("Alder Family");
  });
});

describe("an allow-list that does not name the address", () => {
  const LIST = { ...SITE, ALLOWED_EMAILS: "alder-owner@example.com" };

  test("invite does not email an address the list would refuse, and says so", async () => {
    await create("Alder Family", [OWNER], LIST);
    plunk.calls = [];
    const res = await admin("/invite", { email: GUEST }, { env: LIST as never });
    expect(await res.json()).toMatchObject({
      usable: true,
      listed: false,
      emailed: false,
      reason: "not-listed",
    });
    expect(plunk.calls).toEqual([]);
    // A listed address is still emailed.
    const listed = await admin(
      "/invite",
      { email: "alder-owner@example.com" },
      { env: LIST as never },
    );
    expect(listed.status).toBe(200);
  });

  test("household create does not email addresses the list would refuse, and says why for each", async () => {
    // (An address the list names was already invited by the upgrade step, so it comes out void.)
    const refusing = { ...SITE, ALLOWED_EMAILS: "someone-else@example.com" };
    const { status, body } = await create("Alder Family", [OWNER, GUEST], refusing);
    expect(status).toBe(200);
    expect(body.invitations).toEqual([
      { email: OWNER, outcome: "not-emailed", reason: "not-listed" },
      { email: GUEST, outcome: "not-emailed", reason: "not-listed" },
    ]);
    expect(plunk.calls).toEqual([]);
  });
});

describe("household create: the owner check comes first, and a failed rollback is not hidden", () => {
  test("a refused owner leaves another household's member-made invitation for the batch's other address usable", async () => {
    await create("Alder Family", [OWNER]);
    await becomeMemberWith(OWNER, NO_LIST);
    // A member of the first household has invited GUEST (a member-made invitation, usable).
    await env.DB.prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at","void")
       SELECT 'inv-x', ?1, ?2, 'member', "user_id", ?3, ?4, 0 FROM "member" LIMIT 1`,
    )
      .bind(GUEST, FIRST_HOUSEHOLD_ID, Date.now(), Date.now() + 86_400_000)
      .run();
    const usable = () =>
      count("invite", `WHERE "email" = '${GUEST}' AND "cancelled_at" IS NULL AND "void" = 0`);
    expect(await usable()).toBe(1);
    plunk.calls = [];
    const { status, body } = await create("Birch Family", [OWNER, GUEST]);
    expect(status).toBe(409);
    expect(body.error).toBe("owner_unusable");
    expect(await usable()).toBe(1);
    expect(await count("household")).toBe(1);
    expect(plunk.calls).toEqual([]);
  });

  test("when the rollback itself fails the answer says so, and the log does not claim it was done", async () => {
    const real = env.DB;
    let armed = false;
    const doubled = new Proxy(real, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === "batch") {
          return (statements: D1PreparedStatement[]) =>
            armed ? Promise.reject(new Error("db down")) : target.batch(statements);
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
    const failing = {
      getByName: () => ({
        adminInit: async () => {
          armed = true;
          throw new Error("object unreachable");
        },
      }),
    };
    const res = await admin(
      "/household/create",
      { name: "Alder Family", emails: [OWNER] },
      { env: { ...SITE, HOUSEHOLD: failing, DB: doubled } as never },
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "rollback_failed" });
    // The half-made household is still there, as the answer warns.
    expect(await count("household")).toBe(1);
    const line = logged.find((l) => l.includes("household-create")) ?? "";
    expect(line).toContain('"rolledBack":0');
    expect(line).not.toContain('"rolledBack":1');
  });
});
