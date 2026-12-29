// A Claude connector key belongs to a member: made, replaced and revoked from Settings (the member
// routes), looked up by user -> member -> household, and deleted with the membership. The operator
// can list and revoke within one household and cannot make one. Migration 0004 carries the old
// by-address keys over and leaves the old table in place.

import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CONNECTOR_KEY_PATTERN } from "../../shared/connector-key.ts";
import {
  authenticateKey,
  claimKeySlot,
  generateKey,
  hashKey,
  MAX_KEYS_PER_DAY,
} from "../../worker/connector-keys.ts";
import { FRESH_SESSION_MS } from "../../worker/household-routes.ts";
import {
  createHousehold,
  deleteHouseholdRows,
  ensureFirstHousehold,
  inviteAsOperator,
  removeMember,
} from "../../worker/households.ts";
import { admin, becomeMemberWith, memberKey } from "./admin-helpers.ts";
import { call, installFakePlunk, resetDatabase, resetHousehold } from "./helpers.ts";

installFakePlunk();
resetDatabase();
resetHousehold();

const NO_LIST = { ALLOWED_EMAILS: "" };
const ALDER = { name: "Alder Family", owner: "alder-owner@example.com" };
const BIRCH = { name: "Birch Family", owner: "birch-owner@example.com" };

interface Home {
  id: string;
  owner: string;
  cookie: string;
}

async function makeHome(spec: { name: string; owner: string }): Promise<Home> {
  const made = await createHousehold(env.DB, spec.name, [spec.owner], "");
  if (made.outcome !== "created") throw new Error(made.outcome);
  return { id: made.id, owner: spec.owner, cookie: await becomeMemberWith(spec.owner, NO_LIST) };
}

async function addMember(home: Home, email: string): Promise<string> {
  const made = await inviteAsOperator(env.DB, home.id, email);
  if (made.outcome !== "invited") throw new Error(made.outcome);
  return becomeMemberWith(email, NO_LIST);
}

const userId = async (email: string) =>
  (
    await env.DB.prepare('SELECT "id" FROM "user" WHERE lower("email") = ?1')
      .bind(email)
      .first<{ id: string }>()
  )?.id as string;

const keyRoute = (cookie: string, method: "GET" | "POST" = "POST", path = "") =>
  call(`/api/household/connector-key${path}`, {
    cookie,
    env: NO_LIST,
    ...(method === "POST" ? { body: {} } : {}),
  });
const makeKey = (cookie: string) => keyRoute(cookie);
const readKey = (cookie: string) => keyRoute(cookie, "GET");
const revokeKey = (cookie: string) => keyRoute(cookie, "POST", "/revoke");

/** What the connector says to a tools/list made with this key. */
const mcp = (key: string, settings: Record<string, string> = NO_LIST) =>
  call("/api/mcp", {
    env: settings,
    origin: null,
    headers: { authorization: `Bearer ${key}`, accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });

const count = async (table: string, where = "1 = 1", ...binds: unknown[]) =>
  (
    await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n;

/** Sets when the user's sessions were created. */
async function ageSession(email: string, createdAt: number) {
  await env.DB.prepare(
    `UPDATE "session" SET "createdAt" = ?2, "updatedAt" = ?2
      WHERE "userId" = (SELECT "id" FROM "user" WHERE lower("email") = ?1)`,
  )
    .bind(email, new Date(createdAt).toISOString())
    .run();
}

const headersOf = (key: string) => new Headers({ authorization: `Bearer ${key}` });
const holderOf = (key: string, list = "") => authenticateKey(env.DB, list, headersOf(key));

/** Status, headers and body: what a client could tell two answers apart by. */
async function wire(res: Response): Promise<string> {
  const headers = [...res.headers.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify({ status: res.status, headers, body: await res.text() });
}

let logged: string[];
beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});
afterEach(() => vi.restoreAllMocks());

// ---- making, reading, replacing, revoking ---------------------------------------------------------

describe("a member's own key", () => {
  test("is made with a fresh session, shown once, never read back, and works for that member's household only", async () => {
    const alder = await makeHome(ALDER);
    const birch = await makeHome(BIRCH);
    expect(await (await readKey(alder.cookie)).json()).toEqual({
      exists: false,
      createdAt: null,
      lastUsedAt: null,
    });

    const res = await makeKey(alder.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const made = (await res.json()) as { key: string; replaced: boolean; createdAt: number };
    expect(Object.keys(made).sort()).toEqual(["createdAt", "key", "replaced"]);
    expect(made.key).toMatch(CONNECTOR_KEY_PATTERN);
    expect(made.replaced).toBe(false);

    // Reading never returns it, in any field, and the table holds only its hash.
    const readText = await (await readKey(alder.cookie)).text();
    expect(readText).not.toContain(made.key);
    expect(readText).not.toContain(await hashKey(made.key));
    expect(JSON.parse(readText)).toEqual({
      exists: true,
      createdAt: made.createdAt,
      lastUsedAt: null,
    });
    expect(
      JSON.stringify((await env.DB.prepare('SELECT * FROM "connector_user_key"').all()).results),
    ).not.toContain(made.key);

    // It works, and for ALDER's household only.
    expect((await mcp(made.key)).status).toBe(200);
    expect((await holderOf(made.key))?.household).toBe(alder.id);
    const theirs = (await (await makeKey(birch.cookie)).json()) as { key: string };
    expect((await holderOf(theirs.key))?.household).toBe(birch.id);
    // ...and another member's reading says nothing about it.
    const birchView = await (await readKey(birch.cookie)).json();
    expect(birchView).toMatchObject({ exists: true });
    expect(JSON.stringify(birchView)).not.toContain(made.key);
    // Making one is not a read of anyone else's: the first key is still alder's.
    expect((await holderOf(made.key))?.household).toBe(alder.id);
  });

  test("the household is the member's CURRENT one, read at the moment of the call", async () => {
    const alder = await makeHome(ALDER);
    const birch = await makeHome(BIRCH);
    const key = await memberKey(ALDER.owner);
    expect((await holderOf(key))?.household).toBe(alder.id);
    await env.DB.prepare('UPDATE "member" SET "household_id" = ?2 WHERE "user_id" = ?1')
      .bind(await userId(ALDER.owner), birch.id)
      .run();
    expect((await holderOf(key))?.household).toBe(birch.id);
  });

  test("a session older than 24 hours gets confirm and makes nothing; revoking works with it", async () => {
    const alder = await makeHome(ALDER);
    await ageSession(ALDER.owner, Date.now() - FRESH_SESSION_MS - 60 * 60 * 1000);
    const res = await makeKey(alder.cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "confirm" });
    expect(await count("connector_user_key")).toBe(0);
    // The refused try cost nothing from the day's allowance.
    expect(await count("connector_key_request")).toBe(0);

    // A key made earlier can still be revoked and read with the old session.
    const key = await memberKey(ALDER.owner);
    expect((await mcp(key)).status).toBe(200);
    expect(await (await readKey(alder.cookie)).json()).toMatchObject({ exists: true });
    const revoked = await revokeKey(alder.cookie);
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ ok: true });
    expect((await mcp(key)).status).toBe(401);

    // The age counts from when the session was CREATED: a session just inside 24 hours is fresh.
    await ageSession(ALDER.owner, Date.now() - FRESH_SESSION_MS + 60_000);
    expect((await makeKey(alder.cookie)).status).toBe(200);
  });

  test("a second create replaces the first: the first stops working at once", async () => {
    const alder = await makeHome(ALDER);
    const first = (await (await makeKey(alder.cookie)).json()) as { key: string };
    expect((await mcp(first.key)).status).toBe(200);
    const second = (await (await makeKey(alder.cookie)).json()) as {
      key: string;
      replaced: boolean;
    };
    expect(second.replaced).toBe(true);
    expect(second.key).not.toBe(first.key);
    expect((await mcp(first.key)).status).toBe(401);
    expect((await mcp(second.key)).status).toBe(200);
    expect(await count("connector_user_key")).toBe(1);
  });

  test("replacing also deletes a row the old table holds for the address", async () => {
    const alder = await makeHome(ALDER);
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(ALDER.owner, "stale-hash")
      .run();
    await makeKey(alder.cookie);
    expect(await count("connector_key")).toBe(0);
  });

  test("revoke stops the key at once, deletes it from both tables, and answers the same with no key", async () => {
    const alder = await makeHome(ALDER);
    const key = ((await (await makeKey(alder.cookie)).json()) as { key: string }).key;
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(ALDER.owner, "stale-hash")
      .run();
    const first = await revokeKey(alder.cookie);
    expect(await first.json()).toEqual({ ok: true });
    expect((await mcp(key)).status).toBe(401);
    expect(await count("connector_user_key")).toBe(0);
    expect(await count("connector_key")).toBe(0);
    expect(await wire(await revokeKey(alder.cookie))).toBe(
      await wire(await revokeKey(alder.cookie)),
    );
    expect(await (await readKey(alder.cookie)).json()).toMatchObject({ exists: false });
  });

  test("the routes need a session, the app's own origin, and the cross-site guard applies", async () => {
    for (const [method, path] of [
      ["GET", ""],
      ["POST", ""],
      ["POST", "/revoke"],
    ] as const) {
      const bare = await call(`/api/household/connector-key${path}`, {
        env: NO_LIST,
        ...(method === "POST" ? { body: {} } : {}),
      });
      expect(bare.status, `${method} ${path}`).toBe(401);
    }
    const alder = await makeHome(ALDER);
    const crossSite = await call("/api/household/connector-key", {
      cookie: alder.cookie,
      env: NO_LIST,
      origin: "https://evil.example.com",
      body: {},
    });
    expect(crossSite.status).toBe(403);
    expect(await count("connector_user_key")).toBe(0);
  });

  test("at most five keys are made per member per day, counted in D1, and the limit is the member's own", async () => {
    const alder = await makeHome(ALDER);
    const other = await addMember(alder, "alder-second@example.com");
    for (let n = 0; n < MAX_KEYS_PER_DAY; n++) {
      expect((await makeKey(alder.cookie)).status, `creation ${n + 1}`).toBe(200);
    }
    const before = (await env.DB.prepare('SELECT "key_hash" FROM "connector_user_key"').all())
      .results;
    const sixth = await makeKey(alder.cookie);
    expect(sixth.status).toBe(409);
    expect(await sixth.json()).toEqual({ error: "limit" });
    // The key stands as it was; nothing was replaced.
    expect(
      (await env.DB.prepare('SELECT "key_hash" FROM "connector_user_key"').all()).results,
    ).toEqual(before);
    expect(await count("connector_key_request", '"user_id" = ?1', await userId(ALDER.owner))).toBe(
      MAX_KEYS_PER_DAY,
    );
    // Another member has a budget of their own.
    expect((await makeKey(other)).status).toBe(200);
    // Revoking is not limited.
    expect((await revokeKey(alder.cookie)).status).toBe(200);
  });

  test("six creations at once for one member make exactly five keys and answer one limit", async () => {
    const alder = await makeHome(ALDER);
    const answers = await Promise.all(Array.from({ length: 6 }, () => makeKey(alder.cookie)));
    const statuses = answers.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 409]);
    const limited = answers.find((r) => r.status === 409);
    expect(await limited?.json()).toEqual({ error: "limit" });
    expect(await count("connector_key_request", '"user_id" = ?1', await userId(ALDER.owner))).toBe(
      MAX_KEYS_PER_DAY,
    );
    expect(await count("connector_user_key")).toBe(1);
  });

  test("the daily count is a rolling 24 hours and old rows are pruned", async () => {
    const alder = await makeHome(ALDER);
    const id = await userId(ALDER.owner);
    const t0 = 1_800_000_000_000;
    for (let n = 0; n < MAX_KEYS_PER_DAY; n++) {
      expect(await claimKeySlot(env.DB, id, t0)).toBe(true);
    }
    const DAY = 24 * 60 * 60 * 1000;
    expect(await claimKeySlot(env.DB, id, t0 + 1000)).toBe(false);
    expect(await claimKeySlot(env.DB, id, t0 + DAY - 1)).toBe(false);
    // Exactly 24 hours after they were taken, they no longer count.
    expect(await claimKeySlot(env.DB, id, t0 + DAY)).toBe(true);
    // Rows older than a day are gone from the table once a later claim has run.
    expect(await claimKeySlot(env.DB, id, t0 + 3 * DAY)).toBe(true);
    expect(await count("connector_key_request")).toBe(1);
    expect(alder.id).toBeTruthy();
  });
});

// ---- the key dies with the membership --------------------------------------------------------------

describe("removing the membership removes the key", () => {
  test("removing a member deletes their key from both tables; the same address invited elsewhere has none", async () => {
    const alder = await makeHome(ALDER);
    const birch = await makeHome(BIRCH);
    const target = "shared-person@example.com";
    await addMember(alder, target);
    const key = await memberKey(target);
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(target, await hashKey(key))
      .run();
    await makeKeyRequestRow(target);
    expect((await mcp(key)).status).toBe(200);

    const removed = await call("/api/household/member/remove", {
      cookie: alder.cookie,
      env: NO_LIST,
      body: { email: target },
    });
    expect(removed.status).toBe(200);
    expect((await mcp(key)).status).toBe(401);
    expect(await count("connector_user_key")).toBe(0);
    expect(await count("connector_key")).toBe(0);
    expect(await count("connector_key_request")).toBe(0);

    // The same address is invited to ANOTHER household later: a new account, no key, and the old
    // key text stays dead.
    const cookie = await addMember(birch, target);
    expect(await (await readKey(cookie)).json()).toEqual({
      exists: false,
      createdAt: null,
      lastUsedAt: null,
    });
    expect((await mcp(key)).status).toBe(401);
    expect(await count("connector_user_key")).toBe(0);
  });

  test("deleting a household deletes its members' keys and leaves other households' alone", async () => {
    const alder = await makeHome(ALDER);
    const birch = await makeHome(BIRCH);
    await addMember(alder, "alder-second@example.com");
    const alderKeys = [await memberKey(ALDER.owner), await memberKey("alder-second@example.com")];
    const birchKey = await memberKey(BIRCH.owner);
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(ALDER.owner, "stale-hash")
      .run();
    const result = await deleteHouseholdRows(env.DB, alder.id);
    expect(result).toEqual({ householdDeleted: true, membersRemoved: 2 });
    for (const key of alderKeys) expect((await mcp(key)).status).toBe(401);
    expect(await count("connector_user_key")).toBe(1);
    expect(await count("connector_key")).toBe(0);
    expect((await mcp(birchKey)).status).toBe(200);
    expect((await holderOf(birchKey))?.household).toBe(birch.id);
  });

  test("removeMember by the operator's rule function removes both tables too", async () => {
    const alder = await makeHome(ALDER);
    await addMember(alder, "alder-second@example.com");
    const id = await userId("alder-second@example.com");
    const key = await memberKey("alder-second@example.com");
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind("alder-second@example.com", "stale-hash")
      .run();
    expect(await removeMember(env.DB, alder.id, id)).toBe("removed");
    expect((await mcp(key)).status).toBe(401);
    expect(await count("connector_user_key")).toBe(0);
    expect(await count("connector_key")).toBe(0);
  });
});

async function makeKeyRequestRow(email: string) {
  await env.DB.prepare(
    'INSERT INTO "connector_key_request" ("user_id","requested_at") VALUES (?1, ?2)',
  )
    .bind(await userId(email), Date.now())
    .run();
}

// ---- lookups read only the new table ---------------------------------------------------------------

describe("what a lookup reads", () => {
  test("a key present ONLY in the old table does not authenticate", async () => {
    await makeHome(ALDER);
    const key = generateKey();
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(ALDER.owner, await hashKey(key))
      .run();
    expect(await holderOf(key)).toBeNull();
    expect((await mcp(key)).status).toBe(401);
  });

  describe("the first-household step is reachable only through an old-table key", () => {
    const stamp = new Date().toISOString();
    const addUser = (id: string, email: string) =>
      env.DB.prepare(
        `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
         VALUES (?1, 'Person', ?2, 1, ?3, ?3)`,
      )
        .bind(id, email, stamp)
        .run();
    const addOldKey = async (email: string, key: string) =>
      env.DB.prepare(
        'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 5)',
      )
        .bind(email, await hashKey(key))
        .run();
    const TABLES = [
      "user",
      "member",
      "household",
      "deployment_state",
      "invite",
      "session",
      "connector_key",
      "connector_user_key",
      "connector_key_request",
      "code_request",
    ];
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(
          TABLES.map(async (t) => (await env.DB.prepare(`SELECT * FROM "${t}"`).all()).results),
        ),
      );

    test("an unknown well-formed key on a never-upgraded deployment answers 401 and changes nothing", async () => {
      await addUser("u-listed", "listed@example.com");
      await addUser("u-gone", "gone@example.com");
      const settings = { ALLOWED_EMAILS: "listed@example.com" };
      const before = await snapshot();
      const res = await mcp(generateKey(), settings);
      expect(res.status).toBe(401);
      expect(await count("household")).toBe(0);
      expect(await count("member")).toBe(0);
      expect(await count("deployment_state")).toBe(0);
      expect(await count("user")).toBe(2);
      expect(await snapshot()).toBe(before);
      // The same answer as any other refusal.
      expect(await wire(await mcp(generateKey(), settings))).toBe(await wire(res.clone()));
    });

    test("an old-table key on a never-upgraded deployment authenticates on its very first request", async () => {
      await addUser("u-listed", "listed@example.com");
      const key = generateKey();
      await addOldKey("listed@example.com", key);
      expect((await mcp(key, { ALLOWED_EMAILS: "listed@example.com" })).status).toBe(200);
      expect(await count("household")).toBe(1);
    });

    test("an old-table key whose address is not on the allow-list is refused and its rows are deleted", async () => {
      await addUser("u-listed", "listed@example.com");
      await addUser("u-gone", "gone@example.com");
      const key = generateKey();
      await addOldKey("gone@example.com", key);
      expect((await mcp(key, { ALLOWED_EMAILS: "listed@example.com" })).status).toBe(401);
      expect(await count("connector_key")).toBe(0);
      expect(await count("connector_user_key")).toBe(0);
      expect(await count("user", '"id" = ?1', "u-gone")).toBe(0);
    });

    test("an unknown key on an upgraded deployment writes nothing", async () => {
      await makeHome(ALDER);
      await memberKey(ALDER.owner);
      await addOldKey("someone@example.com", generateKey());
      const before = await snapshot();
      expect((await mcp(generateKey())).status).toBe(401);
      expect((await mcp(generateKey(), { ALLOWED_EMAILS: ALDER.owner })).status).toBe(401);
      expect(await snapshot()).toBe(before);
    });
  });

  test("a key whose user has no member row is refused exactly like an unknown key, and logs ids only", async () => {
    const alder = await makeHome(ALDER);
    const key = await memberKey(ALDER.owner);
    const id = await userId(ALDER.owner);
    await env.DB.prepare('DELETE FROM "member" WHERE "user_id" = ?1').bind(id).run();
    logged.length = 0;
    const refused = await wire(await mcp(key));
    const unknown = await wire(await mcp(generateKey()));
    expect(refused).toBe(unknown);
    expect(JSON.parse(refused)).toMatchObject({ status: 401 });
    // One line, with the user id and why; no address, no key, no household.
    const lines = logged.filter((l) => l.includes("connector.refused"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      event: "connector.refused",
      household: null,
      user: id,
      outcome: "not-a-member",
    });
    expect(logged.join("\n")).not.toContain("@");
    expect(logged.join("\n")).not.toContain(key);
    expect(alder.id).toBeTruthy();
  });

  test("an address the allow-list no longer permits is refused the same way, and works again when it is put back", async () => {
    await makeHome(ALDER);
    const key = await memberKey(ALDER.owner);
    const stale = { ALLOWED_EMAILS: "someone-else@example.com" };
    logged.length = 0;
    const refused = await wire(await mcp(key, stale));
    expect(refused).toBe(await wire(await mcp(generateKey(), stale)));
    expect(logged.filter((l) => l.includes("connector.refused")).map((l) => JSON.parse(l))).toEqual(
      [expect.objectContaining({ outcome: "not-permitted", household: null })],
    );
    expect(logged.join("\n")).not.toContain("@");
    expect((await mcp(key, { ALLOWED_EMAILS: ALDER.owner })).status).toBe(200);
  });
});

// ---- migration 0004 ---------------------------------------------------------------------------------

describe("migration 0004", () => {
  const migration = () => {
    const all = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] })
      .TEST_MIGRATIONS;
    const found = all.find((m) => m.name === "0004_connector_keys_by_user.sql");
    if (found === undefined) throw new Error("no migration 0004");
    return found.queries;
  };
  const run = async (queries: string[]) => {
    for (const query of queries) await env.DB.prepare(query).run();
  };
  const dropNew = async () => {
    await env.DB.prepare('DROP TABLE IF EXISTS "connector_user_key"').run();
    await env.DB.prepare('DROP TABLE IF EXISTS "connector_key_request"').run();
  };

  test("carries a member's key over unchanged, drops the rest, and leaves the old table and its lookup working", async () => {
    const alder = await makeHome(ALDER);
    await addMember(alder, "alder-second@example.com");
    // An account that is not a member (an orphan, as a half-finished sign-in leaves).
    const stamp = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES ('orphan-user', 'Orphan', 'orphan@example.com', 1, ?1, ?1)`,
    )
      .bind(stamp)
      .run();
    const memberKeyText = generateKey();
    const secondKeyText = generateKey();
    const orphanKeyText = generateKey();
    const strangerKeyText = generateKey();
    const seed = async (email: string, key: string, at: number, used: number | null) =>
      env.DB.prepare(
        'INSERT INTO "connector_key" ("email","key_hash","created_at","last_used_at") VALUES (?1, ?2, ?3, ?4)',
      )
        .bind(email, await hashKey(key), at, used)
        .run();
    await seed(ALDER.owner, memberKeyText, 1_700_000_000_000, 1_700_000_500_000);
    await seed("alder-second@example.com", secondKeyText, 1_700_000_100_000, null);
    await seed("orphan@example.com", orphanKeyText, 1_700_000_200_000, null);
    await seed("stranger@example.com", strangerKeyText, 1_700_000_300_000, null);
    const oldRows = (await env.DB.prepare('SELECT * FROM "connector_key" ORDER BY "email"').all())
      .results;

    // The database as the earlier migrations leave it: no new tables yet.
    await dropNew();
    try {
      // The old code's lookup works against the old table (the deploy window).
      const oldLookup = (hash: string) =>
        env.DB.prepare('SELECT "email" FROM "connector_key" WHERE "key_hash" = ?1')
          .bind(hash)
          .first<{ email: string }>();
      expect((await oldLookup(await hashKey(memberKeyText)))?.email).toBe(ALDER.owner);

      await run(migration());

      const carried = (
        await env.DB.prepare(
          `SELECT k.*, lower(u."email") AS email FROM "connector_user_key" k
             JOIN "user" u ON u."id" = k."user_id" ORDER BY email`,
        ).all<{
          email: string;
          key_hash: string;
          created_at: number;
          last_used_at: number | null;
        }>()
      ).results;
      expect(carried.map((r) => r.email)).toEqual([ALDER.owner, "alder-second@example.com"]);
      expect(carried[0]).toMatchObject({
        key_hash: await hashKey(memberKeyText),
        created_at: 1_700_000_000_000,
        last_used_at: 1_700_000_500_000,
      });
      expect(carried[1]).toMatchObject({
        key_hash: await hashKey(secondKeyText),
        created_at: 1_700_000_100_000,
        last_used_at: null,
      });
      // The same key text authenticates, in the member's household.
      expect((await holderOf(memberKeyText))?.household).toBe(alder.id);
      expect((await holderOf(secondKeyText))?.household).toBe(alder.id);
      // No account, and an account with no membership: not carried, and they do not authenticate.
      expect(await count("connector_user_key")).toBe(2);
      expect(await holderOf(orphanKeyText)).toBeNull();
      expect(await holderOf(strangerKeyText)).toBeNull();
      // The old table still holds every row, byte for byte, and the old lookup still works.
      expect(
        (await env.DB.prepare('SELECT * FROM "connector_key" ORDER BY "email"').all()).results,
      ).toEqual(oldRows);
      expect((await oldLookup(await hashKey(orphanKeyText)))?.email).toBe("orphan@example.com");
      // A row can never be there twice: one key per user.
      expect(await count("connector_key_request")).toBe(0);
    } finally {
      // The test database must end with the new tables whatever happened above.
      await dropNew();
      await run(migration());
    }
  });

  test("it only adds: no alter, drop or delete, and the old table is not changed", () => {
    const text = migration()
      .map((q) => q.replace(/--.*$/gm, ""))
      .join("\n")
      .toLowerCase();
    expect(text).not.toMatch(/\b(alter|drop|delete|update)\b/);
    expect(text).not.toMatch(/insert (or ignore )?into "connector_key"/);
  });

  test("a deployment upgraded from one household: the keys of the listed members are carried when the first household is made, the rest are deleted", async () => {
    // The state after migrations 0001 to 0004 on a pre-household deployment: accounts and old keys,
    // no household yet (migration 0004 ran when there was no member to carry a key for).
    const stamp = new Date().toISOString();
    const user = (id: string, email: string) =>
      env.DB.prepare(
        `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
         VALUES (?1, 'Person', ?2, 1, ?3, ?3)`,
      )
        .bind(id, email, stamp)
        .run();
    await user("u-listed", "listed@example.com");
    await user("u-gone", "gone@example.com");
    const listedKey = generateKey();
    const goneKey = generateKey();
    for (const [email, key] of [
      ["listed@example.com", listedKey],
      ["gone@example.com", goneKey],
    ] as const) {
      await env.DB.prepare(
        'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 5)',
      )
        .bind(email, await hashKey(key))
        .run();
    }
    // The first request that finds nobody (here, the connector's own lookup) runs the step, so the
    // listed member's key works unchanged from the first call; the unlisted address's key is gone
    // from both tables. The old row of the listed member stays where it is.
    expect((await holderOf(listedKey, "listed@example.com"))?.household).toBe("household");
    expect(await ensureFirstHousehold(env.DB, "listed@example.com")).toBe(false);
    expect(await holderOf(goneKey, "listed@example.com")).toBeNull();
    expect(await count("connector_user_key")).toBe(1);
    expect(await count("connector_key")).toBe(1);
  });
});

// ---- the operator -----------------------------------------------------------------------------------

describe("the operator's routes", () => {
  test("create is gone and answers like any unknown route; list shows addresses and dates only; revoke is scoped to the household named", async () => {
    const alder = await makeHome(ALDER);
    const birch = await makeHome(BIRCH);
    const alderKey = await memberKey(ALDER.owner);
    const birchKey = await memberKey(BIRCH.owner);

    const gone = await admin("/connector-key/create", { email: ALDER.owner }, { env: NO_LIST });
    const unknown = await admin("/connector-key/mint", { email: ALDER.owner }, { env: NO_LIST });
    expect(await wire(gone)).toBe(await wire(unknown));
    expect(gone.status).toBe(404);
    expect(await count("connector_user_key")).toBe(2);

    const listed = await admin(`/connector-key/list?household=${alder.id}`, {}, { env: NO_LIST });
    const text = await listed.text();
    expect(JSON.parse(text)).toEqual({
      keys: [{ email: ALDER.owner, createdAt: expect.any(Number), lastUsedAt: null }],
    });
    for (const secret of [alderKey, birchKey, await hashKey(alderKey), await hashKey(birchKey)]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(BIRCH.owner);

    // Revoke in the other household's scope does nothing to this one's key.
    const wrongScope = await admin(
      `/connector-key/revoke?household=${birch.id}`,
      { email: ALDER.owner },
      { env: NO_LIST },
    );
    expect(await wrongScope.json()).toEqual({ revoked: false });
    expect((await mcp(alderKey)).status).toBe(200);
    // In its own household's scope it works, from both tables.
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(ALDER.owner, "stale-hash")
      .run();
    const right = await admin(
      `/connector-key/revoke?household=${alder.id}`,
      { email: ` ${ALDER.owner.toUpperCase()} ` },
      { env: NO_LIST },
    );
    expect(await right.json()).toEqual({ revoked: true });
    expect((await mcp(alderKey)).status).toBe(401);
    expect((await mcp(birchKey)).status).toBe(200);
    expect(await count("connector_key")).toBe(0);
  });
});

// ---- logs -------------------------------------------------------------------------------------------

describe("what the key routes log", () => {
  test("one line per call with exactly these fields, and never an address or key material", async () => {
    const alder = await makeHome(ALDER);
    const id = await userId(ALDER.owner);
    logged.length = 0;
    const made = (await (await makeKey(alder.cookie)).json()) as { key: string };
    await readKey(alder.cookie);
    await makeKey(alder.cookie);
    await revokeKey(alder.cookie);
    await revokeKey(alder.cookie);
    await ageSession(ALDER.owner, Date.now() - FRESH_SESSION_MS - 1000);
    await makeKey(alder.cookie);
    const lines = logged.filter((l) => l.includes("connector-key.")).map((l) => JSON.parse(l));
    expect(lines).toEqual(
      [
        ["create", "created"],
        ["read", "exists"],
        ["create", "replaced"],
        ["revoke", "revoked"],
        ["revoke", "none"],
        ["create", "confirm"],
      ].map(([action, outcome]) => ({
        event: `connector-key.${action}`,
        household: alder.id,
        user: id,
        outcome,
      })),
    );
    const everything = logged.join("\n");
    expect(everything).not.toContain("@");
    expect(everything).not.toContain(made.key);
    expect(everything).not.toContain(await hashKey(made.key));
    expect(everything).not.toMatch(/pvc_/);
  });

  test("the limit and the operator's routes log ids and counts, never an address", async () => {
    const alder = await makeHome(ALDER);
    for (let n = 0; n < MAX_KEYS_PER_DAY; n++) await makeKey(alder.cookie);
    logged.length = 0;
    await makeKey(alder.cookie);
    await admin(`/connector-key/list?household=${alder.id}`, {}, { env: NO_LIST });
    await admin(
      `/connector-key/revoke?household=${alder.id}`,
      { email: ALDER.owner },
      { env: NO_LIST },
    );
    const everything = logged.join("\n");
    expect(everything).toContain('"outcome":"limit"');
    expect(everything).toContain('"action":"connector-key-list"');
    expect(everything).toContain('"action":"connector-key-revoke"');
    expect(everything).not.toContain("@");
    expect(everything).not.toMatch(/pvc_/);
  });
});
