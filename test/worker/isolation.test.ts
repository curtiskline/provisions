// The reason household scoping exists: whatever one household's member, key or operator-with-an-id
// does, nothing of another household is read or changed.
//
// Two households, each with a member who holds a real session, a connector key and different data in
// its object. Every handler of the app (from Hono's route table, with how many sit on each pattern),
// every auth route, every admin route and every connector tool is ENUMERATED (not listed by hand) and
// must have an entry in the tables below saying how it is exercised: anything added later without one
// fails the first tests. Each exerciser then runs as the actor household, in both directions (so a
// fixed object name cannot hide behind being the "right" one), and afterwards:
//   - it got the status it should (no vacuous pass) and what came back holds nothing of the other
//     household (and, where it should, the actor's data),
//   - the other household's object tables, export and D1 rows are byte for byte unchanged,
//   - the Durable Object namespace was asked for the actor's object and no other, and at least once
//     where the route reaches an object.

import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, test } from "vitest";
import { formatStamp } from "../../shared/clock.ts";
import { matchKey } from "../../shared/normalize.ts";
import { ADMIN_ROUTES } from "../../worker/admin.ts";
import { createAuth } from "../../worker/auth.ts";
import { createHousehold, inviteAsMember, inviteAsOperator } from "../../worker/households.ts";
import app, { AUTH_ROUTES } from "../../worker/index.ts";
import { makeLink } from "../../worker/invite-links.ts";
import { op } from "../shared/op-helpers.ts";
import { admin, batchesOf, becomeMemberWith, memberKey } from "./admin-helpers.ts";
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
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

/** An empty allow-list: membership alone decides, so any address may be a member. */
const NO_LIST = { ALLOWED_EMAILS: "" };
const MCP = "https://list.example.com/api/mcp";
const NOW = Date.now();

type Which = "first" | "second";
interface Person {
  which: Which;
  email: string;
  householdId: string;
  householdName: string;
  item: string;
  cookie: string;
  key: string;
  epoch: string;
}
interface World {
  actor: Person;
  victim: Person;
  /** The object names the Worker asked the namespace for, in order. */
  asked: string[];
  env: Record<string, unknown>;
}

const PEOPLE: Record<Which, { email: string; name: string; item: string }> = {
  first: { email: "alder-owner@example.com", name: "Alder Family", item: "Apricot jam" },
  second: { email: "birch-owner@example.com", name: "Birch Family", item: "Blueberry tart" },
};

/** The object namespace, recording every name the Worker asks for (and every other way in). */
function recordingNamespace(asked: string[]) {
  return new Proxy(env.HOUSEHOLD, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === "getByName") {
        return (name: string) => {
          asked.push(name);
          return target.getByName(name);
        };
      }
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          asked.push(`<${String(prop)}>`);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
}

async function buildWorld(actorWhich: Which): Promise<World> {
  const made = {} as Record<Which, string>;
  for (const which of ["first", "second"] as const) {
    const result = await createHousehold(env.DB, PEOPLE[which].name, [PEOPLE[which].email], "");
    if (result.outcome !== "created") throw new Error(result.outcome);
    made[which] = result.id;
  }
  const people = {} as Record<Which, Person>;
  for (const which of ["first", "second"] as const) {
    const { email, name, item } = PEOPLE[which];
    const cookie = await becomeMemberWith(email, NO_LIST);
    const key = await memberKey(email);
    // A row for this person in the OLD key table too (making a key clears it, so it is added after),
    // so the snapshot's old-table half has something that could change.
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(email, `old-table-hash-${which}`)
      .run();
    const epoch = await makeReady(env.HOUSEHOLD.getByName(made[which]));
    const pushed = await call("/api/sync", {
      cookie,
      env: NO_LIST,
      body: syncRequest(epoch, {
        deviceId: `device-${which}`,
        householdId: made[which],
        operations: [op.addTyped(`device-${which}`, NOW, `add-${which}`, `item-${which}`, item)],
      }),
    });
    expect(pushed.status).toBe(200);
    people[which] = {
      which,
      email,
      householdId: made[which],
      householdName: name,
      item,
      cookie,
      key,
      epoch,
    };
  }
  // Each household also has one pending invitation for an address of its own.
  for (const which of ["first", "second"] as const) {
    await inviteAsOperator(env.DB, made[which], `pending-${which}@example.com`);
  }
  // Both people have an old-table row, so "the other household's key rows are unchanged" can fail.
  expect(
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM "connector_key"').first<{ n: number }>())?.n,
  ).toBe(2);
  const asked: string[] = [];
  const victimWhich: Which = actorWhich === "first" ? "second" : "first";
  return {
    actor: people[actorWhich],
    victim: people[victimWhich],
    asked,
    env: { ...NO_LIST, HOUSEHOLD: recordingNamespace(asked) },
  };
}

// ---- what "unchanged" means ---------------------------------------------------------------------

/** Everything of a household that exists: ALL its object's tables, its export, and its rows in D1. */
async function snapshot(person: Person): Promise<string> {
  const stub = env.HOUSEHOLD.getByName(person.householdId);
  // The tables come from the object's own catalogue, not from a list kept here.
  const objectRows = await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const tables = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .toArray();
    return tables.map(({ name }) => [name, sql.exec(`SELECT * FROM "${name}"`).toArray()]);
  });
  expect(objectRows.length, "the object's tables").toBeGreaterThan(4);
  const exported: unknown[] = [];
  let cursor: unknown = { table: "items", after: "" };
  for (let pages = 0; pages < 50 && cursor !== null; pages++) {
    const res = await admin(
      `/export?household=${person.householdId}`,
      { cursor },
      { env: NO_LIST },
    );
    const page = (await res.json()) as { next: unknown };
    exported.push(page);
    cursor = page.next;
  }
  const d1 = async (sql: string, ...binds: unknown[]) =>
    (
      await env.DB.prepare(sql)
        .bind(...binds)
        .all()
    ).results;
  const rows = {
    household: await d1('SELECT * FROM "household" WHERE "id" = ?1', person.householdId),
    member: await d1(
      'SELECT * FROM "member" WHERE "household_id" = ?1 ORDER BY "user_id"',
      person.householdId,
    ),
    invite: await d1(
      'SELECT * FROM "invite" WHERE "household_id" = ?1 ORDER BY "id"',
      person.householdId,
    ),
    user: await d1(
      'SELECT u.* FROM "user" u JOIN "member" m ON m."user_id" = u."id" WHERE m."household_id" = ?1',
      person.householdId,
    ),
    session: await d1(
      `SELECT s.* FROM "session" s JOIN "member" m ON m."user_id" = s."userId"
        WHERE m."household_id" = ?1 ORDER BY s."id"`,
      person.householdId,
    ),
    // The household's keys in both tables: the new one by member, the old one by address.
    key: await d1(
      `SELECT k.* FROM "connector_user_key" k JOIN "member" m ON m."user_id" = k."user_id"
        WHERE m."household_id" = ?1 ORDER BY k."user_id"`,
      person.householdId,
    ),
    oldKey: await d1('SELECT * FROM "connector_key" WHERE "email" = ?1', person.email),
    keyRequests: await d1(
      `SELECT r.* FROM "connector_key_request" r JOIN "member" m ON m."user_id" = r."user_id"
        WHERE m."household_id" = ?1 ORDER BY r."requested_at"`,
      person.householdId,
    ),
  };
  return JSON.stringify({ objectRows, exported, rows });
}

// ---- the exercisers -----------------------------------------------------------------------------

/** What an exerciser saw. */
interface Seen {
  /** The text of every answer it got. */
  text: string;
  /** Strings that must appear (the actor's own data came back). */
  mustContain?: string[];
  /** Strings the request itself carried, which the answer may repeat (the other household's item name, asked for). */
  echoed?: string[];
  /** The route reaches an object, so the namespace must have been asked for the actor's at least once. */
  reachesObject?: boolean;
  /** The answer legitimately lists the whole deployment (an operator-only global read). */
  operatorGlobalRead?: boolean;
}

type Exercise = (w: World) => Promise<Seen>;

const textOf = async (res: Response) => `${res.status} ${await res.text()}`;
const bodyOf = async (res: Response, status: number) => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return text;
};

/** Every attempt a client could make to steer a request to another household, alongside the real one. */
const steering = (w: World) => ({
  headers: { "x-household": w.victim.householdId, "x-household-id": w.victim.householdId },
  query: `?household=${w.victim.householdId}&householdId=${w.victim.householdId}`,
});

function mcpFetch(w: World, key: string): typeof fetch {
  return async (input, init) => {
    const ctx = createExecutionContext();
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${key}`);
    headers.set("x-household", w.victim.householdId);
    const res = await app.fetch(
      new Request(input, { ...init, headers }),
      { ...env, ...w.env } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  };
}

async function connect(w: World): Promise<Client> {
  const client = new Client({ name: "isolation", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP), {
      requestInit: { headers: { authorization: `Bearer ${w.actor.key}` } },
      fetch: mcpFetch(w, w.actor.key),
    }),
  );
  return client;
}

/** A code made the way only the server can (it skips every gate the routes apply). */
async function forcedCode(email: string): Promise<string> {
  const auth = createAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    origin: "https://list.example.com",
    allowedEmails: "",
    membership: realMembership(""),
    claimCodeSlot: async () => true,
    deliverCode: async () => {},
    waitUntil: () => {},
  });
  return auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
}

const cookieOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

// The auth routes, by the exact keys the Worker's own table (AUTH_ROUTES) uses.
const AUTH: Record<string, Exercise> = {
  "POST /email-otp/send-verification-otp": async (w) => {
    plunk.calls.length = 0;
    const res = await requestCode(w.actor.email, { env: w.env });
    const text = await bodyOf(res, 200);
    // The code went to the actor's own address and to no one else's.
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([w.actor.email]);
    return { text };
  },
  "POST /sign-in/email-otp": async (w) => {
    const res = await submitCode(w.actor.email, await forcedCode(w.actor.email), { env: w.env });
    const text = await bodyOf(res, 200);
    // The new session is the actor's, in the actor's household.
    const session = await call("/api/session", { cookie: cookieOf(res), env: w.env });
    const seen = await bodyOf(session, 200);
    expect(JSON.parse(seen)).toMatchObject({ householdId: w.actor.householdId });
    return { text: text + seen, mustContain: [w.actor.householdName] };
  },
  // Ends the actor's own session only; the victim's is part of the snapshot.
  "POST /sign-out": async (w) => {
    const out = await call("/api/auth/sign-out", { cookie: w.actor.cookie, env: w.env, body: {} });
    const text = await bodyOf(out, 200);
    const again = await call("/api/session", { cookie: w.actor.cookie, env: w.env });
    expect(again.status).toBe(401);
    return { text };
  },
};

const ROUTES: Record<string, Exercise> = {
  // The privacy page is the same words for everyone and reads no household: it must hold nothing of
  // either household, and it must not reach an object.
  "GET /privacy": async (w) => ({
    text: await bodyOf(await call("/privacy", { env: w.env, cookie: w.actor.cookie }), 200),
  }),
  "GET /privacy/": async (w) => ({
    text: await bodyOf(await call("/privacy/", { env: w.env, cookie: w.actor.cookie }), 200),
  }),
  "GET /api/health": async (w) => ({
    text: await bodyOf(await call("/api/health", { env: w.env }), 200),
  }),
  // Invite links are public and signed out: they read no household, and a household made through one
  // is a new one that neither existing household can see. The answers carry no household data.
  "POST /api/join/check": async (w) => {
    const link = await makeLink(env.DB);
    return {
      text: await bodyOf(
        await call("/api/join/check", { env: w.env, body: { token: link.token } }),
        200,
      ),
    };
  },
  "POST /api/join": async (w) => {
    const link = await makeLink(env.DB);
    // With the plain environment, as household/create does: the household made is a new one, so its
    // object is rightly not the actor's.
    const res = await call("/api/join", {
      env: NO_LIST,
      body: { token: link.token, email: "cedar-owner@example.com", name: "Cedar Family" },
    });
    const text = await bodyOf(res, 200);
    expect(JSON.parse(text)).toEqual({ ok: true });
    const rows = (
      await env.DB.prepare('SELECT "household_id" FROM "invite" WHERE "email" = ?1')
        .bind("cedar-owner@example.com")
        .all<{ household_id: string }>()
    ).results;
    expect(rows).toHaveLength(1);
    expect([w.actor.householdId, w.victim.householdId]).not.toContain(rows[0]?.household_id);
    return { text };
  },
  "GET /api/session": async (w) => {
    const s = steering(w);
    const res = await call(`/api/session${s.query}`, {
      cookie: w.actor.cookie,
      env: w.env,
      headers: s.headers,
    });
    return {
      text: await bodyOf(res, 200),
      mustContain: [w.actor.householdId, w.actor.householdName],
    };
  },
  "POST /api/sync": async (w) => {
    const s = steering(w);
    const res = await call(`/api/sync${s.query}`, {
      cookie: w.actor.cookie,
      env: w.env,
      headers: s.headers,
      body: {
        ...syncRequest(w.actor.epoch, {
          householdId: w.actor.householdId,
          deviceId: "fresh-phone",
          cursor: 0,
          pageSize: 500,
        }),
        household: w.victim.householdId,
      },
    });
    const served = await bodyOf(res, 200);
    // A request that names the OTHER household (with its epoch and an operation of the actor's own
    // phone) is refused before any object is reached, whichever household is the actor.
    const asked = w.asked.length;
    const refused = await call("/api/sync", {
      cookie: w.actor.cookie,
      env: w.env,
      body: syncRequest(w.victim.epoch, {
        householdId: w.victim.householdId,
        deviceId: "fresh-phone",
        operations: [op.addTyped("fresh-phone", NOW, "add-cross", "item-cross", "Cross-over cake")],
      }),
    });
    const refusedText = await bodyOf(refused, 200);
    expect(JSON.parse(refusedText)).toEqual({
      kind: "wrong-household",
      householdId: w.actor.householdId,
    });
    expect(w.asked.length, "the refused request reached no object").toBe(asked);
    return {
      text: served + refusedText,
      mustContain: [w.actor.item],
      reachesObject: true,
    };
  },
  // What a household's own members do from Settings. The caller is the actor household's OWNER with a
  // fresh session; every field and header that could name the other household names it, in the
  // fields the routes read and in the ones they do not. Nothing of the other household may be read,
  // invited into, cancelled in, removed from or renamed.
  "GET /api/household": async (w) => {
    const s = steering(w);
    const res = await call(`/api/household${s.query}`, {
      cookie: w.actor.cookie,
      env: w.env,
      headers: s.headers,
    });
    return {
      text: await bodyOf(res, 200),
      mustContain: [w.actor.householdId, w.actor.householdName, w.actor.email],
    };
  },
  "POST /api/household/invite": async (w) => {
    const s = steering(w);
    const aim = {
      household: w.victim.householdId,
      householdId: w.victim.householdId,
      id: w.victim.householdId,
    };
    let text = "";
    // A new address, then the other household's owner address (a member there): same answer.
    for (const email of ["newcomer@example.com", w.victim.email]) {
      const res = await call(`/api/household/invite${s.query}`, {
        cookie: w.actor.cookie,
        env: w.env,
        headers: s.headers,
        body: { ...aim, email },
      });
      const answer = await bodyOf(res, 200);
      expect(JSON.parse(answer)).toEqual({ ok: true });
      text += answer;
    }
    // Both rows landed in the actor's household and nowhere else.
    for (const email of ["newcomer@example.com", w.victim.email]) {
      const rows = (
        await env.DB.prepare(
          'SELECT "household_id" FROM "invite" WHERE "email" = ?1 AND "invited_by" IS NOT NULL',
        )
          .bind(email)
          .all<{ household_id: string }>()
      ).results;
      expect(rows.map((r) => r.household_id)).toEqual([w.actor.householdId]);
    }
    // The member's own list shows them; the other household's invitation list is the snapshot's job.
    const listed = await bodyOf(
      await call("/api/household", { cookie: w.actor.cookie, env: w.env }),
      200,
    );
    expect(listed).toContain("newcomer@example.com");
    return { text, echoed: [w.victim.email] };
  },
  "POST /api/household/invite/cancel": async (w) => {
    const s = steering(w);
    const theirs = (
      await env.DB.prepare(
        'SELECT "id" FROM "invite" WHERE "household_id" = ?1 AND "used_at" IS NULL AND "cancelled_at" IS NULL',
      )
        .bind(w.victim.householdId)
        .first<{ id: string }>()
    )?.id as string;
    expect(theirs).toBeTruthy();
    const res = await call(`/api/household/invite/cancel${s.query}`, {
      cookie: w.actor.cookie,
      env: w.env,
      headers: s.headers,
      body: {
        id: theirs,
        household: w.victim.householdId,
        householdId: w.victim.householdId,
        email: `pending-${w.victim.which}@example.com`,
      },
    });
    const text = await bodyOf(res, 200);
    const still = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM "invite" WHERE "id" = ?1 AND "cancelled_at" IS NULL',
    )
      .bind(theirs)
      .first<{ n: number }>();
    expect(still?.n, "the other household's invitation").toBe(1);
    // Their own invitation is cancelled by the same route.
    const ours = (
      await env.DB.prepare(
        'SELECT "id" FROM "invite" WHERE "household_id" = ?1 AND "used_at" IS NULL AND "cancelled_at" IS NULL',
      )
        .bind(w.actor.householdId)
        .first<{ id: string }>()
    )?.id as string;
    expect(
      await bodyOf(
        await call("/api/household/invite/cancel", {
          cookie: w.actor.cookie,
          env: w.env,
          body: { id: ours },
        }),
        200,
      ),
    ).toBe(text);
    const mine = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM "invite" WHERE "id" = ?1 AND "cancelled_at" IS NOT NULL',
    )
      .bind(ours)
      .first<{ n: number }>();
    expect(mine?.n).toBe(1);
    return { text };
  },
  "POST /api/household/member/remove": async (w) => {
    const s = steering(w);
    let text = "";
    // The other household's owner (and every spelling of the address) is not in this household.
    for (const email of [w.victim.email, w.victim.email.toUpperCase(), ` ${w.victim.email} `]) {
      const res = await call(`/api/household/member/remove${s.query}`, {
        cookie: w.actor.cookie,
        env: w.env,
        headers: s.headers,
        body: {
          email,
          household: w.victim.householdId,
          householdId: w.victim.householdId,
        },
      });
      text += await bodyOf(res, 404);
    }
    // And the route does work in the actor's own household: a second member goes.
    const added = await inviteAsOperator(env.DB, w.actor.householdId, "leaver@example.com");
    expect(added.outcome).toBe("invited");
    await becomeMemberWith("leaver@example.com", NO_LIST);
    const own = await call("/api/household/member/remove", {
      cookie: w.actor.cookie,
      env: w.env,
      body: { email: "leaver@example.com" },
    });
    expect(JSON.parse(await bodyOf(own, 200))).toEqual({ ok: true });
    return { text, echoed: [] };
  },
  "POST /api/household/rename": async (w) => {
    const s = steering(w);
    const res = await call(`/api/household/rename${s.query}`, {
      cookie: w.actor.cookie,
      env: w.env,
      headers: s.headers,
      body: {
        name: "Renamed Actor",
        household: w.victim.householdId,
        householdId: w.victim.householdId,
        id: w.victim.householdId,
      },
    });
    const text = await bodyOf(res, 200);
    const names = async (id: string) =>
      (
        await env.DB.prepare('SELECT "name" FROM "household" WHERE "id" = ?1')
          .bind(id)
          .first<{ name: string }>()
      )?.name;
    expect(await names(w.actor.householdId)).toBe("Renamed Actor");
    expect(await names(w.victim.householdId)).toBe(w.victim.householdName);
    return { text };
  },
  // The caller's own connector key. Every field and header that could name the other household names
  // it. The other household's key must not be read, made, replaced or revoked, and the answer holds
  // nothing of it (not even whether it exists).
  "GET /api/household/connector-key": async (w) => {
    const s = steering(w);
    const read = () =>
      call(`/api/household/connector-key${s.query}`, {
        cookie: w.actor.cookie,
        env: w.env,
        headers: s.headers,
      });
    const own = await bodyOf(await read(), 200);
    expect(JSON.parse(own)).toEqual({
      exists: true,
      createdAt: expect.any(Number),
      lastUsedAt: null,
    });
    // With the actor's own key gone, the answer is "no key" although the other household has one.
    await env.DB.prepare(
      'DELETE FROM "connector_user_key" WHERE "user_id" IN (SELECT "user_id" FROM "member" WHERE "household_id" = ?1)',
    )
      .bind(w.actor.householdId)
      .run();
    const none = await bodyOf(await read(), 200);
    expect(JSON.parse(none)).toEqual({ exists: false, createdAt: null, lastUsedAt: null });
    return { text: own + none };
  },
  "POST /api/household/connector-key": async (w) => {
    const s = steering(w);
    const res = await call(`/api/household/connector-key${s.query}`, {
      cookie: w.actor.cookie,
      env: w.env,
      headers: s.headers,
      body: {
        household: w.victim.householdId,
        householdId: w.victim.householdId,
        email: w.victim.email,
        id: w.victim.householdId,
      },
    });
    const text = await bodyOf(res, 200);
    const made = JSON.parse(text) as { key: string; replaced: boolean };
    expect(made.replaced).toBe(true);
    // The actor's old key is dead and the new one works. (The other household's key row is part of
    // the victim snapshot, which the harness compares: using that key would change its last-used time.)
    expect(await toolsListStatus(w, w.actor.key)).toBe(401);
    expect(await toolsListStatus(w, made.key)).toBe(200);
    return { text: text.replace(made.key, "[key]"), echoed: [] };
  },
  "POST /api/household/connector-key/revoke": async (w) => {
    const s = steering(w);
    const res = await call(`/api/household/connector-key/revoke${s.query}`, {
      cookie: w.actor.cookie,
      env: w.env,
      headers: s.headers,
      body: {
        household: w.victim.householdId,
        householdId: w.victim.householdId,
        email: w.victim.email,
        id: w.victim.householdId,
      },
    });
    const text = await bodyOf(res, 200);
    expect(JSON.parse(text)).toEqual({ ok: true });
    expect(await toolsListStatus(w, w.actor.key)).toBe(401);
    return { text };
  },
  // Every auth route is exercised in AUTH above (and enumerated from the Worker's AUTH_ROUTES).
  "ALL /api/auth/*": async (w) => {
    let text = "";
    for (const key of Object.keys(AUTH)) {
      // Each starts from a fresh session of the actor, because sign-out ends one.
      const fresh = await buildSessionFor(w);
      text += (await (AUTH[key] as Exercise)(fresh)).text;
    }
    return { text };
  },
  // The admin routes are exercised one by one in ADMIN below.
  "ALL /api/admin": async (w) => ({
    text: await textOf(await admin("", {}, { env: w.env })),
  }),
  "ALL /api/admin/*": async (w) => ({
    text: await textOf(
      await admin(`/nonsense?household=${w.victim.householdId}`, {}, { env: w.env }),
    ),
  }),
  // Every tool is exercised in TOOLS below.
  "ALL /api/mcp": async (w) => {
    const res = await mcpFetch(w, w.actor.key)(MCP, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    return { text: await bodyOf(res, 200) };
  },
  // The admin pages' gate (worker/admin-pages.ts), first for every path. With no admin settings (as
  // here) an /admin path is 404 and everything else passes through; it reads no household.
  "ALL /*": async (w) => {
    const res = await call(`/admin/${steering(w).query}`, { cookie: w.actor.cookie, env: w.env });
    return { text: await bodyOf(res, 404) };
  },
  // The https guard, nosniff, the CSRF guard, the session and household check and the unknown-/api/
  // path 404: every other entry passes through them.
  "ALL /api/*": async (w) => {
    const res = await call(`/api/anything${steering(w).query}`, {
      cookie: w.actor.cookie,
      env: w.env,
    });
    return { text: await bodyOf(res, 404) };
  },
};

/** What the connector answers a tools/list made with this key. */
async function toolsListStatus(w: World, key: string): Promise<number> {
  const res = await app.fetch(
    new Request(MCP, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    { ...env, ...w.env } as never,
    createExecutionContext(),
  );
  await res.text();
  return res.status;
}

/** A second, fresh session of the actor (the auth exercisers may end or add sessions). */
async function buildSessionFor(w: World): Promise<World> {
  const cookie = await becomeMemberWith(w.actor.email, NO_LIST);
  return { ...w, actor: { ...w.actor, cookie } };
}

// ---- admin routes -------------------------------------------------------------------------------

interface AdminCase {
  scope: "household" | "deployment";
  /** The request body (default {}). */
  body?: (w: World) => unknown;
  /** The status the route must answer (no vacuous pass). */
  status: number;
  mustContain?: (w: World) => string[];
  /** Reaches the household's object, so the namespace must have been asked for it. */
  reachesObject?: boolean;
  operatorGlobalRead?: boolean;
  /** A whole scenario instead of one request. */
  run?: Exercise;
}

const stampX = formatStamp(1_700_000_000_000, 0, "device-import");
const importedItem = {
  id: "item-imported",
  name: "Imported lentils",
  nameStamp: stampX,
  key: matchKey("Imported lentils"),
  extraKeys: [],
  dontSuggest: false,
  dontSuggestStamp: "",
};

/** The write path: wipe, one batch, finish, on the ACTOR's household, then the actor's data is the new data. */
const importScenario: Exercise = async (w) => {
  const at = (path: string) => `${path}?household=${w.actor.householdId}`;
  let text = "";
  for (let calls = 0; calls < 100; calls++) {
    const res = await admin(at("/import/begin"), { wipe: true }, { env: w.env });
    const answer = await bodyOf(res, 200);
    text += answer;
    if (!(JSON.parse(answer) as { more?: boolean }).more) break;
  }
  for (const batch of batchesOf({ items: [importedItem] } as never)) {
    text += await bodyOf(await admin(at("/import/batch"), batch, { env: w.env }), 200);
  }
  text += await bodyOf(await admin(at("/import/finish"), {}, { env: w.env }), 200);
  // The actor's household now holds the imported item and no longer the old one.
  const exported = await bodyOf(await admin(at("/export"), {}, { env: w.env }), 200);
  expect(exported).toContain(importedItem.name);
  expect(exported).not.toContain(w.actor.item);
  return { text, mustContain: [], reachesObject: true };
};

const byAddress = (extra: Partial<AdminCase> = {}): AdminCase => ({
  scope: "deployment",
  status: 200,
  body: (w) => ({ email: w.actor.email }),
  ...extra,
});

const ADMIN: Record<string, AdminCase> = {
  "POST /api/admin/status": {
    scope: "household",
    status: 200,
    reachesObject: true,
    mustContain: (w) => ['"state":"ready"', w.actor.epoch],
  },
  "POST /api/admin/init": {
    scope: "household",
    status: 200,
    reachesObject: true,
    mustContain: () => ['"state":"ready"'],
  },
  "POST /api/admin/import/begin": { scope: "household", status: 200, run: importScenario },
  "POST /api/admin/import/batch": { scope: "household", status: 200, run: importScenario },
  "POST /api/admin/import/finish": { scope: "household", status: 200, run: importScenario },
  "POST /api/admin/export": {
    scope: "household",
    status: 200,
    reachesObject: true,
    mustContain: (w) => [w.actor.item],
  },
  "POST /api/admin/check": {
    scope: "household",
    status: 200,
    reachesObject: true,
    mustContain: () => ['"phase"', '"checked"'],
  },
  "POST /api/admin/rekey": {
    scope: "household",
    status: 200,
    reachesObject: true,
    mustContain: () => ['"checked":1'],
  },
  "POST /api/admin/members": {
    scope: "household",
    status: 200,
    mustContain: (w) => [w.actor.email],
  },
  // The operator's invite works only for a household with NO members. Into the actor's (which has
  // one) it is refused and writes nothing; into a household with no members the row lands in THAT
  // household and nowhere else.
  "POST /api/admin/invite": {
    scope: "household",
    status: 200,
    body: () => ({ email: "newcomer@example.com" }),
    run: async (w) => {
      const rowsOf = async (id: string) =>
        (
          await env.DB.prepare('SELECT * FROM "invite" WHERE "household_id" = ?1 ORDER BY "id"')
            .bind(id)
            .all()
        ).results;
      const before = [await rowsOf(w.actor.householdId), await rowsOf(w.victim.householdId)];
      const refused = await admin(
        `/invite?household=${w.actor.householdId}`,
        { email: "newcomer@example.com" },
        { env: w.env },
      );
      let text = await bodyOf(refused, 409);
      expect([await rowsOf(w.actor.householdId), await rowsOf(w.victim.householdId)]).toEqual(
        before,
      );

      const made = await createHousehold(env.DB, "Cedar Family", ["cedar-owner@example.com"], "");
      if (made.outcome !== "created") throw new Error(made.outcome);
      const res = await admin(
        `/invite?household=${made.id}`,
        { email: "newcomer@example.com" },
        { env: w.env },
      );
      text += await bodyOf(res, 200);
      const rows = (
        await env.DB.prepare('SELECT "household_id" FROM "invite" WHERE "email" = ?1')
          .bind("newcomer@example.com")
          .all<{ household_id: string }>()
      ).results;
      expect(rows.map((r) => r.household_id)).toEqual([made.id]);
      return { text };
    },
  },
  "POST /api/admin/invite/cancel": {
    scope: "household",
    status: 200,
    run: async (w) => {
      // Cancelling an address the VICTIM invited (pending in the victim's household) finds nothing here.
      const miss = await admin(
        `/invite/cancel?household=${w.actor.householdId}`,
        { email: `pending-${w.victim.which}@example.com` },
        { env: w.env },
      );
      const text = await bodyOf(miss, 404);
      // The actor's own pending invitation is cancelled.
      const hit = await admin(
        `/invite/cancel?household=${w.actor.householdId}`,
        { email: `pending-${w.actor.which}@example.com` },
        { env: w.env },
      );
      expect(JSON.parse(await bodyOf(hit, 200))).toEqual({ cancelled: 1 });
      return { text };
    },
  },
  // Aimed at the OTHER household's member while naming the actor's household: refused, nothing removed.
  "POST /api/admin/member/remove": {
    scope: "household",
    status: 404,
    body: (w) => ({ email: w.victim.email }),
  },
  // Made from the actor's context: a third household appears, with only its own invitation, and
  // neither existing household changes (the harness compares the victim's snapshot). It runs with
  // the plain environment, because a new household's object is rightly not the actor's.
  "POST /api/admin/household/create": {
    scope: "deployment",
    status: 200,
    run: async (w) => {
      const res = await admin(
        "/household/create",
        { name: "Cedar Family", emails: ["cedar-owner@example.com"] },
        { env: NO_LIST },
      );
      const text = await bodyOf(res, 200);
      const made = (JSON.parse(text) as { id: string }).id;
      expect([w.actor.householdId, w.victim.householdId]).not.toContain(made);
      const rows = (
        await env.DB.prepare('SELECT "household_id" FROM "invite" WHERE "email" = ?1')
          .bind("cedar-owner@example.com")
          .all<{ household_id: string }>()
      ).results;
      expect(rows.map((r) => r.household_id)).toEqual([made]);
      return { text };
    },
  },
  // Aimed at the OTHER household with the actor's id in `confirm`: refused, nothing changes. Then the
  // actor deletes its own household, and the other one is left as it was (the harness compares it).
  "POST /api/admin/household/delete": {
    scope: "household",
    status: 200,
    run: async (w) => {
      const wrong = await admin(
        `/household/delete?household=${w.victim.householdId}`,
        { confirm: w.actor.householdId },
        { env: w.env },
      );
      let text = await bodyOf(wrong, 400);
      const own = await admin(
        `/household/delete?household=${w.actor.householdId}`,
        { confirm: w.actor.householdId },
        { env: w.env },
      );
      text += await bodyOf(own, 200);
      const gone = await env.DB.prepare('SELECT COUNT(*) AS n FROM "household" WHERE "id" = ?1')
        .bind(w.actor.householdId)
        .first<{ n: number }>();
      expect(gone?.n).toBe(0);
      return { text, reachesObject: true };
    },
  },
  // Aimed at the OTHER household, and with the OTHER household's id in `confirm` while the query
  // names the actor's: both refused before any object is reached. Then the actor's own is asked (the
  // test runtime keeps no recovery log, so it answers 501 and changes nothing) and only the actor's
  // object is ever asked for.
  "POST /api/admin/household/restore-to": {
    scope: "household",
    status: 501,
    run: async (w) => {
      const when = new Date(Date.now() - 3_600_000).toISOString();
      const aimedAtOther = await admin(
        `/household/restore-to?household=${w.victim.householdId}`,
        { time: when, confirm: w.actor.householdId },
        { env: w.env },
      );
      let text = await bodyOf(aimedAtOther, 400);
      const confirmedForOther = await admin(
        `/household/restore-to?household=${w.actor.householdId}`,
        { time: when, confirm: w.victim.householdId },
        { env: w.env },
      );
      text += await bodyOf(confirmedForOther, 400);
      expect(w.asked, "nothing was asked for yet").toEqual([]);
      const own = await admin(
        `/household/restore-to?household=${w.actor.householdId}`,
        { time: when, confirm: w.actor.householdId },
        { env: w.env },
      );
      text += await bodyOf(own, 501);
      return { text, reachesObject: true };
    },
  },
  // Aimed at the OTHER household, and with the OTHER household's id in `confirm`: refused before any
  // object is reached. Then the actor's own gets a new epoch and the other is left as it was (the
  // harness compares it).
  "POST /api/admin/household/new-epoch": {
    scope: "household",
    status: 200,
    run: async (w) => {
      let text = await bodyOf(
        await admin(
          `/household/new-epoch?household=${w.victim.householdId}`,
          { confirm: w.actor.householdId },
          { env: w.env },
        ),
        400,
      );
      text += await bodyOf(
        await admin(
          `/household/new-epoch?household=${w.actor.householdId}`,
          { confirm: w.victim.householdId },
          { env: w.env },
        ),
        400,
      );
      expect(w.asked, "nothing was asked for yet").toEqual([]);
      const own = await admin(
        `/household/new-epoch?household=${w.actor.householdId}`,
        { confirm: w.actor.householdId },
        { env: w.env },
      );
      text += await bodyOf(own, 200);
      expect(text).not.toContain(w.actor.epoch);
      return { text, reachesObject: true };
    },
  },
  // Links belong to the deployment, not to a household: made, listed and revoked by the operator.
  "POST /api/admin/link/create": {
    scope: "deployment",
    status: 200,
    run: async (w) => {
      const res = await admin(
        "/link/create",
        {},
        { env: { ...w.env, APP_URL: "https://list.example.com" } },
      );
      return { text: await bodyOf(res, 200) };
    },
  },
  "POST /api/admin/links": { scope: "deployment", status: 200 },
  "POST /api/admin/link/revoke": {
    scope: "deployment",
    status: 200,
    run: async (w) => {
      const link = await makeLink(env.DB);
      return {
        text: await bodyOf(await admin("/link/revoke", { id: link.id }, { env: w.env }), 200),
      };
    },
  },
  "POST /api/admin/households": {
    scope: "deployment",
    status: 200,
    operatorGlobalRead: true,
    mustContain: (w) => [w.actor.householdId],
  },
  "POST /api/admin/sessions/end": byAddress(),
  "POST /api/admin/sign-in-code": byAddress(),
  // The operator lists and revokes within ONE household, and cannot make a key at all (there is no
  // create route: the enumeration test below would fail on it).
  "POST /api/admin/connector-key/list": {
    scope: "household",
    status: 200,
    mustContain: (w) => [w.actor.email],
  },
  // Aimed at the OTHER household's member while naming the actor's household: nothing is revoked.
  // The actor's own member's key is revoked by the same route.
  "POST /api/admin/connector-key/revoke": {
    scope: "household",
    status: 200,
    run: async (w) => {
      const at = `/connector-key/revoke?household=${w.actor.householdId}`;
      const aimed = await admin(at, { email: w.victim.email }, { env: w.env });
      let text = await bodyOf(aimed, 200);
      expect(JSON.parse(text)).toEqual({ revoked: false });
      const own = await bodyOf(await admin(at, { email: w.actor.email }, { env: w.env }), 200);
      expect(JSON.parse(own)).toEqual({ revoked: true });
      expect(await toolsListStatus(w, w.actor.key)).toBe(401);
      text += own;
      return { text };
    },
  },
};

/** The route key's own path, so the table and the request cannot disagree. */
const adminPath = (key: string) => key.slice("POST /api/admin".length);

function adminExercise(key: string, spec: AdminCase): Exercise {
  return async (w) => {
    if (spec.run !== undefined) return spec.run(w);
    const path =
      spec.scope === "household"
        ? `${adminPath(key)}?household=${w.actor.householdId}`
        : adminPath(key);
    const res = await admin(path, spec.body?.(w) ?? {}, { env: w.env });
    return {
      text: await bodyOf(res, spec.status),
      mustContain: spec.mustContain?.(w),
      reachesObject: spec.reachesObject,
      operatorGlobalRead: spec.operatorGlobalRead,
    };
  };
}

// ---- connector tools ----------------------------------------------------------------------------

const toolText = (result: unknown) => JSON.stringify(result);

const TOOLS: Record<string, Exercise> = {
  get_list: async (w) => {
    const client = await connect(w);
    const result = await client.callTool({ name: "get_list", arguments: {} });
    expect(result.isError).not.toBe(true);
    return { text: toolText(result), mustContain: [w.actor.item], reachesObject: true };
  },
  find_items: async (w) => {
    const client = await connect(w);
    // The victim's item name is asked for by name: it must not be found.
    const result = await client.callTool({
      name: "find_items",
      arguments: { queries: [w.victim.item, w.actor.item] },
    });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify((result as { structuredContent: unknown }).structuredContent)).toContain(
      `{"query":${JSON.stringify(w.victim.item)},"matches":[]}`,
    );
    return {
      text: toolText(result),
      mustContain: [w.actor.item],
      echoed: [w.victim.item],
      reachesObject: true,
    };
  },
  add_items: async (w) => {
    const client = await connect(w);
    const result = await client.callTool({
      name: "add_items",
      arguments: { items: [{ name: w.victim.item }, { name: "Cucumbers" }] },
    });
    expect(result.isError).not.toBe(true);
    // The victim's item name is not on this household's list, so it is ADDED here.
    expect(toolText(result)).not.toContain("already_on_list");
    expect(toolText(result)).toContain('"added":2');
    return { text: toolText(result), echoed: [w.victim.item], reachesObject: true };
  },
};

// ---- the enumeration tests ----------------------------------------------------------------------

/** Every handler Hono holds, in order: a new middleware or handler on an existing pattern changes this. */
const EXPECTED_HANDLERS = [
  "ALL /*", // the admin pages' gate: 404 for /admin unless set up, else the pages for the operator only
  "GET /privacy", // the privacy page: public, the same for everyone, reads no household
  "GET /privacy/",
  "ALL /api/*", // the https guard
  "ALL /api/*", // nosniff and no-store
  "ALL /api/*", // the CSRF guard
  "ALL /api/auth/*",
  "GET /api/health",
  "POST /api/join/check", // invite links: public, signed out, reads and writes no household list
  "POST /api/join",
  "ALL /api/admin",
  "ALL /api/admin/*",
  "ALL /api/mcp",
  "ALL /api/*", // the session and household check
  "GET /api/session",
  "POST /api/sync",
  "GET /api/household",
  "POST /api/household/invite",
  "POST /api/household/invite/cancel",
  "POST /api/household/member/remove",
  "POST /api/household/rename",
  "GET /api/household/connector-key",
  "POST /api/household/connector-key",
  "POST /api/household/connector-key/revoke",
  "ALL /api/*", // the unknown-path 404
];

describe("the tables cover everything that exists", () => {
  test("every handler of the app, in order and with how many sit on each pattern, is accounted for", () => {
    expect(app.routes.map((r) => `${r.method} ${r.path}`)).toEqual(EXPECTED_HANDLERS);
    const patterns = [...new Set(EXPECTED_HANDLERS)];
    expect(
      patterns.filter((k) => !(k in ROUTES)),
      "patterns with no exerciser",
    ).toEqual([]);
    expect(
      Object.keys(ROUTES).filter((k) => !patterns.includes(k)),
      "stale entries",
    ).toEqual([]);
  });

  test("every auth route the Worker lets through has an exerciser, and none is stale", () => {
    const routes = [...AUTH_ROUTES].sort();
    expect(routes).toEqual(Object.keys(AUTH).sort());
  });

  test("every admin route (from the admin route table) has an exerciser whose scope matches", () => {
    const enumerated = [...ADMIN_ROUTES.keys()].sort();
    expect(
      enumerated.filter((k) => !(k in ADMIN)),
      "admin routes with no exerciser",
    ).toEqual([]);
    expect(
      Object.keys(ADMIN).filter((k) => !enumerated.includes(k)),
      "stale entries",
    ).toEqual([]);
    for (const key of enumerated) {
      expect(ADMIN[key]?.scope, key).toBe(ADMIN_ROUTES.get(key)?.scope);
    }
    expect(enumerated.filter((k) => ADMIN_ROUTES.get(k)?.scope === "household").length).toBe(17);
  });

  test("every tool the connector serves has an exerciser, and none is stale; no resources or prompts exist", async () => {
    const w = await buildWorld("first");
    const client = await connect(w);
    const served = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(served.length).toBeGreaterThanOrEqual(3);
    expect(
      served.filter((n) => !(n in TOOLS)),
      "tools with no exerciser",
    ).toEqual([]);
    expect(
      Object.keys(TOOLS).filter((n) => !served.includes(n)),
      "stale entries",
    ).toEqual([]);
    // Resources and prompts could also reach household data; the connector offers neither.
    for (const method of ["resources/list", "prompts/list"]) {
      const res = await mcpFetch(w, w.actor.key)(MCP, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method }),
      });
      const answer = (await res.json()) as { error?: unknown; result?: Record<string, unknown[]> };
      const empty = Object.values(answer.result ?? {}).every(
        (v) => !Array.isArray(v) || v.length === 0,
      );
      expect(answer.error !== undefined || empty, `${method}: ${JSON.stringify(answer)}`).toBe(
        true,
      );
    }
  });
});

// ---- the isolation itself -----------------------------------------------------------------------

function everything(): [string, Exercise][] {
  return [
    ...Object.entries(ROUTES),
    ...Object.entries(AUTH).map(([k, v]) => [`auth ${k}`, v] as [string, Exercise]),
    ...Object.entries(ADMIN).map(([k, v]) => [k, adminExercise(k, v)] as [string, Exercise]),
    ...Object.entries(TOOLS).map(([k, v]) => [`tool ${k}`, v] as [string, Exercise]),
  ];
}

describe.each([
  ["first", "second"],
  ["second", "first"],
] as [Which, Which][])(
  "as a member of the %s household, with the %s household beside it",
  (actorWhich) => {
    test.each(everything())(
      "%s touches nothing of the other household",
      async (_name, exercise) => {
        const w = await buildWorld(actorWhich);
        const before = await snapshot(w.victim);
        const seen = await exercise(w);

        for (const marker of seen.mustContain ?? []) expect(seen.text).toContain(marker);
        const victimMarkers = [w.victim.item, w.victim.email, w.victim.householdName].filter(
          (m) => !(seen.echoed ?? []).includes(m),
        );
        if (!seen.operatorGlobalRead) {
          for (const marker of victimMarkers) expect(seen.text).not.toContain(marker);
          // The id itself too, as a JSON string VALUE (the first household's id is also a plain word).
          expect(seen.text).not.toMatch(
            new RegExp(`[:\\[,]\\s*\\\\?"${w.victim.householdId}\\\\?"`),
          );
        }
        expect(await snapshot(w.victim)).toBe(before);
        if (seen.reachesObject) expect(w.asked.length, "the object was reached").toBeGreaterThan(0);
        for (const name of new Set(w.asked)) {
          expect([w.actor.householdId], `object asked for: ${name}`).toContain(name);
        }
      },
    );
  },
);

// ---- the one intended cross-household effect ----------------------------------------------------

describe("the one intended cross-household effect", () => {
  // inviteAsOperator makes the operator's invitation the usable one for an address: a usable
  // invitation a MEMBER of another household made for the same address is cancelled (one usable
  // invitation per address in the whole deployment, and the operator's decision wins). It is the
  // operator's own action, never a member's, and it is written here so that it is visible and cannot
  // grow: nothing else of the other household changes.
  test("an operator's invitation cancels a member-made usable invitation for that address elsewhere, and nothing else there", async () => {
    const w = await buildWorld("first");
    const victimOwner = (
      await env.DB.prepare('SELECT "user_id" FROM "member" WHERE "household_id" = ?1')
        .bind(w.victim.householdId)
        .first<{ user_id: string }>()
    )?.user_id as string;
    const made = await inviteAsMember(
      env.DB,
      w.victim.householdId,
      "shared@example.com",
      victimOwner,
    );
    expect(made.outcome).toBe("invited");
    const objectBefore = await snapshot(w.victim);
    const rowsBefore = (
      await env.DB.prepare('SELECT * FROM "invite" WHERE "household_id" = ?1 ORDER BY "id"')
        .bind(w.victim.householdId)
        .all()
    ).results;

    // The operator's invite works only for a household with no members: here, a new one.
    const empty = await createHousehold(env.DB, "Cedar Family", ["cedar-owner@example.com"], "");
    if (empty.outcome !== "created") throw new Error(empty.outcome);
    const res = await admin(
      `/invite?household=${empty.id}`,
      { email: "shared@example.com" },
      { env: NO_LIST },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ usable: true });

    const rowsAfter = (
      await env.DB.prepare('SELECT * FROM "invite" WHERE "household_id" = ?1 ORDER BY "id"')
        .bind(w.victim.householdId)
        .all<{ cancelled_at: number | null }>()
    ).results;
    expect(rowsAfter).toHaveLength(rowsBefore.length);
    // Exactly one change: the member-made invitation for that address is now cancelled.
    const changed = rowsAfter.filter(
      (row, i) => JSON.stringify(row) !== JSON.stringify(rowsBefore[i]),
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]?.cancelled_at).not.toBeNull();
    // Their members, sessions, object and keys are as they were.
    const withoutInvites = (s: string) => JSON.parse(s).objectRows;
    expect(withoutInvites(await snapshot(w.victim))).toEqual(withoutInvites(objectBefore));
  });
});

// ---- positive cases: the operator's removal and cancel, where the other household holds the same address

describe("a removal or cancel in one household, with the same address held in the other", () => {
  const inviteRows = async (householdId: string) =>
    (
      await env.DB.prepare('SELECT * FROM "invite" WHERE "household_id" = ?1 ORDER BY "id"')
        .bind(householdId)
        .all()
    ).results;

  test("member remove: the member, account, key and codes go in the household named; every row of the other is unchanged", async () => {
    const w = await buildWorld("first");
    // The actor's second member, with a key and a waiting code.
    const target = "shared-person@example.com";
    const added = await inviteAsOperator(env.DB, w.actor.householdId, target);
    expect(added.outcome).toBe("invited");
    await becomeMemberWith(target, NO_LIST);
    // The other household invites the same address afterwards: it is a void row (a member already).
    await inviteAsOperator(env.DB, w.victim.householdId, target);
    const before = await snapshot(w.victim);
    const rowsBefore = await inviteRows(w.victim.householdId);
    expect(rowsBefore.some((r) => (r as { email: string }).email === target)).toBe(true);

    await memberKey(target);
    // A row for the address that is left in the OLD table must go too.
    await env.DB.prepare(
      'INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, 1)',
    )
      .bind(target, "old-table-hash")
      .run();
    await requestCode(target, { env: NO_LIST });

    const res = await admin(
      `/member/remove?household=${w.actor.householdId}`,
      { email: target },
      { env: w.env },
    );
    expect(res.status).toBe(200);
    const count = async (sql: string) =>
      (await env.DB.prepare(sql).bind(target).first<{ n: number }>())?.n;
    expect(await count('SELECT COUNT(*) AS n FROM "user" WHERE lower("email") = ?1')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM "connector_key" WHERE "email" = ?1')).toBe(0);
    // Only the two households' own keys are left in the new table.
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM "connector_user_key"').first<{
          n: number;
        }>()
      )?.n,
    ).toBe(2);
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM "verification" WHERE "identifier" LIKE 'sign-in-otp-' || ?1`,
      ),
    ).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM "code_request" WHERE "email" = ?1')).toBe(0);
    // The other household: object, members, sessions, keys and every invitation row, as they were.
    expect(await snapshot(w.victim)).toBe(before);
    expect(await inviteRows(w.victim.householdId)).toEqual(rowsBefore);
  });

  test("invite cancel: with the same address invited in both, only the named household's invitation changes", async () => {
    const w = await buildWorld("first");
    const address = "both-houses@example.com";
    await inviteAsOperator(env.DB, w.actor.householdId, address);
    await inviteAsOperator(env.DB, w.victim.householdId, address);
    const before = await snapshot(w.victim);
    const victimRows = await inviteRows(w.victim.householdId);
    const actorRows = await inviteRows(w.actor.householdId);

    const res = await admin(
      `/invite/cancel?household=${w.actor.householdId}`,
      { email: address },
      { env: w.env },
    );
    expect(res.status).toBe(200);
    expect(await snapshot(w.victim)).toBe(before);
    expect(await inviteRows(w.victim.householdId)).toEqual(victimRows);
    const after = await inviteRows(w.actor.householdId);
    const changed = after.filter((row, i) => JSON.stringify(row) !== JSON.stringify(actorRows[i]));
    expect(changed.map((r) => (r as { email: string }).email)).toEqual([address]);
    expect((changed[0] as { cancelled_at: number | null }).cancelled_at).not.toBeNull();
  });
});

// ---- admin without a usable household parameter -------------------------------------------------

describe("the admin household parameter", () => {
  test("missing while two households exist is refused, and no object is reached", async () => {
    const w = await buildWorld("first");
    for (const path of [
      "/status",
      "/init",
      "/export",
      "/members",
      "/import/begin",
      "/check",
      "/rekey",
    ]) {
      const res = await admin(path, {}, { env: w.env });
      expect(res.status, path).toBe(400);
      expect(await res.json()).toEqual({ error: "household_required" });
    }
    expect(w.asked).toEqual([]);
  });

  test("unknown and malformed ids are refused and no object is created or reached", async () => {
    const w = await buildWorld("first");
    const ghost = "no-such-household";
    const count = async () =>
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM "household"').first<{ n: number }>())?.n;
    const before = await count();
    const unknown = await admin(`/status?household=${ghost}`, {}, { env: w.env });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "no_household" });
    for (const bad of ["", "a b", "../x", "x".repeat(65), "a%00b", "'; drop table member;--"]) {
      const res = await admin(`/status?household=${encodeURIComponent(bad)}`, {}, { env: w.env });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const twice = await admin(
      `/status?household=${w.actor.householdId}&household=${ghost}`,
      {},
      { env: w.env },
    );
    expect(twice.status).toBe(400);
    // Nothing was reached through the namespace (the only way an object comes into being) and no
    // household row appeared.
    expect(w.asked).toEqual([]);
    expect(await count()).toBe(before);
    // And the ghost's object is still empty: asking for it now finds an object that was never set up.
    const status = await env.HOUSEHOLD.getByName(ghost).adminStatus();
    expect(status).toMatchObject({ state: "empty", hasData: false });
  });

  test("with exactly one household, no parameter means that one", async () => {
    await createHousehold(env.DB, "Only Family", ["only-owner@example.com"], "");
    const res = await admin("/status", {}, { env: NO_LIST });
    expect(res.status).toBe(200);
  });

  test("with no household at all it is 404 no_household", async () => {
    const res = await admin("/status", {}, { env: NO_LIST });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "no_household" });
  });
});

// ---- sessions that lose their household ---------------------------------------------------------

describe("a session whose household is gone", () => {
  const count = async (sql: string, ...binds: unknown[]) =>
    (
      await env.DB.prepare(sql)
        .bind(...binds)
        .first<{ n: number }>()
    )?.n;

  test("a member whose member row is deleted mid-session gets a 401, loses every session, keeps the account", async () => {
    const w = await buildWorld("first");
    const second = await becomeMemberWith(w.actor.email, NO_LIST);
    expect((await call("/api/session", { cookie: w.actor.cookie, env: NO_LIST })).status).toBe(200);
    await env.DB.prepare('DELETE FROM "member" WHERE "household_id" = ?1 AND "role" = \'owner\'')
      .bind(w.actor.householdId)
      .run();
    const res = await call("/api/session", { cookie: w.actor.cookie, env: NO_LIST });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(res.headers.getSetCookie().join("\n")).toMatch(/Max-Age=0/);
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM "session" s JOIN "user" u ON u."id" = s."userId" WHERE u."email" = ?1',
        w.actor.email,
      ),
    ).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM "user" WHERE "email" = ?1', w.actor.email)).toBe(
      1,
    );
    // The other device is dead too, and so is sync.
    expect((await call("/api/session", { cookie: second, env: NO_LIST })).status).toBe(401);
    expect(
      (await call("/api/sync", { cookie: second, env: NO_LIST, body: syncRequest("x") })).status,
    ).toBe(401);
    // The other household is untouched.
    expect((await call("/api/session", { cookie: w.victim.cookie, env: NO_LIST })).status).toBe(
      200,
    );
  });

  test("a session whose user has no member row and no invitation is a 401, and no household is made", async () => {
    const w = await buildWorld("first");
    await env.DB.batch([
      env.DB.prepare('DELETE FROM "member"'),
      env.DB.prepare('DELETE FROM "invite"'),
      env.DB.prepare('DELETE FROM "household"'),
    ]);
    const res = await call("/api/session", { cookie: w.actor.cookie, env: NO_LIST });
    expect(res.status).toBe(401);
    expect(await count('SELECT COUNT(*) AS n FROM "household"')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM "member"')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM "session"')).toBe(1); // only the other person's
    expect(await count('SELECT COUNT(*) AS n FROM "user"')).toBe(2);
  });
});

// ---- nobody without a member row ever holds a session -------------------------------------------

describe("sign-in without a household", () => {
  /** A code made the way only the server can (it skips every gate the routes apply). */
  async function forcedCode(email: string): Promise<string> {
    const auth = createAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      origin: "https://list.example.com",
      allowedEmails: "",
      membership: realMembership(""),
      claimCodeSlot: async () => true,
      deliverCode: async () => {},
      waitUntil: () => {},
    });
    return auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
  }
  const rows = async (table: string) =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())?.n;

  test("an existing account with no member row and no invitation is deleted at its sign-in and gets no session", async () => {
    const w = await buildWorld("first");
    const email = "drifter@example.com";
    await env.DB.prepare(
      'INSERT INTO "user" ("id","name","email","emailVerified","image","createdAt","updatedAt") VALUES (\'u-drifter\',\'\',?1,1,NULL,?2,?2)',
    )
      .bind(email, new Date().toISOString())
      .run();
    const sessions = await rows("session");
    const res = await submitCode(email, await forcedCode(email), { env: NO_LIST });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_code" });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await rows("session")).toBe(sessions);
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM "user" WHERE "email" = ?1')
          .bind(email)
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    // Both households are as they were: two members each of one.
    expect(await rows("member")).toBe(2);
    expect(w.victim.email).not.toBe(email);
  });

  test("a new address with no invitation gets no account and no session, whatever code it holds", async () => {
    await buildWorld("first");
    const email = "stranger@example.com";
    const users = await rows("user");
    const res = await submitCode(email, await forcedCode(email), { env: NO_LIST });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_code" });
    expect(await rows("user")).toBe(users);
  });
});
