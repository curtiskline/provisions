// worker/admin-forms.ts: the six everyday actions as admin pages, through the real table and gate.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_PAGE_INVITES_PER_DAY } from "../../shared/limits.ts";
import { MAX_CREATE_ADDRESSES } from "../../worker/admin-actions.ts";
import { CREATE_ERRORS, PERSON_ACTIONS } from "../../worker/admin-forms.ts";
import { ADMIN_HEADERS, ADMIN_PAGES } from "../../worker/admin-pages.ts";
import { createHousehold } from "../../worker/households.ts";
import { ADMIN_ENV, ADMIN_HOST, accessToken, gatedApp } from "./access-helpers.ts";
import { becomeMemberWith } from "./admin-helpers.ts";
import { call, installFakePlunk, resetDatabase } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
const db = env.DB;
const BASE = `https://${ADMIN_HOST}`;
const T0 = Date.now();
const DAY = 24 * 3600 * 1000;
const IP = "198.51.100.77";
const AGENT = "DistinctiveBrowser/9.9 (Quux)";
const ITEM = "ITEMNAME-plugh";
const NOTE = "NOTETEXT-plugh";
const STORE = "STORENAME-plugh";
const SESSTOKEN = "SESSTOKEN-plugh";
const KEYHASH = "KEYHASH-plugh";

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
const pageLogs = () =>
  logs
    .filter((l) => l.includes('"admin_page"'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);

// ---- requests ----------------------------------------------------------------------------------

const everyResponse: { path: string; res: Response; text: string }[] = [];

type Opts = {
  settings?: Record<string, unknown>;
  origin?: string | null;
  site?: string | null;
  type?: string;
  token?: string | null;
  rawBody?: string;
};
const DEFAULT_SETTINGS = { APP_URL: "https://list.example.com", ALLOWED_EMAILS: "" };

async function send(method: string, path: string, form: Record<string, string>, o: Opts) {
  const token = o.token === undefined ? await accessToken() : o.token;
  const headers = new Headers();
  if (token !== null) headers.set("cf-access-jwt-assertion", token);
  let body: string | undefined;
  if (method === "POST") {
    if (o.origin !== null) headers.set("origin", o.origin ?? BASE);
    if (o.site !== null) headers.set("sec-fetch-site", o.site ?? "same-origin");
    headers.set("content-type", o.type ?? "application/x-www-form-urlencoded");
    body = o.rawBody ?? new URLSearchParams(form).toString();
  }
  const res = await gatedApp().request(
    `${BASE}${path}`,
    { method, headers, body },
    { ...env, ...ADMIN_ENV, ...DEFAULT_SETTINGS, ...o.settings },
  );
  const text = await res.clone().text();
  everyResponse.push({ path, res, text });
  return { res, text, status: res.status };
}
const post = (path: string, form: Record<string, string>, o: Opts = {}) =>
  send("POST", path, form, o);
const get = (path: string, o: Opts = {}) => send("GET", path, {}, o);
const confirmPost = (path: string, form: Record<string, string>, o: Opts = {}) =>
  post(path, { ...form, confirm: "yes" }, o);

// ---- seeding -----------------------------------------------------------------------------------

const stamp = new Date(T0).toISOString();
const iso = (ms: number) => new Date(ms).toISOString();
async function household(id: string, name: string) {
  await db
    .prepare('INSERT INTO "household" ("id","name","created_at") VALUES (?1,?2,?3)')
    .bind(id, name, Date.parse("2026-12-01T10:00:00Z"))
    .run();
}
async function member(
  userId: string,
  address: string,
  householdId: string,
  role: "owner" | "member",
  joinedAt: string,
) {
  await db
    .prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES (?1,'PERSONNAME-plugh',?2,1,?3,?3)`,
    )
    .bind(userId, address, stamp)
    .run();
  await db
    .prepare(
      'INSERT INTO "member" ("user_id","household_id","role","joined_at") VALUES (?1,?2,?3,?4)',
    )
    .bind(userId, householdId, role, Date.parse(joinedAt))
    .run();
}
let sessions = 0;
async function session(userId: string) {
  sessions += 1;
  await db
    .prepare(
      `INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","ipAddress","userAgent","userId")
       VALUES (?1,?2,?3,?4,?4,?5,?6,?7)`,
    )
    .bind(
      `SESSID-plugh-${sessions}`,
      iso(T0 + 30 * DAY),
      `${SESSTOKEN}-${sessions}`,
      stamp,
      IP,
      AGENT,
      userId,
    )
    .run();
}
async function invite(
  id: string,
  address: string,
  householdId: string,
  o: { by?: string | null; void?: number; cancelled?: boolean; createdAt?: number } = {},
) {
  await db
    .prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at","used_at","cancelled_at","void")
       VALUES (?1,?2,?3,'member',?4,?5,?6,NULL,?7,?8)`,
    )
    .bind(
      id,
      address,
      householdId,
      o.by === undefined ? null : o.by,
      o.createdAt ?? T0 - 1000,
      T0 + 5 * DAY,
      o.cancelled ? T0 : null,
      o.void ?? 0,
    )
    .run();
}
async function key(userId: string) {
  await db
    .prepare(
      `INSERT INTO "connector_user_key" ("user_id","key_hash","created_at","last_used_at") VALUES (?1,?2,?3,NULL)`,
    )
    .bind(userId, `${KEYHASH}-${userId}`, T0)
    .run();
}
async function fillList(id: string) {
  await runInDurableObject(env.HOUSEHOLD.getByName(id), (_i, state) => {
    const sql = state.storage.sql;
    for (const table of ["items", "adds", "stores"]) sql.exec(`DELETE FROM ${table}`);
    sql.exec("INSERT INTO items (id, data) VALUES ('i', ?)", JSON.stringify({ name: ITEM }));
    sql.exec("INSERT INTO adds (id, data) VALUES ('a', ?)", JSON.stringify({ note: NOTE }));
    sql.exec("INSERT INTO stores (id, data) VALUES ('s', ?)", JSON.stringify({ name: STORE }));
  });
}

/** Alpha: owner, a member with a key and a session, one waiting invitation. Beta: one member, one invitation. */
async function seed() {
  await household("alpha", "Alpha");
  await member("u-own", "owner@example.com", "alpha", "owner", "2026-12-01T10:00:00Z");
  await member("u-mem", "second@example.com", "alpha", "member", "2026-12-02T10:00:00Z");
  await session("u-mem");
  await session("u-own");
  await key("u-mem");
  await invite("inv-1", "waiting@example.com", "alpha", { by: "u-mem" });
  await household("beta", "Beta");
  await member("u-beta", "beta-person@example.com", "beta", "owner", "2026-12-03T10:00:00Z");
  await session("u-beta");
  await key("u-beta");
  await invite("inv-b", "beta-waiting@example.com", "beta", { by: "u-beta" });
  await fillList("alpha");
}

const rows = async (sql: string) => (await db.prepare(sql).all()).results;
/** Everything these actions could change, as one comparable value. */
async function snapshot(): Promise<string> {
  return JSON.stringify([
    await rows('SELECT * FROM "household" ORDER BY "id"'),
    await rows('SELECT * FROM "member" ORDER BY "user_id"'),
    await rows('SELECT * FROM "invite" ORDER BY "id"'),
    await rows('SELECT "id","userId" FROM "session" ORDER BY "id"'),
    await rows('SELECT * FROM "connector_user_key" ORDER BY "user_id"'),
    await rows('SELECT "id","email" FROM "user" ORDER BY "id"'),
    plunk.calls.length,
  ]);
}
const count = async (table: string) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())?.n;

const decodeEntities = (s: string) =>
  s
    .replace(/&#10;/g, "\n")
    .replace(/&#13;/g, "\r")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
/** The hidden fields of the page's first confirm form, decoded the way a browser would send them back. */
function hiddenFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, value] of html.matchAll(
    /<input type="hidden" name="([^"]*)" value="([^"]*)">/g,
  )) {
    out[decodeEntities(name as string)] = decodeEntities(value as string);
  }
  return out;
}
const ADMIN_404 = "<h1>Not found</h1>";

// ---- the table ---------------------------------------------------------------------------------

describe("the table of admin pages", () => {
  test("is exactly these routes: six actions, their form, the invite link pages and the read pages", () => {
    expect(ADMIN_PAGES.map((r) => `${r.method} ${r.pattern}`)).toEqual([
      "GET /admin/",
      "GET /admin",
      "GET /admin/households",
      "GET /admin/households/new",
      "POST /admin/households/new",
      "GET /admin/households/:id",
      "POST /admin/households/:id/invite",
      "POST /admin/households/:id/cancel-invitation",
      "POST /admin/households/:id/sign-out",
      "POST /admin/households/:id/revoke-key",
      "POST /admin/households/:id/remove-member",
      "GET /admin/links",
      "POST /admin/links/new",
      "POST /admin/links/:id/revoke",
      "GET /admin/admin.css",
    ]);
  });

  test("no route is for delete, export, import, restore, a new epoch or a sign-in code", () => {
    for (const r of ADMIN_PAGES) {
      expect(r.pattern, r.pattern).not.toMatch(/delete|export|import|restore|epoch|code/i);
    }
  });
});

// ---- the five household actions ----------------------------------------------------------------

describe("cancel an invitation", () => {
  const path = "/admin/households/alpha/cancel-invitation";
  test("the first POST says what will happen and does nothing", async () => {
    await seed();
    const before = await snapshot();
    const { text, status } = await post(path, { invite: "inv-1" });
    expect(status).toBe(200);
    expect(text).toContain("Cancel this invitation?");
    expect(text).toContain(
      "The invitation for waiting@example.com to join Alpha will stop working.",
    );
    expect(text).toContain(
      "Every waiting invitation for this address in this household is cancelled",
    );
    expect(hiddenFields(text)).toEqual({ invite: "inv-1", confirm: "yes" });
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("the confirmed POST cancels, shows the result and logs one line with no address", async () => {
    await seed();
    const { text, status } = await confirmPost(path, { invite: "inv-1" });
    expect(status).toBe(200);
    expect(text).toContain("Cancelled. The invitation for waiting@example.com no longer works.");
    expect(text).toContain('href="/admin/households/alpha"');
    const row = await db
      .prepare('SELECT "cancelled_at" FROM "invite" WHERE "id" = \'inv-1\'')
      .first<{ cancelled_at: number | null }>();
    expect(row?.cancelled_at).not.toBeNull();
    expect(pageLogs()).toEqual([
      { event: "admin_page", action: "cancel_invitation", cancelled: 1, household: "alpha" },
    ]);
    expect(logs.join("\n")).not.toContain("@example.com");
  });

  test("repeating the confirmed POST is harmless (the invitation is no longer listed: the admin 404)", async () => {
    await seed();
    await confirmPost(path, { invite: "inv-1" });
    const after = await snapshot();
    const again = await confirmPost(path, { invite: "inv-1" });
    expect(again.status).toBe(404);
    expect(again.text).toContain(ADMIN_404);
    expect(await snapshot()).toBe(after);
  });

  test("a cancel that finds nothing waiting says so (200); a bad address is a 400", async () => {
    await seed();
    const spec = PERSON_ACTIONS.find((a) => a.name === "cancel_invitation");
    const deps = { env, origin: "https://list.example.com", waitUntil: () => {} };
    const none = await spec?.run(deps, "alpha" as never, "nobody@example.com");
    expect(none?.result).toMatchObject({ status: 200 });
    expect(none?.result.message).toBe("Nothing to cancel: that invitation is no longer waiting.");
    const bad = await spec?.run(deps, "alpha" as never, "not an address");
    expect(bad?.result.status).toBe(400);
  });
});

describe("remove a member", () => {
  const path = "/admin/households/alpha/remove-member";
  test("the first POST says what will happen, names the person and does nothing", async () => {
    await seed();
    const before = await snapshot();
    const { text, status } = await post(path, { user: "u-mem" });
    expect(status).toBe(200);
    expect(text).toContain("Remove second@example.com from Alpha?");
    expect(text).toContain("They lose access to this household's list at once");
    expect(text).toContain("Their account is deleted, so they are signed out on every device");
    expect(text).toContain("They are not the owner, so the owner stays the same.");
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("the confirmed POST removes them completely, and logs one line", async () => {
    await seed();
    const { text, status } = await confirmPost(path, { user: "u-mem" });
    expect(status).toBe(200);
    expect(text).toContain("Removed. second@example.com no longer belongs to this household.");
    expect(await count("member")).toBe(2);
    expect(await rows('SELECT * FROM "user" WHERE "id" = \'u-mem\'')).toEqual([]);
    expect(await rows('SELECT * FROM "session" WHERE "userId" = \'u-mem\'')).toEqual([]);
    expect(await rows('SELECT * FROM "connector_user_key" WHERE "user_id" = \'u-mem\'')).toEqual(
      [],
    );
    // The other household is untouched.
    expect((await rows('SELECT * FROM "member" WHERE "household_id" = \'beta\'')).length).toBe(1);
    expect(pageLogs()).toEqual([
      { event: "admin_page", action: "remove_member", removed: 1, household: "alpha" },
    ]);
    expect(logs.join("\n")).not.toContain("second@example.com");
  });

  test("repeating it is harmless", async () => {
    await seed();
    await confirmPost(path, { user: "u-mem" });
    const after = await snapshot();
    const again = await confirmPost(path, { user: "u-mem" });
    expect(again.status).toBe(404);
    expect(await snapshot()).toBe(after);
  });

  test("an owner: the confirmation names the successor, and after confirming that person is the owner", async () => {
    await household("gamma", "Gamma");
    await member("g-own", "g-owner@example.com", "gamma", "owner", "2026-12-01T00:00:00Z");
    await member("g-late", "g-late@example.com", "gamma", "member", "2026-12-09T00:00:00Z");
    await member("g-early", "g-early@example.com", "gamma", "member", "2026-12-02T00:00:00Z");
    const p = "/admin/households/gamma/remove-member";
    const { text } = await post(p, { user: "g-own" });
    expect(text).toContain(
      "They are the owner. The member who joined earliest, g-early@example.com, becomes the owner.",
    );
    await confirmPost(p, { user: "g-own" });
    const roles = await rows(
      'SELECT "user_id","role" FROM "member" WHERE "household_id" = \'gamma\' ORDER BY "user_id"',
    );
    expect(roles).toEqual([
      { user_id: "g-early", role: "owner" },
      { user_id: "g-late", role: "member" },
    ]);
  });

  test("another owner remaining, and the last member, are each said plainly", async () => {
    await household("two", "Two");
    await member("t1", "t1@example.com", "two", "owner", "2026-12-01T00:00:00Z");
    await member("t2", "t2@example.com", "two", "owner", "2026-12-02T00:00:00Z");
    expect((await post("/admin/households/two/remove-member", { user: "t1" })).text).toContain(
      "They are an owner, and another owner remains.",
    );
    await household("solo", "Solo");
    await member("s1", "s1@example.com", "solo", "owner", "2026-12-01T00:00:00Z");
    const p = "/admin/households/solo/remove-member";
    expect((await post(p, { user: "s1" })).text).toContain(
      "They are the last member. The household stays, with nobody in it, and its list is kept.",
    );
    await confirmPost(p, { user: "s1" });
    expect(await count("household")).toBe(2);
    expect((await get("/admin/households/solo")).text).toContain("<h2>Invite someone</h2>");
  });

  test("a remove that finds no such member says so (200)", async () => {
    await seed();
    const spec = PERSON_ACTIONS.find((a) => a.name === "remove_member");
    const r = await spec?.run(
      { env, origin: "https://x.example.com", waitUntil: () => {} },
      "alpha" as never,
      "nobody@example.com",
    );
    expect(r?.result).toMatchObject({
      status: 200,
      message: "Nothing to remove: they are no longer a member.",
    });
  });
});

describe("sign out everywhere", () => {
  const path = "/admin/households/alpha/sign-out";
  test("the first POST says what will happen and does nothing", async () => {
    await seed();
    const before = await snapshot();
    const { text } = await post(path, { user: "u-mem" });
    expect(text).toContain(
      "Sign second@example.com out of every device they are signed in on. They are a member of Alpha.",
    );
    expect(text).toContain(
      "They can sign in again with a new code sent to their address. Only their sign-ins end: their account, their household and its list stay as they are.",
    );
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("the confirmed POST ends the sessions; the repeat is harmless; nothing else changes", async () => {
    await seed();
    const { text, status } = await confirmPost(path, { user: "u-mem" });
    expect(status).toBe(200);
    expect(text).toContain("Signed out. Every device of second@example.com is signed out");
    expect(await rows('SELECT * FROM "session" WHERE "userId" = \'u-mem\'')).toEqual([]);
    expect((await rows('SELECT * FROM "session" WHERE "userId" = \'u-own\'')).length).toBe(1);
    expect(await count("member")).toBe(3);
    const lines = pageLogs();
    expect(lines).toEqual([{ event: "admin_page", action: "sign_out", household: "alpha" }]);
    const again = await confirmPost(path, { user: "u-mem" });
    expect(again.status).toBe(200);
    expect(again.text).toContain("Signed out.");
    expect(await count("member")).toBe(3);
  });

  test("not configured is a 503 and changes nothing", async () => {
    await seed();
    const before = await snapshot();
    const { status, text } = await confirmPost(
      path,
      { user: "u-mem" },
      { settings: { BETTER_AUTH_SECRET: "" } },
    );
    expect(status).toBe(503);
    expect(text).toContain("Signing people out is not available");
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("a real signed-in member's cookie stops working; another member's still works", async () => {
    await createHousehold(db, "Real", ["real-one@example.com"], "");
    await createHousehold(db, "Other", ["real-two@example.com"], "");
    const cookieOne = await becomeMemberWith("real-one@example.com", { ALLOWED_EMAILS: "" });
    const cookieTwo = await becomeMemberWith("real-two@example.com", { ALLOWED_EMAILS: "" });
    expect(
      (await call("/api/session", { cookie: cookieOne, env: { ALLOWED_EMAILS: "" } })).status,
      "one before",
    ).toBe(200);
    expect(
      (await call("/api/session", { cookie: cookieTwo, env: { ALLOWED_EMAILS: "" } })).status,
      "two before",
    ).toBe(200);
    const target = await db
      .prepare(
        `SELECT m."user_id" AS id, m."household_id" AS h FROM "member" m JOIN "user" u ON u."id" = m."user_id" WHERE u."email" = 'real-one@example.com'`,
      )
      .first<{ id: string; h: string }>();
    const { status } = await confirmPost(`/admin/households/${target?.h}/sign-out`, {
      user: target?.id ?? "",
    });
    expect(status).toBe(200);
    expect(
      (await call("/api/session", { cookie: cookieOne, env: { ALLOWED_EMAILS: "" } })).status,
      "one after",
    ).toBe(401);
    expect(
      (await call("/api/session", { cookie: cookieTwo, env: { ALLOWED_EMAILS: "" } })).status,
      "two after",
    ).toBe(200);
  });
});

describe("revoke a connector key", () => {
  const path = "/admin/households/alpha/revoke-key";
  test("the first POST says what will happen and does nothing", async () => {
    await seed();
    const before = await snapshot();
    const { text } = await post(path, { user: "u-mem" });
    expect(text).toContain("Revoke the Claude connector key of second@example.com in Alpha.");
    expect(text).toContain(
      "Claude can no longer reach the household's list with that key. They can make a new key in the app.",
    );
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("the confirmed POST deletes only that key; the repeat says they had none", async () => {
    await seed();
    const { text } = await confirmPost(path, { user: "u-mem" });
    expect(text).toContain("Revoked. That key no longer works.");
    expect(await rows('SELECT * FROM "connector_user_key" WHERE "user_id" = \'u-mem\'')).toEqual(
      [],
    );
    expect(
      (await rows('SELECT * FROM "connector_user_key" WHERE "user_id" = \'u-beta\'')).length,
    ).toBe(1);
    expect(pageLogs()).toEqual([
      { event: "admin_page", action: "revoke_key", revoked: 1, household: "alpha" },
    ]);
    const again = await confirmPost(path, { user: "u-mem" });
    expect(again.status).toBe(200);
    expect(again.text).toContain("They had no connector key.");
    expect((await rows('SELECT * FROM "connector_user_key"')).length).toBe(1);
  });

  test("the button shows only for a member who has a key", async () => {
    await seed();
    const html = (await get("/admin/households/alpha")).text;
    expect(html).toContain('aria-label="Revoke connector key: second@example.com"');
    expect(html).not.toContain('aria-label="Revoke connector key: owner@example.com"');
  });
});

describe("invite to a household nobody has joined", () => {
  const path = "/admin/households/empty/invite";
  const emptyHousehold = () => household("empty", "Empty House");

  test("the page offers the form only when there are no members", async () => {
    await seed();
    await emptyHousehold();
    const withMembers = (await get("/admin/households/alpha")).text;
    expect(withMembers).not.toContain("/admin/households/alpha/invite");
    expect(withMembers).toContain(
      "Members invite people themselves from the app's Household screen.",
    );
    const empty = (await get("/admin/households/empty")).text;
    expect(empty).toContain('<form method="post" action="/admin/households/empty/invite">');
    expect(empty).toContain('<label for="invite-address">Address to invite</label>');
  });

  test("the first POST says what will happen, when it ends, and makes nothing", async () => {
    await emptyHousehold();
    const before = await snapshot();
    const { text, status } = await post(path, { email: " New.Person@Example.com " });
    expect(status).toBe(200);
    expect(text).toContain("Invite new.person@example.com to join Empty House.");
    expect(text).toContain(
      "An invitation email will be sent to that address, unless the allow list",
    );
    expect(text).toContain("The invitation ends 7 days after it is made.");
    expect(hiddenFields(text)).toEqual({ email: "new.person@example.com", confirm: "yes" });
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("it says plainly when no email can go out", async () => {
    await emptyHousehold();
    expect(
      (await post(path, { email: "a@example.com" }, { settings: { EMAIL_SENDING: "off" } })).text,
    ).toContain("Email sending is off, so no email will be sent. The invitations are still made.");
    expect(
      (await post(path, { email: "a@example.com" }, { settings: { APP_URL: undefined } })).text,
    ).toContain("The app's address (APP_URL) is not set, so no email will be sent.");
  });

  test("the confirmed POST invites, emails, shows the end date and logs one line", async () => {
    await emptyHousehold();
    const { text, status } = await confirmPost(path, { email: "new.person@example.com" });
    expect(status).toBe(200);
    expect(text).toContain("Invited. An invitation email went to new.person@example.com.");
    expect(text).toMatch(/It ends on \d{4}-\d{2}-\d{2}\./);
    expect(plunk.calls.length).toBe(1);
    const made = await rows('SELECT "email","household_id","invited_by","void" FROM "invite"');
    expect(made).toEqual([
      { email: "new.person@example.com", household_id: "empty", invited_by: null, void: 0 },
    ]);
    expect(pageLogs()).toEqual([
      {
        event: "admin_page",
        action: "invite",
        invited: 1,
        usable: 1,
        listed: 1,
        emailed: 1,
        household: "empty",
      },
    ]);
    expect(
      pageLogs()
        .map((l) => JSON.stringify(l))
        .join(""),
    ).not.toContain("@");
  });

  test("with email off it says it was invited but not emailed", async () => {
    await emptyHousehold();
    const { text } = await confirmPost(
      path,
      { email: "quiet@example.com" },
      { settings: { EMAIL_SENDING: "off" } },
    );
    expect(text).toContain("Invited, but not emailed: email sending is off.");
    expect(plunk.calls.length).toBe(0);
  });

  test("repeating it makes a second record that cannot be used, and says so", async () => {
    await emptyHousehold();
    await confirmPost(path, { email: "twice@example.com" });
    const again = await confirmPost(path, { email: "twice@example.com" });
    expect(again.status).toBe(200);
    expect(again.text).toContain(
      "it cannot be used: the address was already invited or is already a member.",
    );
    expect(plunk.calls.length).toBe(1);
    expect(await rows('SELECT 1 FROM "invite" WHERE "void" = 0')).toHaveLength(1);
  });

  test("a household with members refuses at both steps (409), however the POST is made", async () => {
    await seed();
    const before = await snapshot();
    const first = await post("/admin/households/alpha/invite", { email: "new@example.com" });
    expect(first.status).toBe(409);
    expect(first.text).toContain(
      "This household has members, so the operator cannot invite into it.",
    );
    expect(pageLogs()).toEqual([]);
    const second = await confirmPost("/admin/households/alpha/invite", {
      email: "new@example.com",
    });
    expect(second.status).toBe(409);
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([
      { event: "admin_page", action: "invite", invited: 0, hasMembers: 1, household: "alpha" },
    ]);
  });

  test("a bad address is a 400 and nothing is made", async () => {
    await emptyHousehold();
    for (const form of [{ email: "nope" }, { email: "" }, {} as Record<string, string>]) {
      const r = await confirmPost(path, form);
      expect(r.status).toBe(400);
      expect(r.text).toContain("That request could not be understood.");
    }
    expect(await count("invite")).toBe(0);
  });
});

// ---- create a household ------------------------------------------------------------------------

describe("create a household", () => {
  const path = "/admin/households/new";
  const NAME = "Maple & Oak";
  const ADDRESSES = "  Owner@Example.com \n\n friend+1@example.com\r\nFRIEND+1@example.com\n";

  test("GET shows the form, and the list page links to it", async () => {
    const form = await get(path);
    expect(form.status).toBe(200);
    expect(form.text).toContain('<form method="post" action="/admin/households/new">');
    expect(form.text).toContain('<label for="household-name">Household name</label>');
    expect(form.text).toContain("The first address becomes the owner.");
    expect(form.text).toContain(`at most ${MAX_CREATE_ADDRESSES}`);
    expect((await get("/admin/households")).text).toContain(
      '<a href="/admin/households/new">New household</a>',
    );
    expect((await get("/admin/")).text).not.toContain("New household");
  });

  test("the first POST shows the names as typed, makes nothing and sends nothing", async () => {
    const before = await snapshot();
    const { text, status } = await post(path, { name: NAME, addresses: ADDRESSES });
    expect(status).toBe(200);
    expect(text).toContain("A household called Maple &amp; Oak will be made.");
    expect(text).toContain("The owner will be Owner@Example.com.");
    expect(text).toContain("Also invited: friend+1@example.com, FRIEND+1@example.com.");
    expect(text).toContain("Up to 2 invitation emails will be sent.");
    expect(hiddenFields(text)).toEqual({
      name: NAME,
      addresses: "Owner@Example.com\nfriend+1@example.com\nFRIEND+1@example.com",
      confirm: "yes",
    });
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("hostile text is shown as text, in the sentences and in the hidden fields", async () => {
    const hostile = `<script>alert(1)</script> "Q" & 'x'`;
    const { text } = await post(path, {
      name: hostile,
      addresses: `a"b@example.com\n<i>@example.com`,
    });
    expect(text).not.toContain("<script");
    expect(text).not.toContain("<i>");
    expect(text).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &quot;Q&quot; &amp; 'x'");
    expect(hiddenFields(text).name).toBe(hostile);
    expect(hiddenFields(text).addresses).toBe(`a"b@example.com\n<i>@example.com`);
  });

  test("posting back exactly the hidden values makes the household, and the result lists each address", async () => {
    const shown = hiddenFields((await post(path, { name: NAME, addresses: ADDRESSES })).text);
    const { text, status } = await post(path, shown);
    expect(status).toBe(200);
    expect(text).toContain("The household was made and its list is ready.");
    expect(text).toMatch(/<a href="\/admin\/households\/[A-Za-z0-9_-]+">Maple &amp; Oak<\/a>/);
    expect(text).toContain('<th scope="row">owner@example.com</th><td>emailed</td>');
    expect(text).toContain('<th scope="row">friend+1@example.com</th><td>emailed</td>');
    expect(plunk.calls.length).toBe(2);
    const made = await rows('SELECT "name" FROM "household"');
    expect(made).toEqual([{ name: NAME }]);
    const lines = pageLogs();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      action: "create_household",
      created: 1,
      addresses: 2,
      emailed: 2,
    });
    expect(JSON.stringify(lines)).not.toContain("example.com");
    expect(JSON.stringify(lines)).not.toContain("Maple");
  });

  test("repeating the confirmed POST does no further harm (owner unusable, nothing more made)", async () => {
    const shown = hiddenFields((await post(path, { name: NAME, addresses: ADDRESSES })).text);
    await post(path, shown);
    const after = await snapshot();
    const again = await post(path, shown);
    expect(again.status).toBe(409);
    expect(again.text).toContain("The first address cannot own a new household");
    expect(await snapshot()).toBe(after);
  });

  test("the result lists one not emailed (email off) and one that cannot be used", async () => {
    await household("prior", "Prior");
    await invite("prior-inv", "taken@example.com", "prior", { by: null });
    const { text } = await post(
      path,
      { name: "Fresh", addresses: "boss@example.com\ntaken@example.com", confirm: "yes" },
      { settings: { EMAIL_SENDING: "off" } },
    );
    expect(text).toContain(
      '<th scope="row">boss@example.com</th><td>not emailed: email sending is off</td>',
    );
    expect(text).toContain(
      '<th scope="row">taken@example.com</th><td>cannot be used: already invited or already a member</td>',
    );
    expect(plunk.calls.length).toBe(0);
  });

  test("the confirmation says when no email can go out", async () => {
    const off = await post(
      path,
      { name: "Fresh", addresses: "a@example.com" },
      { settings: { EMAIL_SENDING: "off" } },
    );
    expect(off.text).toContain("Email sending is off, so no email will be sent.");
    const noUrl = await post(
      path,
      { name: "Fresh", addresses: "a@example.com" },
      { settings: { APP_URL: undefined } },
    );
    expect(noUrl.text).toContain("The app's address (APP_URL) is not set");
  });

  test.each([
    ["invalid_name", { name: "<b>link http://x.example.com</b>", addresses: "a@example.com" }, 400],
    ["no_addresses", { name: "Fresh", addresses: " \n \n" }, 400],
    [
      "too_many_addresses",
      {
        name: "Fresh",
        addresses: Array.from(
          { length: MAX_CREATE_ADDRESSES + 1 },
          (_, n) => `p${n}@example.com`,
        ).join("\n"),
      },
      400,
    ],
    ["invalid_address", { name: "Fresh", addresses: "ok@example.com\nnot-an-address" }, 400],
  ] as const)(
    "%s re-shows the form with the typed values and its sentence",
    async (code, form, status) => {
      const before = await snapshot();
      const r = await post(path, { ...form, confirm: "yes" });
      expect(r.status).toBe(status);
      expect(r.text).toContain(esc(CREATE_ERRORS[code].message));
      expect(r.text).toContain('<form method="post" action="/admin/households/new">');
      expect(r.text).toContain(`value="${esc(form.name)}"`);
      expect(await snapshot()).toBe(before);
    },
  );

  test("owner_unusable (the first address is already a member) is a 409 and makes nothing", async () => {
    await seed();
    const before = await snapshot();
    const r = await post(path, {
      name: "Fresh",
      addresses: "owner@example.com\nother@example.com",
      confirm: "yes",
    });
    expect(r.status).toBe(409);
    expect(r.text).toContain(esc(CREATE_ERRORS.owner_unusable.message));
    expect(await snapshot()).toBe(before);
  });

  test("every error code has a sentence, a sensible status, and rollback_failed says a half-made household may remain", () => {
    expect(Object.keys(CREATE_ERRORS).sort()).toEqual([
      "holds_earlier_list",
      "internal",
      "invalid_address",
      "invalid_name",
      "no_addresses",
      "owner_unusable",
      "rollback_failed",
      "too_many_addresses",
    ]);
    for (const e of Object.values(CREATE_ERRORS)) {
      expect(e.message.length).toBeGreaterThan(30);
      expect([400, 409, 500]).toContain(e.status);
    }
    expect(CREATE_ERRORS.rollback_failed.message).toContain("a half-made household may remain");
    expect(CREATE_ERRORS.rollback_failed.message).toContain("command-line tool's check");
  });
});
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ---- refusals every person action can return ---------------------------------------------------

describe("what each action says for a refusal", () => {
  const deps = { env, origin: "https://list.example.com", waitUntil: () => {} };
  test("bad_request is a 400 for each; the others are 200 'nothing to do'", async () => {
    await seed();
    for (const spec of PERSON_ACTIONS) {
      const bad = await spec.run(deps, "alpha" as never, "not an address");
      expect(bad.result.status, spec.name).toBe(400);
      expect(bad.result.kind).toBe("error");
    }
  });
});

// ---- cross-household and malformed ids ---------------------------------------------------------

describe("ids that do not belong", () => {
  const cases: [string, string][] = [
    ["cancel-invitation", "invite"],
    ["remove-member", "user"],
    ["sign-out", "user"],
    ["revoke-key", "user"],
  ];
  test("another household's user or invitation id acts on no one and is the admin 404", async () => {
    await seed();
    const before = await snapshot();
    for (const [action, kind] of cases) {
      const other = kind === "invite" ? "inv-b" : "u-beta";
      for (const step of [post, confirmPost]) {
        const r = await step(`/admin/households/alpha/${action}`, { [kind]: other });
        expect(r.status, action).toBe(404);
        expect(r.text).toContain(ADMIN_404);
      }
    }
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("unknown, malformed, missing and doubled ids are the admin 404, and nothing happens", async () => {
    await seed();
    const before = await snapshot();
    const bad = ["nope", "", "u-mem ", "../u-mem", "u-mem%00", "x".repeat(65), "u-mem'--"];
    for (const [action, kind] of cases) {
      for (const value of bad) {
        for (const step of [post, confirmPost]) {
          const r = await step(`/admin/households/alpha/${action}`, { [kind]: value });
          expect(r.status, `${action} ${value}`).toBe(404);
        }
      }
      expect((await confirmPost(`/admin/households/alpha/${action}`, {})).status).toBe(404);
      // A person's address is never an id.
      const byAddress = await confirmPost(`/admin/households/alpha/${action}`, {
        [kind]: "second@example.com",
      });
      expect(byAddress.status).toBe(404);
    }
    expect(await snapshot()).toBe(before);
  });

  test("an unknown household in the path is a 404 and no household object is reached", async () => {
    await seed();
    const asked: string[] = [];
    const real = env.HOUSEHOLD;
    const HOUSEHOLD = {
      getByName: (name: string) => {
        asked.push(name);
        return real.getByName(name);
      },
    };
    for (const action of [
      "invite",
      "cancel-invitation",
      "sign-out",
      "revoke-key",
      "remove-member",
    ]) {
      const r = await confirmPost(
        `/admin/households/nowhere/${action}`,
        { user: "u-mem", invite: "inv-1", email: "a@example.com" },
        { settings: { HOUSEHOLD } },
      );
      expect(r.status).toBe(404);
    }
    expect(asked).toEqual([]);
  });
});

// ---- the daily ceiling -------------------------------------------------------------------------

describe("the daily ceiling on invitation requests from these pages", () => {
  async function operatorRows(n: number, by: string | null = null) {
    await household("ceil", "Ceil");
    for (let k = 0; k < n; k++)
      await invite(`c-${by ?? "op"}-${k}`, `c${k}-${by ?? "op"}@example.com`, "ceil", {
        by,
        cancelled: true,
      });
  }
  const create = { name: "Fresh", addresses: "new-owner@example.com" };

  test("at the limit, create refuses at the confirmation and at the confirmed step (429), making nothing", async () => {
    await operatorRows(MAX_PAGE_INVITES_PER_DAY);
    const before = await snapshot();
    for (const step of [post, confirmPost]) {
      const r = await step("/admin/households/new", create);
      expect(r.status).toBe(429);
      expect(r.text).toContain(
        "The day's ceiling on invitation requests from these pages is reached",
      );
      expect(r.text).toContain(`${MAX_PAGE_INVITES_PER_DAY} requests were counted`);
      expect(r.text).toContain("The command-line tool is not limited.");
    }
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("at the limit, invite refuses at both steps too", async () => {
    await operatorRows(MAX_PAGE_INVITES_PER_DAY);
    await household("empty", "Empty House");
    const before = await snapshot();
    for (const step of [post, confirmPost]) {
      const r = await step("/admin/households/empty/invite", { email: "x@example.com" });
      expect(r.status).toBe(429);
    }
    expect(await snapshot()).toBe(before);
  });

  test("one below the limit allows one but refuses two addresses", async () => {
    await operatorRows(MAX_PAGE_INVITES_PER_DAY - 1);
    const two = await post("/admin/households/new", {
      name: "Fresh",
      addresses: "a@example.com\nb@example.com",
    });
    expect(two.status).toBe(429);
    expect(two.text).toContain("this would add 2");
    await household("empty", "Empty House");
    expect(
      (await confirmPost("/admin/households/empty/invite", { email: "x@example.com" })).status,
    ).toBe(200);
    // Now at the limit.
    expect((await confirmPost("/admin/households/new", create)).status).toBe(429);
  });

  test("member-made invitations do not count", async () => {
    await operatorRows(MAX_PAGE_INVITES_PER_DAY, "u-someone");
    expect((await post("/admin/households/new", create)).status).toBe(200);
  });

  test("operator rows older than a day do not count", async () => {
    await household("ceil", "Ceil");
    for (let k = 0; k < MAX_PAGE_INVITES_PER_DAY; k++) {
      await invite(`old-${k}`, `old${k}@example.com`, "ceil", {
        cancelled: true,
        createdAt: T0 - 2 * DAY,
      });
    }
    expect((await post("/admin/households/new", create)).status).toBe(200);
  });
});

// ---- requests that must never reach an action --------------------------------------------------

describe("the gate in front of every action", () => {
  const targets: [string, Record<string, string>][] = [
    ["/admin/households/new", { name: "Fresh", addresses: "g@example.com" }],
    ["/admin/households/empty/invite", { email: "g@example.com" }],
    ["/admin/households/alpha/cancel-invitation", { invite: "inv-1" }],
    ["/admin/households/alpha/remove-member", { user: "u-mem" }],
    ["/admin/households/alpha/sign-out", { user: "u-mem" }],
    ["/admin/households/alpha/revoke-key", { user: "u-mem" }],
  ];

  test("GET on each household action path is a 404", async () => {
    for (const [path] of targets.slice(1)) expect((await get(path)).status, path).toBe(404);
  });

  test("a POST with no Origin, a foreign Origin, cross-site, a JSON body or no token is the gate's 404 and does nothing", async () => {
    await seed();
    await household("empty", "Empty House");
    const before = await snapshot();
    const variants: Opts[] = [
      { origin: null },
      { origin: "https://evil.example.com" },
      { site: "cross-site" },
      { type: "application/json", rawBody: '{"confirm":"yes"}' },
      { token: null },
    ];
    for (const [path, form] of targets) {
      for (const v of variants) {
        const r = await confirmPost(path, form, v);
        expect(r.status, `${path} ${JSON.stringify(v)}`).toBe(404);
        expect(r.text).toBe("Not found");
      }
    }
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });
});

// ---- the household page's forms ----------------------------------------------------------------

describe("the household page's forms", () => {
  test("each row has its own small form with one hidden id and a button named for the person", async () => {
    await seed();
    const html = (await get("/admin/households/alpha")).text;
    expect(html).toContain(
      '<form method="post" action="/admin/households/alpha/remove-member"><input type="hidden" name="user" value="u-mem">',
    );
    expect(html).toContain('aria-label="Remove: second@example.com"');
    expect(html).toContain('aria-label="Sign out everywhere: owner@example.com"');
    expect(html).toContain(
      '<form method="post" action="/admin/households/alpha/cancel-invitation"><input type="hidden" name="invite" value="inv-1">',
    );
    expect(html).toContain('aria-label="Cancel invitation for waiting@example.com"');
    expect(html).toContain('<th scope="col">Actions</th>');
  });
});

// ---- the whole file's responses, and privacy ---------------------------------------------------

describe("every response in this file", () => {
  test("has the admin headers, no redirect, no script or style or handler, only plain post forms", async () => {
    // Drive every page once more so the sweep covers all kinds of response.
    await seed();
    await household("empty", "Empty House");
    await get("/admin/households/new");
    await post("/admin/households/new", { name: "Fresh", addresses: "z@example.com" });
    await post("/admin/households/empty/invite", { email: "z@example.com" });
    await confirmPost("/admin/households/empty/invite", { email: "z@example.com" });
    await post("/admin/households/alpha/remove-member", { user: "u-mem" });
    await post("/admin/households/alpha/remove-member", { user: "nope" });
    await get("/admin/households/alpha");
    await get("/admin/households/empty");
    await get("/admin/households");
    await get("/admin/");
    await get("/admin/admin.css");
    expect(everyResponse.length).toBeGreaterThan(50);
    for (const { path, res, text } of everyResponse) {
      expect(res.headers.get("location"), path).toBeNull();
      for (const [name, value] of Object.entries(ADMIN_HEADERS)) {
        expect(res.headers.get(name), `${path} ${name}`).toBe(value);
      }
      expect(text, path).not.toContain("<script");
      expect(text, path).not.toContain(' style="');
      expect(text, path).not.toMatch(/\son[a-z]+=/i);
      expect(text, path).not.toContain("javascript:");
      expect(text, path).not.toContain("&amp;amp;");
      expect(text, path).not.toContain("&amp;quot;");
      expect(text, path).not.toContain("&amp;lt;");
      for (const [, tag] of text.matchAll(/<form\b([^>]*)>/g)) {
        expect(tag, path).toMatch(/^ method="post" action="\/admin\/[A-Za-z0-9_/-]+"$/);
      }
      for (const [, value] of text.matchAll(/(?:href|action)="([^"]*)"/g)) {
        expect(value, `${path} ${value}`).not.toMatch(/@|%40/);
      }
    }
  });

  test("no page or result shows a list item, note, store, IP address, browser, session token or key hash", async () => {
    await seed();
    await household("empty", "Empty House");
    const texts: string[] = [];
    const keep = async (p: Promise<{ text: string }>) => texts.push((await p).text);
    await keep(get("/admin/households/alpha"));
    await keep(get("/admin/households/new"));
    await keep(post("/admin/households/alpha/remove-member", { user: "u-mem" }));
    await keep(post("/admin/households/alpha/sign-out", { user: "u-mem" }));
    await keep(post("/admin/households/alpha/revoke-key", { user: "u-mem" }));
    await keep(post("/admin/households/alpha/cancel-invitation", { invite: "inv-1" }));
    await keep(confirmPost("/admin/households/alpha/revoke-key", { user: "u-mem" }));
    await keep(confirmPost("/admin/households/alpha/sign-out", { user: "u-mem" }));
    await keep(confirmPost("/admin/households/alpha/cancel-invitation", { invite: "inv-1" }));
    await keep(confirmPost("/admin/households/alpha/remove-member", { user: "u-mem" }));
    await keep(post("/admin/households/empty/invite", { email: "z@example.com" }));
    await keep(confirmPost("/admin/households/empty/invite", { email: "z@example.com" }));
    await keep(post("/admin/households/new", { name: "Fresh", addresses: "z2@example.com" }));
    await keep(
      confirmPost("/admin/households/new", { name: "Fresh", addresses: "z2@example.com" }),
    );
    await keep(get("/admin/households/alpha"));
    await keep(get("/admin/households/nope"));
    for (const text of [...texts, ...logs]) {
      for (const secret of [
        IP,
        AGENT,
        "Quux",
        ITEM,
        NOTE,
        STORE,
        SESSTOKEN,
        "SESSID-plugh",
        "PERSONNAME-plugh",
        KEYHASH,
      ]) {
        expect(text, secret).not.toContain(secret);
      }
    }
    for (const line of logs) {
      for (const secret of [
        "u-mem",
        "inv-1",
        "second@example.com",
        "operator@example.com",
        "z@example.com",
      ]) {
        expect(line, secret).not.toContain(secret);
      }
    }
  });
});

describe("text is escaped exactly once", () => {
  const NAME = 'Fish & Chips "R" Us';
  const ONCE = "Fish &amp; Chips &quot;R&quot; Us";
  test("through the create confirmation and result, and the remove confirmation and result", async () => {
    const shown = await post("/admin/households/new", {
      name: NAME,
      addresses: "fish+chips@example.com",
    });
    expect(shown.text).toContain(`A household called ${ONCE} will be made.`);
    expect(shown.text).toContain("The owner will be fish+chips@example.com.");
    // The action refuses quote marks in a name, so the result page is checked with an ampersand only.
    const made = await post("/admin/households/new", {
      name: "Fish & Chips Us",
      addresses: "fish+chips@example.com",
      confirm: "yes",
    });
    expect(made.status).toBe(200);
    expect(made.text).toContain(">Fish &amp; Chips Us</a>");
    expect(made.text).toContain("<td>emailed</td>");
    // A household with the quoted name, made directly, for the remove pages.
    await household("fc", NAME);
    const hid = "fc";
    await member("fc-user", "fish+chips2@example.com", hid, "member", "2026-12-05T00:00:00Z");
    const path = `/admin/households/${hid}/remove-member`;
    const ask = await post(path, { user: "fc-user" });
    expect(ask.text).toContain(`Remove fish+chips2@example.com from ${ONCE}?`);
    const done = await confirmPost(path, { user: "fc-user" });
    expect(done.text).toContain(
      "Removed. fish+chips2@example.com no longer belongs to this household.",
    );
    expect(done.text).toContain(`Back to ${ONCE}`);
    for (const r of [shown, made, ask, done]) expect(r.text).not.toContain("&amp;amp;");
    // The form pages echo it once-escaped too.
    const again = await post("/admin/households/new", { name: NAME, addresses: "" });
    expect(again.text).toContain(`value="${ONCE}"`);
    expect(again.text).not.toContain("&amp;amp;");
  });
});

describe("a member with no address", () => {
  test("is shown as 'no address' with no buttons and a note, and no action can name them", async () => {
    await household("noaddr", "No Address");
    await member("na-1", "", "noaddr", "owner", "2026-12-01T00:00:00Z");
    const html = (await get("/admin/households/noaddr")).text;
    expect(html).toContain('<th scope="row">no address</th>');
    expect(html).toContain(
      "A member with no address can only be managed with the command-line tool.",
    );
    expect(html).not.toContain("na-1");
    expect(html).not.toContain("/admin/households/noaddr/remove-member");
    const before = await snapshot();
    for (const action of ["remove-member", "sign-out", "revoke-key"]) {
      for (const step of [post, confirmPost]) {
        const r = await step(`/admin/households/noaddr/${action}`, { user: "na-1" });
        expect(r.status, action).toBe(404);
        expect(r.text).toContain(ADMIN_404);
      }
    }
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });
});

describe("when a confirmed create fails part-way", () => {
  test("the gate answers the fixed 500, leaks nothing, and a repeat is refused without making more", async () => {
    const real = env.DB;
    // Fails the code-allowance reset, which runs after the household and its invitations exist.
    const DB = {
      prepare(sql: string) {
        if (sql.includes('DELETE FROM "code_request" WHERE "email" = ?1')) {
          throw new Error("boom private-owner@example.com Quiet Cottage");
        }
        return real.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => real.batch(statements),
      exec: (query: string) => real.exec(query),
      dump: () => real.dump(),
    };
    const form = { name: "Quiet Cottage", addresses: "private-owner@example.com" };
    const first = await confirmPost("/admin/households/new", form, { settings: { DB } });
    expect(first.status).toBe(500);
    expect(first.text).toBe(
      "Something went wrong. If you were making a change, look at the Households page before trying again: part of it may have been done.",
    );
    for (const [name, value] of Object.entries(ADMIN_HEADERS)) {
      expect(first.res.headers.get(name), name).toBe(value);
    }
    for (const line of logs) {
      expect(line).not.toContain("private-owner");
      expect(line).not.toContain("Quiet Cottage");
    }
    expect(await count("household")).toBe(1);
    const after = await snapshot();
    const again = await confirmPost("/admin/households/new", form);
    expect(again.status).toBe(409);
    expect(again.text).toContain(esc(CREATE_ERRORS.owner_unusable.message));
    expect(again.text).toContain("it may already exist: look at the Households page.");
    expect(await snapshot()).toBe(after);
  });
});

describe("what counts as confirming", () => {
  const targets: [string, Record<string, string>][] = [
    ["/admin/households/new", { name: "Fresh", addresses: "g@example.com" }],
    ["/admin/households/empty/invite", { email: "g@example.com" }],
    ["/admin/households/alpha/cancel-invitation", { invite: "inv-1" }],
    ["/admin/households/alpha/remove-member", { user: "u-mem" }],
    ["/admin/households/alpha/sign-out", { user: "u-mem" }],
    ["/admin/households/alpha/revoke-key", { user: "u-mem" }],
  ];

  test("only exactly 'yes' performs: every other value shows the confirmation and changes nothing", async () => {
    await seed();
    await household("empty", "Empty House");
    const before = await snapshot();
    for (const [path, form] of targets) {
      for (const value of ["YES", "true", "1", "", "yes ", "no", "Yes"]) {
        const r = await post(path, { ...form, confirm: value });
        expect(r.status, `${path} [${value}]`).toBe(200);
        expect(r.text, `${path} [${value}]`).toContain(
          '<input type="hidden" name="confirm" value="yes">',
        );
      }
    }
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
    expect(plunk.calls.length).toBe(0);
  });

  test("more refused requests: same-site, Origin null, a sibling host, a repeated confirm key", async () => {
    await seed();
    await household("empty", "Empty House");
    const before = await snapshot();
    for (const [path, form] of targets) {
      const base = new URLSearchParams({ ...form, confirm: "yes" }).toString();
      const variants: Opts[] = [
        { site: "same-site" },
        { origin: "null" },
        { origin: "https://app.example.com" },
        { rawBody: `${base}&confirm=yes` },
      ];
      for (const v of variants) {
        const r = await post(path, form, { rawBody: base, ...v });
        expect(r.status, `${path} ${JSON.stringify(v)}`).toBe(404);
        expect(r.text).toBe("Not found");
      }
    }
    expect(await snapshot()).toBe(before);
    expect(pageLogs()).toEqual([]);
  });

  test("a confirmed request that is refused logs counts only, once", async () => {
    await seed();
    await confirmPost("/admin/households/alpha/invite", { email: "late@example.com" });
    expect(pageLogs()).toEqual([
      { event: "admin_page", action: "invite", invited: 0, hasMembers: 1, household: "alpha" },
    ]);
    expect(logs.join("\n")).not.toContain("late@example.com");
  });
});
