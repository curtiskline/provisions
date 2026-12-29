/// <reference types="vite/client" />
// How the household rules are wired into every request path: the upgrade of a live single-household
// deployment, sign-in by invitation, delisting, what a request reads, and the one way to an object.
// (The cross-household guarantees themselves are in isolation.test.ts.)

import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { createAuth } from "../../worker/auth.ts";
import { createKey } from "../../worker/connector-keys.ts";
import { createHousehold, inviteAsOperator } from "../../worker/households.ts";
import { op } from "../shared/op-helpers.ts";
import { admin, adminJson, becomeMemberWith, inHousehold } from "./admin-helpers.ts";
import {
  call,
  installFakePlunk,
  makeReady,
  realMembership,
  requestCode,
  resetDatabase,
  resetHousehold,
  submitCode,
  syncRequest,
  theHousehold,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const NO_LIST = { ALLOWED_EMAILS: "" };
const ALPHA = "alpha@example.com";
const BETA = "beta@example.com";
const LIST = `${ALPHA},${BETA}`;
const WITH_LIST = { ALLOWED_EMAILS: LIST };

const count = async (sql: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n;
const rows = (table: string) => count(`SELECT COUNT(*) AS n FROM "${table}"`);

/** A code made the way only the server can (it skips every gate the routes apply). */
async function forcedCode(email: string, allowedEmails = ""): Promise<string> {
  const auth = createAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    origin: "https://list.example.com",
    allowedEmails,
    membership: realMembership(allowedEmails),
    claimCodeSlot: async () => true,
    deliverCode: async () => {},
    waitUntil: () => {},
  });
  return auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
}

/** D1 with every statement recorded. */
function recordingDb(sql: string[]) {
  return new Proxy(env.DB, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === "prepare") {
        return (text: string) => {
          sql.push(text);
          return target.prepare(text);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// ---- the live upgrade ---------------------------------------------------------------------------

/**
 * What the live deployment looks like when this code first runs: two accounts with sessions, a
 * connector key, the allow-list naming them, data in the one object, and no household rows at all.
 */
async function legacyDeployment() {
  const alpha = await becomeMemberWith(ALPHA, WITH_LIST);
  const beta = await becomeMemberWith(BETA, WITH_LIST);
  const keyReply = await admin("/connector-key/create", { email: ALPHA }, { env: WITH_LIST });
  const { key } = (await keyReply.json()) as { key: string };
  const stub = theHousehold();
  const epoch = await makeReady(stub);
  const pushed = await call("/api/sync", {
    cookie: alpha,
    env: WITH_LIST,
    body: syncRequest(epoch, {
      deviceId: "old-phone",
      operations: [op.addTyped("old-phone", Date.now(), "add-1", "item-1", "Oat milk")],
    }),
  });
  expect(pushed.status).toBe(200);
  // Put the households back to "never existed".
  await env.DB.batch(
    ["household", "member", "invite", "deployment_state"].map((t) =>
      env.DB.prepare(`DELETE FROM "${t}"`),
    ),
  );
  const object = await inHousehold(stub, (sql) =>
    JSON.stringify([
      ...sql.exec("SELECT * FROM items").toArray(),
      ...sql.exec("SELECT * FROM changes").toArray(),
      ...sql.exec("SELECT * FROM meta").toArray(),
    ]),
  );
  return { alpha, beta, key, epoch, stub, object };
}

async function expectUpgraded(old: Awaited<ReturnType<typeof legacyDeployment>>) {
  expect(await rows("household")).toBe(1);
  expect(await count('SELECT COUNT(*) AS n FROM "household" WHERE "id" = \'household\'')).toBe(1);
  const members = (
    await env.DB.prepare(
      `SELECT lower(u."email") AS email, m."role" FROM "member" m JOIN "user" u ON u."id" = m."user_id"
        ORDER BY u."email"`,
    ).all<{ email: string; role: string }>()
  ).results;
  expect(members).toEqual([
    { email: ALPHA, role: "owner" },
    { email: BETA, role: "member" },
  ]);
  // Nothing about the household's data moved or was re-sent.
  const object = await inHousehold(old.stub, (sql) =>
    JSON.stringify([
      ...sql.exec("SELECT * FROM items").toArray(),
      ...sql.exec("SELECT * FROM changes").toArray(),
      ...sql.exec("SELECT * FROM meta").toArray(),
    ]),
  );
  expect(object).toBe(old.object);
}

describe("the first request on a live single-household deployment", () => {
  test("a request with an existing session just works, makes household `household`, and runs the step once", async () => {
    const old = await legacyDeployment();
    expect(await rows("household")).toBe(0);
    const first = await call("/api/session", { cookie: old.beta, env: WITH_LIST });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      householdId: "household",
      householdName: "Household",
      role: "member",
    });
    await expectUpgraded(old);
    // The same session on a sync round gets the data it had, with the epoch it knew.
    const sync = await call("/api/sync", {
      cookie: old.alpha,
      env: WITH_LIST,
      body: syncRequest(old.epoch, { deviceId: "old-phone", cursor: 0 }),
    });
    expect(((await sync.json()) as { kind: string }).kind).toBe("ok");
    // A second request does not run the step again: it never even reads the marker.
    const seen: string[] = [];
    const second = await call("/api/session", {
      cookie: old.alpha,
      env: { ...WITH_LIST, DB: recordingDb(seen) },
    });
    expect(second.status).toBe(200);
    expect(seen.filter((s) => s.includes("deployment_state"))).toEqual([]);
    await expectUpgraded(old);
  });

  test("two members' first requests at once make exactly one household, and both become members and get 200", async () => {
    const old = await legacyDeployment();
    expect(await rows("household")).toBe(0);
    const results = await Promise.all([
      call("/api/session", { cookie: old.alpha, env: WITH_LIST }),
      call("/api/session", { cookie: old.beta, env: WITH_LIST }),
      call("/api/sync", {
        cookie: old.alpha,
        env: WITH_LIST,
        body: syncRequest(old.epoch, { deviceId: "old-phone", cursor: 0 }),
      }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    await expectUpgraded(old);
    expect(await rows("deployment_state")).toBe(1);
  });

  test("a code request for a listed address works (and makes the household)", async () => {
    const old = await legacyDeployment();
    const res = await requestCode(BETA, { env: WITH_LIST });
    expect(res.status).toBe(200);
    expect(plunk.calls.at(-1)?.payload.to).toBe(BETA);
    await expectUpgraded(old);
  });

  test("a sign-in with a code works (and makes the household)", async () => {
    const old = await legacyDeployment();
    const res = await submitCode(BETA, await forcedCode(BETA, LIST), { env: WITH_LIST });
    expect(res.status).toBe(200);
    await expectUpgraded(old);
  });

  test("an admin call with no household id works (and makes the household)", async () => {
    const old = await legacyDeployment();
    const status = await admin("/status", {}, { env: WITH_LIST });
    expect(status.status).toBe(200);
    await expectUpgraded(old);
  });

  test("the admin sign-in-code route and the connector key route work too", async () => {
    const old = await legacyDeployment();
    const code = await admin("/sign-in-code", { email: ALPHA }, { env: WITH_LIST });
    expect(code.status).toBe(200);
    await expectUpgraded(old);
  });

  test("a connector key keeps working (and makes the household)", async () => {
    const old = await legacyDeployment();
    const res = await call("/api/mcp", {
      env: WITH_LIST,
      origin: null,
      headers: {
        authorization: `Bearer ${old.key}`,
        accept: "application/json, text/event-stream",
      },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(res.status).toBe(200);
    await expectUpgraded(old);
  });

  test("a session of an address that already left the list is refused before any household is made", async () => {
    const old = await legacyDeployment();
    const res = await call("/api/session", { cookie: old.beta, env: { ALLOWED_EMAILS: ALPHA } });
    expect(res.status).toBe(401);
    // Their sessions are gone; the check never deletes an account without a member row.
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM "session" s JOIN "user" u ON u."id" = s."userId" WHERE u."email" = ?1',
        BETA,
      ),
    ).toBe(0);
    expect(await rows("household")).toBe(0);
  });
});

// ---- sign-in ------------------------------------------------------------------------------------

describe("sign-in by invitation", () => {
  async function householdWithOwner() {
    const made = await createHousehold(env.DB, "Maple Family", ["owner@example.com"], "");
    if (made.outcome !== "created") throw new Error(made.outcome);
    return made.id;
  }

  test("an invited new address gets a code, joins on sign-in and holds a working session", async () => {
    const id = await householdWithOwner();
    await inviteAsOperator(env.DB, id, "guest@example.com");
    expect((await requestCode("guest@example.com", { env: NO_LIST })).status).toBe(200);
    expect(plunk.calls).toHaveLength(1);
    const res = await submitCode("guest@example.com", plunk.lastCode(), { env: NO_LIST });
    expect(res.status).toBe(200);
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const session = await call("/api/session", { cookie, env: NO_LIST });
    expect(await session.json()).toMatchObject({ householdId: id, role: "member" });
    expect(await rows("member")).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM "invite" WHERE "used_at" IS NOT NULL')).toBe(1);
  });

  test("a listed address with no membership and no invitation gets no code; a forced code gets no account and a constant 400", async () => {
    await householdWithOwner();
    const list = { ALLOWED_EMAILS: "owner@example.com,uninvited@example.com" };
    const res = await requestCode("uninvited@example.com", { env: list });
    expect(res.status).toBe(200);
    expect(plunk.calls).toEqual([]);
    expect(await rows("verification")).toBe(0);
    const forced = await submitCode(
      "uninvited@example.com",
      await forcedCode("uninvited@example.com"),
      {
        env: list,
      },
    );
    expect(forced.status).toBe(400);
    expect(await forced.json()).toEqual({ error: "invalid_code" });
    expect(forced.headers.getSetCookie()).toEqual([]);
    expect(await rows("user")).toBe(0);
    expect(await rows("session")).toBe(0);
  });

  test("an address the list does not permit is refused even with an invitation", async () => {
    const id = await householdWithOwner();
    await inviteAsOperator(env.DB, id, "guest@example.com");
    const list = { ALLOWED_EMAILS: "owner@example.com" };
    expect((await requestCode("guest@example.com", { env: list })).status).toBe(200);
    expect(plunk.calls).toEqual([]);
    const forced = await submitCode("guest@example.com", await forcedCode("guest@example.com"), {
      env: list,
    });
    expect(forced.status).toBe(400);
    expect(await rows("user")).toBe(0);
  });

  test("the admin sign-in-code route refuses an address that is neither a member nor invited", async () => {
    await householdWithOwner();
    const res = await admin("/sign-in-code", { email: "nobody@example.com" }, { env: NO_LIST });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_listed" });
    expect(await rows("verification")).toBe(0);
  });

  test("an existing member signs in on a second device", async () => {
    await householdWithOwner();
    const first = await becomeMemberWith("owner@example.com", NO_LIST);
    const second = await becomeMemberWith("owner@example.com", NO_LIST);
    expect(first).not.toBe(second);
    expect((await call("/api/session", { cookie: first, env: NO_LIST })).status).toBe(200);
    expect((await call("/api/session", { cookie: second, env: NO_LIST })).status).toBe(200);
    expect(await rows("member")).toBe(1);
    expect(await rows("session")).toBe(2);
  });

  test("two submissions of the same code for one invited address at once: exactly one member row, and every sign-in that succeeds holds a valid session", async () => {
    const id = await householdWithOwner();
    await inviteAsOperator(env.DB, id, "guest@example.com");
    const code = await forcedCode("guest@example.com");
    const results = await Promise.all([
      submitCode("guest@example.com", code, { env: NO_LIST }),
      submitCode("guest@example.com", code, { env: NO_LIST }),
    ]);
    expect(await rows("member")).toBe(1);
    const succeeded = results.filter((r) => r.status === 200);
    expect(succeeded.length).toBeGreaterThanOrEqual(1);
    for (const res of succeeded) {
      const cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      expect((await call("/api/session", { cookie, env: NO_LIST })).status).toBe(200);
    }
    for (const res of results.filter((r) => r.status !== 200)) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_code" });
    }
  });

  test("the join itself failing fails the sign-in with no session", async () => {
    const id = await householdWithOwner();
    await inviteAsOperator(env.DB, id, "guest@example.com");
    const broken = {
      ...realMembership(""),
      join: async () => Promise.reject(new Error("D1 down")),
    };
    const auth = createAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      origin: "https://list.example.com",
      allowedEmails: "",
      membership: broken,
      claimCodeSlot: async () => true,
      deliverCode: async () => {},
      waitUntil: () => {},
    });
    const code = await auth.api.createVerificationOTP({
      body: { email: "guest@example.com", type: "sign-in" },
    });
    const res = await auth.handler(
      new Request("https://list.example.com/api/auth/sign-in/email-otp", {
        method: "POST",
        headers: {
          origin: "https://list.example.com",
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.9",
        },
        body: JSON.stringify({ email: "guest@example.com", otp: code }),
      }),
    );
    expect(res.ok).toBe(false);
    expect(await rows("session")).toBe(0);
    expect(await rows("member")).toBe(0);
  });
});

// ---- the allow-list is only a gate ----------------------------------------------------------------

describe("an address that is not on a non-empty allow-list", () => {
  async function twoMembers() {
    const made = await createHousehold(
      env.DB,
      "Maple Family",
      ["owner@example.com", "member@example.com"],
      "",
    );
    if (made.outcome !== "created") throw new Error(made.outcome);
    const owner = await becomeMemberWith("owner@example.com", NO_LIST);
    const member = await becomeMemberWith("member@example.com", NO_LIST);
    const keyReply = await admin(
      "/connector-key/create",
      { email: "owner@example.com" },
      { env: NO_LIST },
    );
    expect(keyReply.status).toBe(200);
    const { key } = (await keyReply.json()) as { key: string };
    return { id: made.id, owner, member, key };
  }
  const mcp = (key: string, list: Record<string, string>) =>
    call("/api/mcp", {
      env: list,
      origin: null,
      headers: { authorization: `Bearer ${key}`, accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });

  test("is refused (cookie cleared, sessions gone) and NOTHING is removed; fixing the list restores access after a new sign-in and the old key works again", async () => {
    const { owner, member, key } = await twoMembers();
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    const garbage = { ALLOWED_EMAILS: "owner@example.com;member@example.com" };
    let res: Response;
    try {
      res = await call("/api/session", { cookie: owner, env: garbage });
    } finally {
      console.log = log;
    }
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(res.headers.getSetCookie().join("\n")).toMatch(/Max-Age=0/);
    expect(lines.join("\n")).not.toContain("delisted");
    // The other device of the same person, and the other member, are refused too.
    expect((await call("/api/session", { cookie: member, env: garbage })).status).toBe(401);
    // Every row is still there: accounts, member rows, the key. Only the sessions went.
    expect(await rows("user")).toBe(2);
    expect(await rows("member")).toBe(2);
    expect(await rows("connector_key")).toBe(1);
    expect(await rows("session")).toBe(0);
    // The connector is refused the same way as a wrong key, while the list is wrong.
    expect((await mcp(key, garbage)).status).toBe(401);
    // No code is sent and a forced code gets nothing.
    expect((await requestCode("owner@example.com", { env: garbage })).status).toBe(200);
    expect(plunk.calls).toEqual([]);
    const forced = await submitCode("owner@example.com", await forcedCode("owner@example.com"), {
      env: garbage,
    });
    expect(forced.status).toBe(400);
    expect(await rows("session")).toBe(0);
    // The list is fixed: a code works again, and the old key with it.
    const fixed = { ALLOWED_EMAILS: "owner@example.com,member@example.com" };
    expect((await requestCode("owner@example.com", { env: fixed })).status).toBe(200);
    const back = await submitCode("owner@example.com", plunk.lastCode(), { env: fixed });
    expect(back.status).toBe(200);
    const cookie = back.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect(await (await call("/api/session", { cookie, env: fixed })).json()).toMatchObject({
      role: "owner",
    });
    expect((await mcp(key, fixed)).status).toBe(200);
  });

  test("with the list emptied entirely nobody is refused and everything keeps working", async () => {
    const { owner, member, key } = await twoMembers();
    for (const cookie of [owner, member]) {
      expect((await call("/api/session", { cookie, env: NO_LIST })).status).toBe(200);
    }
    expect((await mcp(key, NO_LIST)).status).toBe(200);
    expect(await rows("member")).toBe(2);
    expect(await rows("connector_key")).toBe(1);
    expect(await rows("user")).toBe(2);
  });

  test("members and invite tell the operator who the list is hiding, and cancel/remove clear it before the list is deleted", async () => {
    await createHousehold(env.DB, "Maple Family", ["owner@example.com", "member@example.com"], "");
    const owner = await becomeMemberWith("owner@example.com", NO_LIST);
    const member = await becomeMemberWith("member@example.com", NO_LIST);
    await inviteAsOperator(env.DB, "household", "later@example.com");
    const list = { ALLOWED_EMAILS: "owner@example.com" };
    const listing = async (settings: Record<string, string>) =>
      (await (await admin("/members", {}, { env: settings })).json()) as {
        members: { email: string; listed?: boolean }[];
        invitations: { email: string; listed?: boolean }[];
      };
    // List set: each person and invitation carries whether the list names them.
    const withList = await listing(list);
    expect(withList.members.map((m) => [m.email, m.listed])).toEqual([
      ["owner@example.com", true],
      ["member@example.com", false],
    ]);
    expect(withList.invitations.map((i) => [i.email, i.listed])).toEqual([
      ["later@example.com", false],
    ]);
    // List empty: the field is omitted.
    const without = await listing(NO_LIST);
    for (const row of [...without.members, ...without.invitations])
      expect("listed" in row).toBe(false);
    // The operator clears what the list was hiding...
    const removed = await admin("/member/remove", { email: "member@example.com" }, { env: list });
    expect(removed.status).toBe(200);
    const cancelled = await admin("/invite/cancel", { email: "later@example.com" }, { env: list });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ cancelled: 1 });
    expect(
      (await admin("/invite/cancel", { email: "later@example.com" }, { env: list })).status,
    ).toBe(404);
    // ...and then deletes the list: neither can get in.
    expect((await call("/api/session", { cookie: member, env: NO_LIST })).status).toBe(401);
    for (const address of ["member@example.com", "later@example.com"]) {
      plunk.calls.length = 0;
      expect((await requestCode(address, { env: NO_LIST })).status).toBe(200);
      expect(plunk.calls, address).toEqual([]);
      const forced = await submitCode(address, await forcedCode(address), { env: NO_LIST });
      expect(forced.status, address).toBe(400);
    }
    expect((await call("/api/session", { cookie: owner, env: NO_LIST })).status).toBe(200);
  });

  test("invite answers whether the list would stop the person; a void invitation is not an error", async () => {
    // The operator's invite works only for a household with no members, so the owner has not signed
    // in yet: the address holds the operator's invitation from `createHousehold`, which makes a
    // second one void.
    await createHousehold(env.DB, "Maple Family", ["owner@example.com"], "");
    const list = { ALLOWED_EMAILS: "owner@example.com" };
    const blocked = await admin("/invite", { email: "guest@example.com" }, { env: list });
    expect(await blocked.json()).toMatchObject({ usable: true, listed: false });
    const open = await admin("/invite", { email: "guest2@example.com" }, { env: NO_LIST });
    expect(await open.json()).toMatchObject({ usable: true, listed: true });
    const void_ = await admin("/invite", { email: "owner@example.com" }, { env: list });
    expect(void_.status).toBe(200);
    expect(await void_.json()).toMatchObject({ usable: false, listed: true });
  });

  test("invite cancel reaches first-household invitations that never expire, and only in the named household", async () => {
    const old = await legacyDeployment();
    // Put a never-expiring invitation back: a listed address that never signed in.
    const res = await admin(
      "/members",
      {},
      { env: { ALLOWED_EMAILS: `${LIST},gamma@example.com` } },
    );
    expect(res.status).toBe(200);
    const first = (await res.json()) as {
      invitations: { email: string; expiresAt: number | null }[];
    };
    expect(first.invitations).toEqual([
      expect.objectContaining({ email: "gamma@example.com", expiresAt: null }),
    ]);
    const other = await createHousehold(env.DB, "Oak Family", ["oak@example.com"], "");
    if (other.outcome !== "created") throw new Error(other.outcome);
    const wrong = await admin(
      `/invite/cancel?household=${other.id}`,
      { email: "gamma@example.com" },
      { env: WITH_LIST },
    );
    expect(wrong.status).toBe(404);
    const right = await admin(
      "/invite/cancel?household=household",
      { email: "gamma@example.com" },
      { env: WITH_LIST },
    );
    expect(right.status).toBe(200);
    expect(old.alpha).toBeTruthy();
  });
});

describe("a member row, not an account, is the gate", () => {
  test("a connector key of an address with no member row is the same 401 as a wrong key", async () => {
    const made = await createHousehold(env.DB, "Maple Family", ["owner@example.com"], "");
    if (made.outcome !== "created") throw new Error(made.outcome);
    await becomeMemberWith("owner@example.com", NO_LIST);
    const { key } = (await (
      await admin("/connector-key/create", { email: "owner@example.com" }, { env: NO_LIST })
    ).json()) as { key: string };
    const ask = (k: string) =>
      call("/api/mcp", {
        env: NO_LIST,
        origin: null,
        headers: { authorization: `Bearer ${k}`, accept: "application/json, text/event-stream" },
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
    expect((await ask(key)).status).toBe(200);
    await env.DB.prepare('DELETE FROM "member"').run();
    const refused = await ask(key);
    const wrong = await ask(`pvc_${"A".repeat(43)}`);
    expect(refused.status).toBe(401);
    expect(await refused.text()).toBe(await wrong.text());
    expect(await rows("user")).toBe(1);
  });

  test("the key write itself needs a member: a non-member address gets no row, and a removal racing the route's check leaves none", async () => {
    await createHousehold(env.DB, "Maple Family", ["owner@example.com"], "");
    await becomeMemberWith("owner@example.com", NO_LIST);
    // Directly: an address with no member row.
    expect(await createKey(env.DB, "stranger@example.com")).toBeNull();
    expect(await rows("connector_key")).toBe(0);
    // Through the route, with the member removed AFTER the route's own check and BEFORE the write.
    const racing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await target.prepare('DELETE FROM "member"').run();
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const res = await admin(
      "/connector-key/create",
      { email: "owner@example.com" },
      { env: { ...NO_LIST, DB: racing } },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_listed" });
    expect(await rows("connector_key")).toBe(0);
  });

  test("a key is not made for an address that is listed but not a member", async () => {
    const res = await admin(
      "/connector-key/create",
      { email: ALPHA },
      { env: { ALLOWED_EMAILS: "" } },
    );
    expect(res.status).toBe(403);
    expect(await rows("connector_key")).toBe(0);
  });
});

// ---- what a request reads, and the one way to an object -----------------------------------------

describe("what a request reads", () => {
  test("a sync request makes exactly one member lookup, and /api/session one extra household read", async () => {
    await createHousehold(env.DB, "Maple Family", ["owner@example.com"], "");
    const cookie = await becomeMemberWith("owner@example.com", NO_LIST);
    const epoch = await makeReady(theHousehold());
    const reads = async (path: string, body?: unknown) => {
      const seen: string[] = [];
      const res = await call(path, { cookie, env: { ...NO_LIST, DB: recordingDb(seen) }, body });
      expect(res.status).toBe(200);
      return seen;
    };
    const sync = await reads("/api/sync", syncRequest(epoch));
    expect(sync.filter((s) => /FROM "member" WHERE "user_id"/.test(s))).toHaveLength(1);
    expect(sync.filter((s) => s.includes('FROM "household"'))).toHaveLength(0);
    expect(sync.filter((s) => s.includes("deployment_state"))).toHaveLength(0);
    const session = await reads("/api/session");
    expect(session.filter((s) => s.includes('FROM "household" WHERE'))).toHaveLength(1);
    console.info(`D1 statements: sync ${sync.length}, session ${session.length}`);
  });
});

describe("the only way to a household's object", () => {
  const files = import.meta.glob("../../worker/**/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  test("the namespace binding is named only in household-ref.ts (and its type declaration), and only it makes a HouseholdId", () => {
    const names = Object.keys(files);
    expect(names.length).toBeGreaterThan(15);
    expect(names.some((n) => n.endsWith("/household-ref.ts"))).toBe(true);
    // The identifier anywhere (a property access, a destructuring, a bracket access, a re-export),
    // not just `env.HOUSEHOLD`. The one allowed mention elsewhere is the Env type's declaration.
    const ALLOWED = new Map([["/env.ts", /^\s*HOUSEHOLD: DurableObjectNamespace<Household>;$/]]);
    const offenders: string[] = [];
    for (const [name, text] of Object.entries(files)) {
      if (name.endsWith("/household-ref.ts")) continue;
      const allowed = [...ALLOWED].find(([suffix]) => name.endsWith(suffix))?.[1];
      text.split("\n").forEach((line, n) => {
        if (/\bHOUSEHOLD\b/.test(line) && !allowed?.test(line)) offenders.push(`${name}:${n + 1}`);
        if (/\bas HouseholdId\b/.test(line)) offenders.push(`${name}:${n + 1} (brand)`);
      });
    }
    expect(offenders).toEqual([]);
    // The checker sees what it should: the allowed declaration, and the one file that reaches the namespace.
    expect(files[names.find((n) => n.endsWith("/env.ts")) as string]).toMatch(/\bHOUSEHOLD:/);
    expect(files[names.find((n) => n.endsWith("/household-ref.ts")) as string]).toMatch(
      /env\.HOUSEHOLD\.getByName/,
    );
  });

  test("the request code does not import HOUSEHOLD_NAME", () => {
    for (const [name, text] of Object.entries(files)) {
      expect(/import[^;]*\bHOUSEHOLD_NAME\b/.test(text), name).toBe(false);
    }
  });
});

describe("the new admin routes", () => {
  test("households lists id, name, created and member count", async () => {
    await createHousehold(env.DB, "Maple Family", ["owner@example.com"], "");
    await createHousehold(env.DB, "Oak Family", ["oak@example.com"], "");
    await becomeMemberWith("owner@example.com", NO_LIST);
    const { households } = await adminJson<{
      households: { id: string; name: string; createdAt: number; memberCount: number }[];
    }>("/households");
    // (Oldest first; two made in the same millisecond come out in id order, so compare sorted.)
    const byName = [...households].sort((a, b) => a.name.localeCompare(b.name));
    expect(byName.map((h) => [h.name, h.memberCount])).toEqual([
      ["Maple Family", 1],
      ["Oak Family", 0],
    ]);
    expect(byName[0]?.id).toBe("household");
  });

  test("members and invite: usable, then void for a known address, and no email is sent", async () => {
    // No member yet (the operator's invite works only then); the owner's own invitation is usable.
    await createHousehold(env.DB, "Maple Family", ["owner@example.com"], "");
    const usable = await admin("/invite", { email: "guest@example.com" }, { env: NO_LIST });
    expect(usable.status).toBe(200);
    expect(await usable.json()).toMatchObject({ usable: true });
    const again = await admin("/invite", { email: "guest@example.com" }, { env: NO_LIST });
    expect(await again.json()).toMatchObject({ usable: false });
    const known = await admin("/invite", { email: "owner@example.com" }, { env: NO_LIST });
    expect(await known.json()).toMatchObject({ usable: false });
    expect((await admin("/invite", { email: "not an address" }, { env: NO_LIST })).status).toBe(
      400,
    );
    expect(plunk.calls).toEqual([]);
    const members = (await (await admin("/members", {}, { env: NO_LIST })).json()) as {
      members: { email: string; role: string }[];
      invitations: { email: string }[];
    };
    expect(members.members).toEqual([]);
    // Void invitations are listed like any other (an inviter cannot tell a known address from a new one).
    expect(members.invitations.map((i) => i.email).sort()).toEqual([
      "guest@example.com",
      "guest@example.com",
      "owner@example.com",
      "owner@example.com",
    ]);
  });

  test("member/remove removes a member of that household (account, sessions, key), promotes, and refuses a stranger", async () => {
    await createHousehold(env.DB, "Maple Family", ["owner@example.com", "member@example.com"], "");
    const owner = await becomeMemberWith("owner@example.com", NO_LIST);
    const member = await becomeMemberWith("member@example.com", NO_LIST);
    await admin("/connector-key/create", { email: "owner@example.com" }, { env: NO_LIST });
    const stranger = await admin(
      "/member/remove",
      { email: "stranger@example.com" },
      { env: NO_LIST },
    );
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: "not_a_member" });
    const removed = await admin("/member/remove", { email: "Owner@Example.com" }, { env: NO_LIST });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ removed: true });
    expect((await call("/api/session", { cookie: owner, env: NO_LIST })).status).toBe(401);
    expect(await rows("connector_key")).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM "user" WHERE "email" = ?1', "owner@example.com"),
    ).toBe(0);
    const after = await call("/api/session", { cookie: member, env: NO_LIST });
    expect(await after.json()).toMatchObject({ role: "owner" });
  });

  test("init on a deployment with an empty list and no household answers no_household", async () => {
    const res = await admin("/init", {}, { env: NO_LIST });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "no_household" });
  });

  test("init with a list and no household makes the first household and readies it", async () => {
    const res = await admin("/init", {}, { env: WITH_LIST });
    expect(res.status).toBe(200);
    expect(await rows("household")).toBe(1);
  });
});
