import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import {
  clampPageSize,
  countsFor,
  deploymentTotals,
  householdDetail,
  householdRows,
  MAX_PAGE_SIZE,
} from "../../worker/admin-stats.ts";
import type { HouseholdCounts } from "../../worker/household.ts";
import { createHousehold, listPendingInvites } from "../../worker/households.ts";
import { becomeMemberWith } from "./admin-helpers.ts";
import { resetDatabase } from "./helpers.ts";

resetDatabase();
const db = env.DB;
const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const DAY = 24 * 3600 * 1000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const stamp = new Date(NOW).toISOString();
const IP = "198.51.100.77";
const AGENT = "DistinctiveBrowser/9.9 (Quux)";

async function user(id: string, address = `${id}@example.com`) {
  await db
    .prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES (?1, 'Test Person', ?2, 1, ?3, ?3)`,
    )
    .bind(id, address, stamp)
    .run();
}
async function household(id: string, name = "Maple", createdAt = NOW) {
  await db
    .prepare('INSERT INTO "household" ("id","name","created_at") VALUES (?1,?2,?3)')
    .bind(id, name, createdAt)
    .run();
}
async function member(userId: string, householdId: string, role = "member", joinedAt = NOW) {
  await user(userId);
  await db
    .prepare(
      'INSERT INTO "member" ("user_id","household_id","role","joined_at") VALUES (?1,?2,?3,?4)',
    )
    .bind(userId, householdId, role, joinedAt)
    .run();
}
let sessionCounter = 0;
async function session(userId: string, updatedAt: string, expiresAt: string) {
  sessionCounter += 1;
  await db
    .prepare(
      `INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","ipAddress","userAgent","userId")
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
    )
    .bind(
      `s${sessionCounter}`,
      expiresAt,
      `t${sessionCounter}`,
      updatedAt,
      updatedAt,
      IP,
      AGENT,
      userId,
    )
    .run();
}
const future = new Date(NOW + 30 * DAY).toISOString();
const past = ago(DAY);
async function invite(
  id: string,
  householdId: string,
  o: {
    createdAt?: number;
    expiresAt?: number | null;
    usedAt?: number | null;
    cancelledAt?: number | null;
    void?: number;
    by?: string | null;
  } = {},
) {
  await db
    .prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at","used_at","cancelled_at","void")
       VALUES (?1,?2,?3,'member',?4,?5,?6,?7,?8,?9)`,
    )
    .bind(
      id,
      `${id}@example.com`,
      householdId,
      o.by ?? null,
      o.createdAt ?? NOW,
      o.expiresAt === undefined ? NOW + DAY : o.expiresAt,
      o.usedAt ?? null,
      o.cancelledAt ?? null,
      o.void ?? 0,
    )
    .run();
}

describe("last active day and devices", () => {
  test("two live sessions and one expired: devices 2; last active is the newest updatedAt's UTC day", async () => {
    await household("h1");
    await member("u1", "h1");
    await session("u1", "2026-12-20T23:59:59.999Z", future);
    await session("u1", "2026-12-22T00:00:00.000Z", future);
    await session("u1", "2026-12-25T10:00:00.000Z", past);
    const detail = await householdDetail(db, "h1", NOW);
    expect(detail?.members[0]).toMatchObject({ devices: 2, lastActiveDay: "2026-12-25" });
  });

  test("just before and just after UTC midnight land on different days", async () => {
    await household("h1");
    await member("a", "h1");
    await member("b", "h1");
    await session("a", "2026-12-20T23:59:59.999Z", future);
    await session("b", "2026-12-21T00:00:00.000Z", future);
    const detail = await householdDetail(db, "h1", NOW);
    const by = Object.fromEntries((detail?.members ?? []).map((m) => [m.userId, m.lastActiveDay]));
    expect(by).toEqual({ a: "2026-12-20", b: "2026-12-21" });
  });

  test("a member with no session rows: devices 0, lastActiveDay null", async () => {
    await household("h1");
    await member("u1", "h1");
    const detail = await householdDetail(db, "h1", NOW);
    expect(detail?.members[0]).toMatchObject({ devices: 0, lastActiveDay: null });
  });

  test("a session expiring exactly now is not live", async () => {
    await household("h1");
    await member("u1", "h1");
    await session("u1", stamp, stamp);
    expect((await householdDetail(db, "h1", NOW))?.members[0]?.devices).toBe(0);
  });
});

describe("a real sign-in", () => {
  test("a member signed in through Better Auth has 1 device and today as the last active day", async () => {
    const made = await createHousehold(db, "Real", ["real-person@example.com"], "");
    expect(made.outcome).toBe("created");
    // The day is read before and after the sign-in: either is right if the test crosses UTC midnight.
    const dayBefore = new Date().toISOString().slice(0, 10);
    await becomeMemberWith("real-person@example.com", { ALLOWED_EMAILS: "" });
    const row = await db
      .prepare(
        `SELECT m."household_id" AS h FROM "member" m JOIN "user" u ON u."id" = m."user_id" WHERE u."email" = ?1`,
      )
      .bind("real-person@example.com")
      .first<{ h: string }>();
    expect(row).not.toBeNull();
    const detail = await householdDetail(db, row?.h ?? "", Date.now());
    expect(detail?.members).toHaveLength(1);
    expect(detail?.members[0]).toMatchObject({ email: "real-person@example.com", devices: 1 });
    const dayAfter = new Date().toISOString().slice(0, 10);
    expect([dayBefore, dayAfter]).toContain(detail?.members[0]?.lastActiveDay);
  });
});

describe("deploymentTotals", () => {
  test("active7 and active30 boundaries", async () => {
    await household("h1");
    for (const [id, age] of [
      ["six", 6],
      ["eight", 8],
      ["thirtyone", 31],
    ] as const) {
      await member(id, "h1");
      await session(id, ago(age * DAY), future);
    }
    await member("never", "h1");
    const totals = await deploymentTotals(db, NOW);
    expect(totals).toMatchObject({ households: 1, people: 4, active7: 1, active30: 2 });
  });

  test("active7 and active30 include exactly 7 and 30 days and exclude 1 ms older", async () => {
    await household("h1");
    for (const [id, age] of [
      ["at7", 7 * DAY],
      ["over7", 7 * DAY + 1],
      ["at30", 30 * DAY],
      ["over30", 30 * DAY + 1],
    ] as const) {
      await member(id, "h1");
      await session(id, ago(age), future);
    }
    const totals = await deploymentTotals(db, NOW);
    expect(totals.active7).toBe(1);
    expect(totals.active30).toBe(3);
  });

  test("counts a person once however many sessions they have, and codes in the last 24 hours", async () => {
    await household("h1");
    await member("u1", "h1");
    await session("u1", ago(1000), future);
    await session("u1", ago(2000), future);
    await db.batch([
      db
        .prepare('INSERT INTO "code_request" ("email","requested_at") VALUES (?1,?2)')
        .bind("x@example.com", NOW - 1000),
      db
        .prepare('INSERT INTO "code_request" ("email","requested_at") VALUES (?1,?2)')
        .bind("y@example.com", NOW - DAY - 1000),
    ]);
    const totals = await deploymentTotals(db, NOW);
    expect(totals.active7).toBe(1);
    expect(totals.codesSent24h).toBe(1);
  });

  test("an empty deployment is all zeros", async () => {
    expect(await deploymentTotals(db, NOW)).toEqual({
      households: 0,
      people: 0,
      active7: 0,
      active30: 0,
      invitationsWaiting: 0,
      codesSent24h: 0,
    });
  });

  test("invitations waiting agree with listPendingInvites on a mixed set", async () => {
    await household("h1");
    await household("h2", "Oak", NOW + 1);
    await invite("waiting", "h1");
    await invite("first", "h1", { expiresAt: null });
    await invite("void", "h1", { void: 1 });
    await invite("used", "h1", { usedAt: NOW - 5 });
    await invite("cancelled", "h2", { cancelledAt: NOW - 5 });
    await invite("expired", "h2", { expiresAt: NOW - 1 });
    await invite("expires-now", "h2", { expiresAt: NOW });
    await invite("other", "h2");
    const listed = [
      ...(await listPendingInvites(db, "h1", NOW)),
      ...(await listPendingInvites(db, "h2", NOW)),
    ];
    expect(listed.map((i) => i.id).sort()).toEqual(["first", "other", "void", "waiting"]);
    expect((await deploymentTotals(db, NOW)).invitationsWaiting).toBe(listed.length);
    const page = await householdRows(db, { page: 1 }, NOW);
    expect(page?.rows.map((r) => r.invitationsWaiting)).toEqual([3, 1]);
  });
});

describe("householdRows", () => {
  async function thirty() {
    const inserts = Array.from({ length: 30 }, (_, n) =>
      db
        .prepare('INSERT INTO "household" ("id","name","created_at") VALUES (?1,?2,?3)')
        .bind(`h${String(n).padStart(2, "0")}`, `Family ${n}`, NOW + Math.floor(n / 2)),
    );
    await db.batch(inserts);
  }

  test("30 households: pages of 25 and 5 in a stable order, total 30", async () => {
    await thirty();
    const first = await householdRows(db, { page: 1 }, NOW);
    const second = await householdRows(db, { page: 2 }, NOW);
    expect(first).toMatchObject({ total: 30, page: 1, pages: 2 });
    expect(first?.rows).toHaveLength(25);
    expect(second?.rows).toHaveLength(5);
    const ids = [...(first?.rows ?? []), ...(second?.rows ?? [])].map((r) => r.id);
    expect(ids).toEqual(Array.from({ length: 30 }, (_, n) => `h${String(n).padStart(2, "0")}`));
  });

  test("page size is capped", async () => {
    expect(clampPageSize(undefined)).toBe(25);
    expect(clampPageSize(0)).toBe(25);
    expect(clampPageSize(1.5)).toBe(25);
    expect(clampPageSize(10)).toBe(10);
    expect(clampPageSize(MAX_PAGE_SIZE)).toBe(MAX_PAGE_SIZE);
    expect(clampPageSize(MAX_PAGE_SIZE + 1)).toBe(MAX_PAGE_SIZE);
    await db.batch(
      Array.from({ length: MAX_PAGE_SIZE + 5 }, (_, n) =>
        db
          .prepare('INSERT INTO "household" ("id","name","created_at") VALUES (?1,?2,?3)')
          .bind(`c${n}`, "Fam", NOW + n),
      ),
    );
    const page = await householdRows(db, { page: 1, pageSize: 100000 }, NOW);
    expect(page?.rows).toHaveLength(MAX_PAGE_SIZE);
    expect(page?.pages).toBe(2);
    expect(await householdRows(db, { page: 1, pageSize: 10 }, NOW)).toMatchObject({
      rows: expect.any(Array),
      pages: 11,
    });
  });

  test("out-of-range pages are null; an empty deployment is page 1 with no rows", async () => {
    expect(await householdRows(db, { page: 1 }, NOW)).toEqual({
      rows: [],
      total: 0,
      page: 1,
      pages: 0,
    });
    expect(await householdRows(db, { page: 2 }, NOW)).toBeNull();
    await thirty();
    for (const page of [0, -1, 1.5, Number.NaN, 3, Number.POSITIVE_INFINITY]) {
      expect(await householdRows(db, { page }, NOW), String(page)).toBeNull();
    }
  });

  test("rows carry members, invitations and the newest last active day among members", async () => {
    await household("h1");
    await member("a", "h1");
    await member("b", "h1");
    await session("a", "2026-12-10T05:00:00.000Z", future);
    await session("b", "2026-12-12T05:00:00.000Z", future);
    await household("h2", "Empty", NOW + 1);
    const page = await householdRows(db, { page: 1 }, NOW);
    expect(page?.rows).toEqual([
      {
        id: "h1",
        name: "Maple",
        createdAt: NOW,
        members: 2,
        invitationsWaiting: 0,
        lastActiveDay: "2026-12-12",
      },
      {
        id: "h2",
        name: "Empty",
        createdAt: NOW + 1,
        members: 0,
        invitationsWaiting: 0,
        lastActiveDay: null,
      },
    ]);
  });
});

describe("householdDetail", () => {
  test("an unknown id is null", async () => {
    expect(await householdDetail(db, "nope", NOW)).toBeNull();
  });

  test("members owner first then by join date; connector key with and without; invitations", async () => {
    await household("h1");
    await member("late", "h1", "member", NOW - 1000);
    await member("early", "h1", "member", NOW - 5000);
    await member("boss", "h1", "owner", NOW - 1);
    await db
      .prepare(
        `INSERT INTO "connector_user_key" ("user_id","key_hash","created_at","last_used_at") VALUES ('early','hash-1',?1,?2)`,
      )
      .bind(NOW - 3 * DAY, Date.parse("2026-12-27T23:30:00.000Z"))
      .run();
    await db
      .prepare(
        `INSERT INTO "connector_user_key" ("user_id","key_hash","created_at","last_used_at") VALUES ('late','hash-2',?1,NULL)`,
      )
      .bind(NOW - DAY)
      .run();
    await invite("by-operator", "h1");
    await invite("by-member", "h1", { by: "boss", createdAt: NOW + 1 });
    await invite("void-one", "h1", { void: 1, createdAt: NOW + 2, expiresAt: null });
    const detail = await householdDetail(db, "h1", NOW);
    expect(detail?.household).toEqual({ id: "h1", name: "Maple", createdAt: NOW });
    expect(detail?.members.map((m) => m.userId)).toEqual(["boss", "early", "late"]);
    expect(detail?.members.map((m) => m.connectorKey)).toEqual([
      null,
      { createdAt: NOW - 3 * DAY, lastUsedDay: "2026-12-27" },
      { createdAt: NOW - DAY, lastUsedDay: null },
    ]);
    expect(detail?.members[0]?.email).toBe("boss@example.com");
    expect(detail?.invitations).toEqual([
      {
        id: "by-operator",
        email: "by-operator@example.com",
        createdAt: NOW,
        expiresAt: NOW + DAY,
        usable: true,
        byMember: false,
      },
      {
        id: "by-member",
        email: "by-member@example.com",
        createdAt: NOW + 1,
        expiresAt: NOW + DAY,
        usable: true,
        byMember: true,
      },
      {
        id: "void-one",
        email: "void-one@example.com",
        createdAt: NOW + 2,
        expiresAt: null,
        usable: false,
        byMember: false,
      },
    ]);
  });
});

describe("countsFor", () => {
  const asked: string[] = [];
  const stubEnv = () => {
    const real = env.HOUSEHOLD;
    asked.length = 0;
    return {
      HOUSEHOLD: {
        getByName(name: string) {
          asked.push(name);
          if (name === "boom") return { adminCounts: () => Promise.reject(new Error("down")) };
          if (name === "bad") return { adminCounts: () => ({ error: "internal" }) };
          return real.getByName(name);
        },
      },
    } as unknown as Pick<typeof env, "HOUSEHOLD">;
  };

  test("one household's call throws or errs: that id is null and the others load", async () => {
    for (const id of ["boom", "count-a", "bad", "count-b"]) await household(id);
    await runInDurableObject(env.HOUSEHOLD.getByName("count-a"), (_i, state) => {
      state.storage.sql.exec("INSERT INTO items (id, data) VALUES ('i', '{}')");
    });
    const ids = ["boom", "count-a", "bad", "count-b"];
    const result = await countsFor(stubEnv(), db, ids);
    expect(result.get("boom")).toBeNull();
    expect(result.get("bad")).toBeNull();
    expect(result.get("count-a")).toMatchObject({ items: 1, adds: 0 });
    expect(result.get("count-b")).toMatchObject({ items: 0 });
    expect([...result.keys()]).toEqual(ids);
  });

  test("an id that is not in D1 (unknown or malformed) is null and no object is reached for it", async () => {
    await household("count-known");
    const result = await countsFor(stubEnv(), db, [
      "count-known",
      "count-unknown",
      "not a valid id!",
      "",
    ]);
    expect(result.get("count-known")).not.toBeNull();
    for (const id of ["count-unknown", "not a valid id!", ""]) expect(result.get(id)).toBeNull();
    expect(asked).toEqual(["count-known"]);
  });

  test("only the first MAX_PAGE_SIZE ids are looked at", async () => {
    await household("count-late");
    const ids = [...Array.from({ length: MAX_PAGE_SIZE }, (_, n) => `nope-${n}`), "count-late"];
    const result = await countsFor(stubEnv(), db, ids);
    expect(result.get("count-late")).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe("privacy", () => {
  test("no distinctive address, browser, item, note or store name appears in any figure", async () => {
    await household("hp", "Plain Name");
    await member("u1", "hp", "owner");
    await session("u1", stamp, future);
    await invite("inv", "hp", { by: "u1" });
    await db
      .prepare(
        `INSERT INTO "connector_user_key" ("user_id","key_hash","created_at","last_used_at") VALUES ('u1','HASHSECRET',?1,?1)`,
      )
      .bind(NOW)
      .run();
    await db
      .prepare('INSERT INTO "code_request" ("email","requested_at") VALUES (?1,?2)')
      .bind("codeaddr-xyzzy@example.com", NOW - 5)
      .run();
    const stub = env.HOUSEHOLD.getByName("hp");
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO items (id, data) VALUES ('i1', ?)",
        JSON.stringify({ name: "ITEMNAME-plugh" }),
      );
      sql.exec(
        "INSERT INTO adds (id, data) VALUES ('a1', ?)",
        JSON.stringify({ note: "NOTETEXT-plugh" }),
      );
      sql.exec(
        "INSERT INTO stores (id, data) VALUES ('s1', ?)",
        JSON.stringify({ name: "STORENAME-plugh" }),
      );
    });
    const everything = {
      totals: await deploymentTotals(db, NOW),
      rows: await householdRows(db, { page: 1 }, NOW),
      missing: await householdRows(db, { page: 9 }, NOW),
      detail: await householdDetail(db, "hp", NOW),
      counts: [...(await countsFor(env, db, ["hp"])).entries()],
      direct: await stub.adminCounts(),
    };
    const text = JSON.stringify(everything);
    for (const secret of [IP, AGENT, "Quux", "plugh", "HASHSECRET", "codeaddr-xyzzy"]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).toContain("Plain Name");
    const counts: HouseholdCounts | undefined = everything.counts[0]?.[1] ?? undefined;
    expect(counts).toMatchObject({ items: 1, adds: 1, stores: 1 });
  });
});
