import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import {
  FIRST_HOUSEHOLD_ID,
  INVITE_TTL_MS,
  MAX_INVITES_PER_DEPLOYMENT_PER_DAY,
  MAX_INVITES_PER_HOUSEHOLD_PER_DAY,
  MAX_MEMBERS_PER_HOUSEHOLD,
  MAX_PENDING_INVITES_PER_HOUSEHOLD,
} from "../../shared/household-rules.ts";
import { isValidId } from "../../shared/value-rules.ts";
import {
  cancelInvite,
  countHouseholds,
  createHousehold,
  deleteHouseholdRows,
  deleteOrphanAccount,
  ensureFirstHousehold,
  getHousehold,
  getMembership,
  hasUsableInvite,
  invite,
  isMemberAddress,
  joinWithInvite,
  listHouseholds,
  listMembers,
  listPendingInvites,
  removeMember,
  renameHousehold,
} from "../../worker/households.ts";
import { resetDatabase } from "./helpers.ts";

resetDatabase();

const db = env.DB;
const NOW = 1_700_000_000_000;
const DAY = 24 * 3600 * 1000;
const email = (n: number | string) => `person${n}@example.com`;

// ---- Seeding helpers: direct SQL, so each test controls exactly what exists ---------------------

async function addUser(id: string, address: string) {
  const stamp = new Date(NOW).toISOString();
  await db
    .prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES (?1, 'Test Person', ?2, 1, ?3, ?3)`,
    )
    .bind(id, address, stamp)
    .run();
}

/** A user with everything sign-in leaves behind. */
async function addFullUser(id: string, address: string) {
  const stamp = new Date(NOW).toISOString();
  await addUser(id, address);
  await db.batch([
    db
      .prepare(
        `INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","userId")
         VALUES (?1, ?3, ?4, ?3, ?3, ?2)`,
      )
      .bind(`s-${id}`, id, stamp, `token-${id}`),
    db
      .prepare(
        `INSERT INTO "account" ("id","accountId","providerId","userId","createdAt","updatedAt")
         VALUES (?1, ?2, 'email-otp', ?2, ?3, ?3)`,
      )
      .bind(`a-${id}`, id, stamp),
    db
      .prepare(`INSERT INTO "connector_key" ("email","key_hash","created_at") VALUES (?1, ?2, ?3)`)
      .bind(address, `hash-${id}`, NOW),
    db
      .prepare(
        `INSERT INTO "verification" ("id","identifier","value","expiresAt","createdAt","updatedAt")
         VALUES (?1, ?2, 'v', ?3, ?3, ?3)`,
      )
      .bind(`v-${id}`, `sign-in-otp-${address}`, stamp),
    db
      .prepare(`INSERT INTO "code_request" ("email","requested_at") VALUES (?1, ?2), (?1, ?3)`)
      .bind(address, NOW, NOW - 1000),
  ]);
}

async function addHousehold(id: string, name = "Home", createdAt = NOW) {
  await db
    .prepare('INSERT INTO "household" ("id","name","created_at") VALUES (?1,?2,?3)')
    .bind(id, name, createdAt)
    .run();
}

async function addMember(
  userId: string,
  householdId: string,
  role: "owner" | "member" = "member",
  joinedAt = NOW,
) {
  await db
    .prepare(
      'INSERT INTO "member" ("user_id","household_id","role","joined_at") VALUES (?1,?2,?3,?4)',
    )
    .bind(userId, householdId, role, joinedAt)
    .run();
}

/** A household with a user who belongs to it. */
async function addMemberUser(
  userId: string,
  address: string,
  householdId: string,
  role: "owner" | "member" = "member",
  joinedAt = NOW,
) {
  await addFullUser(userId, address);
  await addMember(userId, householdId, role, joinedAt);
}

type InviteSeed = {
  id?: string;
  email: string;
  household?: string;
  role?: "owner" | "member";
  invitedBy?: string | null;
  createdAt?: number;
  expiresAt?: number | null;
  usedAt?: number | null;
  cancelledAt?: number | null;
  void?: boolean;
};

let inviteCounter = 0;
async function addInvite(seed: InviteSeed): Promise<string> {
  const id = seed.id ?? `inv-${++inviteCounter}`;
  await db
    .prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at",
                             "used_at","cancelled_at","void") VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`,
    )
    .bind(
      id,
      seed.email,
      seed.household ?? "h1",
      seed.role ?? "member",
      seed.invitedBy === undefined ? null : seed.invitedBy,
      seed.createdAt ?? NOW,
      seed.expiresAt === undefined ? NOW + INVITE_TTL_MS : seed.expiresAt,
      seed.usedAt ?? null,
      seed.cancelledAt ?? null,
      seed.void ? 1 : 0,
    )
    .run();
  return id;
}

const TABLES = [
  "user",
  "session",
  "account",
  "verification",
  "code_request",
  "connector_key",
  "household",
  "member",
  "invite",
  "deployment_state",
];

async function all<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  const { results } = await db
    .prepare(sql)
    .bind(...binds)
    .all<T>();
  return results;
}

const count = async (table: string, where = "1 = 1", ...binds: unknown[]) =>
  (await all<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`, ...binds))[0]?.n;

/** Every row of every table, as text, for "nothing else changed" comparisons. */
async function snapshot(): Promise<string> {
  const out: Record<string, unknown[]> = {};
  for (const table of TABLES) {
    out[table] = await all(`SELECT * FROM "${table}" ORDER BY rowid`);
  }
  return JSON.stringify(out);
}

/** True when no row anywhere mentions the user id or the address. */
async function traceOf(userId: string, address: string): Promise<string[]> {
  const left: string[] = [];
  const mentions = async (table: string) => {
    const rows = await all(`SELECT * FROM "${table}"`);
    return rows.filter((row) => {
      const text = JSON.stringify(row);
      return text.includes(userId) || text.includes(address);
    });
  };
  for (const table of TABLES) {
    if ((await mentions(table)).length > 0) left.push(table);
  }
  return left;
}

// ---- The migration ------------------------------------------------------------------------------

describe("migration 0003", () => {
  test("it adds the household tables and indexes and changes no existing table", async () => {
    // The Workers runtime has no filesystem: the migrations arrive as a binding.
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }
    ).TEST_MIGRATIONS;
    expect(migrations.map((m) => m.name)).toEqual([
      "0001_auth.sql",
      "0002_connector_keys.sql",
      "0003_households.sql",
    ]);
    const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

    // Every table and index the first two migrations made is in the database exactly as they wrote it.
    const olderSql = squash(
      migrations
        .slice(0, 2)
        .flatMap((m) => m.queries)
        .join("\n"),
    );
    const existing = await all<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master
        WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'
          AND name NOT IN ('household','member','invite','deployment_state','member_household_idx',
                           'invite_pending_email','invite_household_idx','invite_created_idx')`,
    );
    expect(existing.map((r) => r.name).sort()).toEqual(
      [
        "account",
        "account_userId_idx",
        "code_request",
        "code_request_email_idx",
        "connector_key",
        "rateLimit",
        "session",
        "session_userId_idx",
        "user",
        "verification",
        "verification_identifier_idx",
      ].sort(),
    );
    for (const row of existing) expect(olderSql).toContain(squash(row.sql));

    const added = await all<{ name: string }>(
      `SELECT name FROM sqlite_master
        WHERE name IN ('household','member','invite','deployment_state','member_household_idx',
                       'invite_pending_email','invite_household_idx','invite_created_idx')`,
    );
    expect(added.map((r) => r.name).sort()).toEqual([
      "deployment_state",
      "household",
      "invite",
      "invite_created_idx",
      "invite_household_idx",
      "invite_pending_email",
      "member",
      "member_household_idx",
    ]);
    // 0003 only creates: no alter, drop, insert, update or delete, and no mention of an old table.
    const newSql = squash(
      (migrations[2]?.queries ?? []).map((q) => q.replace(/--.*$/gm, "")).join("\n"),
    );
    expect(newSql).not.toMatch(/\b(alter|drop|insert|update|delete)\b/);
    expect(newSql).not.toMatch(
      /"(user|session|account|verification|ratelimit|code_request|connector_key)"/,
    );
  });

  test("the pending-address index allows one usable invitation per address and no more", async () => {
    await addHousehold("h1");
    await addInvite({ email: email(1) });
    await expect(addInvite({ email: email(1), household: "h2" })).rejects.toThrow(/constraint/i);
    await addInvite({ email: email(1), void: true });
    await addInvite({ email: email(1), cancelledAt: NOW });
    await addInvite({ email: email(1), usedAt: NOW });
  });
});

// ---- Join ---------------------------------------------------------------------------------------

describe("joinWithInvite", () => {
  test("a usable invitation makes exactly one member row and marks the invitation used", async () => {
    await addHousehold("h1");
    await addUser("u1", email(1));
    const inviteId = await addInvite({ email: email(1), role: "owner" });
    expect(await joinWithInvite(db, "u1", email(1), NOW + 1000)).toEqual({
      householdId: "h1",
      role: "owner",
    });
    expect(await all("SELECT * FROM member")).toEqual([
      { user_id: "u1", household_id: "h1", role: "owner", joined_at: NOW + 1000 },
    ]);
    expect(
      (await all<{ used_at: number }>("SELECT used_at FROM invite WHERE id = ?1", inviteId))[0]
        ?.used_at,
    ).toBe(NOW + 1000);
    // Used up: a second call just reports the membership.
    expect(await joinWithInvite(db, "u1", email(1), NOW + 5000)).toEqual({
      householdId: "h1",
      role: "owner",
    });
    expect(await count("member")).toBe(1);
  });

  test("the address is matched after normalising", async () => {
    await addHousehold("h1");
    await addUser("u1", "Mixed.Case@Example.com");
    await addInvite({ email: "mixed.case@example.com" });
    expect(await joinWithInvite(db, "u1", "  MIXED.case@example.com ", NOW)).toEqual({
      householdId: "h1",
      role: "member",
    });
  });

  test("two simultaneous joins of the same user make one row and both report it", async () => {
    await addHousehold("h1");
    await addUser("u1", email(1));
    await addInvite({ email: email(1) });
    const [a, b] = await Promise.all([
      joinWithInvite(db, "u1", email(1), NOW),
      joinWithInvite(db, "u1", email(1), NOW),
    ]);
    expect(a).toEqual({ householdId: "h1", role: "member" });
    expect(b).toEqual(a);
    expect(await count("member")).toBe(1);
    expect(await count("invite", "used_at IS NOT NULL")).toBe(1);
  });

  test("two different users cannot both use the one invitation of an address", async () => {
    await addHousehold("h1");
    await addUser("u1", email(1));
    await addUser("u2", email(2));
    await addInvite({ email: email(1) });
    // u2 does not own the address, so nothing joins for u2; u1 does join.
    expect(await joinWithInvite(db, "u2", email(1), NOW)).toBeNull();
    expect(await joinWithInvite(db, "u1", email(1), NOW)).not.toBeNull();
    expect(await count("member")).toBe(1);
  });

  test("a user whose own address differs from the one given cannot join", async () => {
    await addHousehold("h1");
    await addUser("u1", email(1));
    await addInvite({ email: email(2) });
    expect(await joinWithInvite(db, "u1", email(2), NOW)).toBeNull();
    expect(await count("member")).toBe(0);
  });

  test.each([
    ["expired", { expiresAt: NOW - 1 }],
    ["expiring exactly now", { expiresAt: NOW }],
    ["cancelled", { cancelledAt: NOW - 5 }],
    ["used", { usedAt: NOW - 5 }],
    ["void", { void: true }],
  ] as const)("an invitation that is %s cannot be used", async (_label, seed) => {
    await addHousehold("h1");
    await addUser("u1", email(1));
    await addInvite({ email: email(1), ...seed });
    expect(await joinWithInvite(db, "u1", email(1), NOW)).toBeNull();
    expect(await count("member")).toBe(0);
  });

  test("an invitation whose household row is gone cannot be used", async () => {
    await addUser("u1", email(1));
    await addInvite({ email: email(1), household: "gone" });
    expect(await joinWithInvite(db, "u1", email(1), NOW)).toBeNull();
    expect(await count("member")).toBe(0);
    expect(await count("invite", "used_at IS NOT NULL")).toBe(0);
  });

  test("an invitation with no expiry never expires", async () => {
    await addHousehold("h1");
    await addUser("u1", email(1));
    await addInvite({ email: email(1), expiresAt: null });
    expect(await joinWithInvite(db, "u1", email(1), NOW + 1000 * DAY)).not.toBeNull();
  });

  test("the member cap stops a member-made invitation at the cap and not an operator-made one", async () => {
    await addHousehold("h1");
    for (let i = 0; i < MAX_MEMBERS_PER_HOUSEHOLD; i++) {
      await addMemberUser(`m${i}`, email(`m${i}`), "h1", i === 0 ? "owner" : "member");
    }
    await addUser("late", email("late"));
    await addUser("op", email("op"));
    await addInvite({ email: email("late"), invitedBy: "m0" });
    await addInvite({ email: email("op"), invitedBy: null });
    expect(await joinWithInvite(db, "late", email("late"), NOW)).toBeNull();
    expect(await count("invite", "used_at IS NOT NULL")).toBe(0);
    expect(await joinWithInvite(db, "op", email("op"), NOW)).toEqual({
      householdId: "h1",
      role: "member",
    });
    expect(await count("member")).toBe(MAX_MEMBERS_PER_HOUSEHOLD + 1);
  });

  test("a member-made invitation joins when the household has room for one more", async () => {
    await addHousehold("h1");
    for (let i = 0; i < MAX_MEMBERS_PER_HOUSEHOLD - 1; i++) {
      await addMemberUser(`m${i}`, email(`m${i}`), "h1");
    }
    await addUser("late", email("late"));
    await addInvite({ email: email("late"), invitedBy: "m0" });
    expect(await joinWithInvite(db, "late", email("late"), NOW)).not.toBeNull();
  });

  test("a user who is already a member cannot be given a second membership", async () => {
    await addHousehold("h1");
    await addHousehold("h2");
    await addMemberUser("u1", email(1), "h1");
    await addInvite({ email: email(1), household: "h2" });
    expect(await joinWithInvite(db, "u1", email(1), NOW)).toEqual({
      householdId: "h1",
      role: "member",
    });
    expect(await all("SELECT household_id FROM member")).toEqual([{ household_id: "h1" }]);
    expect(await count("invite", "used_at IS NOT NULL")).toBe(0);
  });
});

describe("two households inviting the same address", () => {
  test("the first is usable, the second void and still listed; cancelling the first leaves the second void", async () => {
    await addHousehold("h1");
    await addHousehold("h2");
    await addMemberUser("o1", email("o1"), "h1", "owner");
    await addMemberUser("o2", email("o2"), "h2", "owner");
    await addUser("guest", email("guest"));
    const first = await invite(db, "h1", email("guest"), "o1", NOW);
    const second = await invite(db, "h2", email("guest"), "o2", NOW + 1);
    expect(first).toMatchObject({ outcome: "invited" });
    expect(first.outcome === "invited" && first.serverOnlyEmailToSend).not.toBeNull();
    expect(second.outcome === "invited" && second.serverOnlyEmailToSend).toBeNull();
    expect(await listPendingInvites(db, "h2", NOW + 2)).toHaveLength(1);

    expect(await joinWithInvite(db, "guest", email("guest"), NOW + 3)).toEqual({
      householdId: "h1",
      role: "member",
    });
    expect(await listPendingInvites(db, "h2", NOW + 4)).toHaveLength(1);
  });

  test("when the first is cancelled the second stays void, and a new one from the second household is usable", async () => {
    await addHousehold("h1");
    await addHousehold("h2");
    await addMemberUser("o1", email("o1"), "h1", "owner");
    await addMemberUser("o2", email("o2"), "h2", "owner");
    const first = await invite(db, "h1", email("guest"), "o1", NOW);
    const second = await invite(db, "h2", email("guest"), "o2", NOW + 1);
    if (first.outcome !== "invited" || second.outcome !== "invited") throw new Error("setup");
    expect(await cancelInvite(db, "h1", first.id, NOW + 2)).toBe(true);
    // The void row cannot be used even now.
    await addUser("guest", email("guest"));
    expect(await joinWithInvite(db, "guest", email("guest"), NOW + 3)).toBeNull();
    expect(await hasUsableInvite(db, email("guest"), NOW + 3)).toBe(false);
    const third = await invite(db, "h2", email("guest"), "o2", NOW + 4);
    expect(third.outcome === "invited" && third.serverOnlyEmailToSend).not.toBeNull();
    expect(await joinWithInvite(db, "guest", email("guest"), NOW + 5)).toEqual({
      householdId: "h2",
      role: "member",
    });
  });
});

// ---- Invite -------------------------------------------------------------------------------------

describe("invite", () => {
  async function household(members = 1) {
    await addHousehold("h1");
    await addMemberUser("m0", email("m0"), "h1", "owner");
    for (let i = 1; i < members; i++) await addMemberUser(`m${i}`, email(`m${i}`), "h1");
  }

  test("a member invites: a pending member-role row with a seven-day expiry and an email to send", async () => {
    await household();
    const result = await invite(db, "h1", " New.Person@Example.com ", "m0", NOW);
    expect(result).toEqual({
      outcome: "invited",
      id: expect.any(String),
      serverOnlyEmailToSend: {
        address: "new.person@example.com",
        householdName: "Home",
        inviterAddress: email("m0"),
      },
    });
    expect(isValidId((result as { id: string }).id)).toBe(true);
    expect(
      await all("SELECT email, role, invited_by, created_at, expires_at, void FROM invite"),
    ).toEqual([
      {
        email: "new.person@example.com",
        role: "member",
        invited_by: "m0",
        created_at: NOW,
        expires_at: NOW + INVITE_TTL_MS,
        void: 0,
      },
    ]);
  });

  test("the operator's invitation has no inviter and an email with no inviter address", async () => {
    await household();
    const result = await invite(db, "h1", email(9), null, NOW);
    expect(result.outcome === "invited" && result.serverOnlyEmailToSend?.inviterAddress).toBeNull();
    expect(await count("invite", "invited_by IS NULL AND role = 'member'")).toBe(1);
  });

  test.each([
    ["spaces", "a b@example.com"],
    ["a slash", "a/b@example.com"],
    ["a second @", "a@b@example.com"],
    ["non-ASCII", "é@example.com"],
    ["a 65-character local part", `${"a".repeat(65)}@example.com`],
    ["a one-label host", "a@localhost"],
    ["a URL-looking local part", "http://evil.example/x@example.com"],
    ["a colon", "a:b@example.com"],
    ["nothing", ""],
  ])("an address with %s is refused and nothing is written", async (_label, address) => {
    await household();
    expect(await invite(db, "h1", address, "m0", NOW)).toEqual({ outcome: "invalid-address" });
    expect(await count("invite")).toBe(0);
  });

  test("an address with capitals is normalised and accepted", async () => {
    await household();
    const result = await invite(db, "h1", "LOUD@EXAMPLE.COM", "m0", NOW);
    expect(result.outcome).toBe("invited");
    expect(await all("SELECT email FROM invite")).toEqual([{ email: "loud@example.com" }]);
  });

  test("the role is always member, even for an operator's invitation", async () => {
    await household();
    await invite(db, "h1", email(1), "m0", NOW);
    await invite(db, "h1", email(2), null, NOW);
    expect(await count("invite", "role = 'member'")).toBe(2);
  });

  test("an inviter who is not a member of that household writes nothing", async () => {
    await household();
    await addHousehold("h2");
    await addMemberUser("x", email("x"), "h2");
    const before = await snapshot();
    expect(await invite(db, "h1", email(1), "x", NOW)).toEqual({ outcome: "not-a-member" });
    expect(await invite(db, "h1", email(1), "nobody", NOW)).toEqual({ outcome: "not-a-member" });
    expect(await snapshot()).toBe(before);
  });

  test("an invitation to a household that does not exist writes nothing", async () => {
    expect(await invite(db, "missing", email(1), null, NOW)).toEqual({ outcome: "no-household" });
    expect(await count("invite")).toBe(0);
  });

  test("an address that is already a member gets a void row and no email, and the row counts and is listed", async () => {
    await household();
    await addHousehold("h2");
    await addMemberUser("other", email("other"), "h2");
    const result = await invite(db, "h1", email("other"), "m0", NOW);
    expect(result).toMatchObject({ outcome: "invited", serverOnlyEmailToSend: null });
    expect(await count("invite", "void = 1")).toBe(1);
    expect(await listPendingInvites(db, "h1", NOW)).toHaveLength(1);
  });

  test("an address with a usable invitation in this household or another gets a void row", async () => {
    await household();
    await invite(db, "h1", email(1), "m0", NOW);
    const again = await invite(db, "h1", email(1), "m0", NOW + 1);
    expect(again).toMatchObject({ outcome: "invited", serverOnlyEmailToSend: null });
    expect(await count("invite", "void = 0")).toBe(1);
    expect(await count("invite", "void = 1")).toBe(1);
  });

  test("an expired invitation for the address is cancelled and replaced by a usable one", async () => {
    await household();
    const old = await addInvite({ email: email(1), invitedBy: "m0", expiresAt: NOW - 1 });
    const result = await invite(db, "h1", email(1), "m0", NOW);
    expect(result).toMatchObject({ outcome: "invited" });
    expect(result.outcome === "invited" && result.serverOnlyEmailToSend).not.toBeNull();
    expect(
      (
        await all<{ cancelled_at: number | null }>(
          "SELECT cancelled_at FROM invite WHERE id = ?1",
          old,
        )
      )[0]?.cancelled_at,
    ).toBe(NOW);
    expect(await hasUsableInvite(db, email(1), NOW)).toBe(true);
  });

  test("a refused invitation does not cancel the expired one either", async () => {
    await household();
    const old = await addInvite({ email: email(1), invitedBy: "m0", expiresAt: NOW - 1 });
    expect(await invite(db, "h1", email(1), "nobody", NOW)).toEqual({ outcome: "not-a-member" });
    expect(
      (
        await all<{ cancelled_at: number | null }>(
          "SELECT cancelled_at FROM invite WHERE id = ?1",
          old,
        )
      )[0]?.cancelled_at,
    ).toBeNull();
  });

  test("pending limit: the 10th is accepted and the 11th refused; void rows count; expired, used and cancelled do not", async () => {
    await household();
    // Dead rows (old enough not to count toward the day) never count as pending.
    await addInvite({
      email: email("d1"),
      invitedBy: "m0",
      createdAt: NOW - 3 * DAY,
      expiresAt: NOW - 1,
    });
    await addInvite({
      email: email("d2"),
      invitedBy: "m0",
      createdAt: NOW - 3 * DAY,
      usedAt: NOW - 2 * DAY,
    });
    await addInvite({
      email: email("d3"),
      invitedBy: "m0",
      createdAt: NOW - 3 * DAY,
      cancelledAt: NOW - 2 * DAY,
    });
    // Eight usable from yesterday, so the daily count (24h) stays low. Use a second household member
    // to keep the members-plus-pending cap out of the way: pending is what is tested here.
    for (let i = 0; i < MAX_PENDING_INVITES_PER_HOUSEHOLD - 2; i++) {
      await addInvite({
        email: email(`p${i}`),
        invitedBy: "m0",
        createdAt: NOW - 2 * DAY,
        expiresAt: NOW + DAY,
      });
    }
    await addInvite({
      email: email("v"),
      invitedBy: "m0",
      createdAt: NOW - 2 * DAY,
      expiresAt: NOW + DAY,
      void: true,
    });
    // 9 pending (8 usable + 1 void) plus 1 member = 10: the members-plus-pending cap would refuse
    // first, so remove the member cap's effect by testing it separately below. Here make the member
    // count small by checking the pending boundary with the member cap already satisfied.
    expect((await listPendingInvites(db, "h1", NOW)).length).toBe(9);
    const tenth = await invite(db, "h1", email("tenth"), "m0", NOW);
    // 1 member + 9 usable pending... void is not usable, so 1 + 8 = 9 < 10: accepted.
    expect(tenth.outcome).toBe("invited");
    expect((await listPendingInvites(db, "h1", NOW)).length).toBe(10);
    expect(await invite(db, "h1", email("eleventh"), "m0", NOW)).toEqual({ outcome: "limit" });
    expect(await count("invite", "email = ?1", email("eleventh"))).toBe(0);
  });

  test("pending limit on its own: void rows hold no seat and still count, so ten of them refuse an eleventh", async () => {
    await household();
    for (let i = 0; i < MAX_PENDING_INVITES_PER_HOUSEHOLD - 1; i++) {
      await addInvite({
        email: email(`v${i}`),
        invitedBy: "m0",
        createdAt: NOW - 2 * DAY,
        expiresAt: NOW + DAY,
        void: true,
      });
    }
    expect((await invite(db, "h1", email("tenth"), "m0", NOW)).outcome).toBe("invited");
    expect(await invite(db, "h1", email("eleventh"), "m0", NOW)).toEqual({ outcome: "limit" });
  });

  test("household daily limit: the 10th in 24 hours is accepted, the 11th refused, and cancelled rows still count", async () => {
    await household();
    for (let i = 0; i < MAX_INVITES_PER_HOUSEHOLD_PER_DAY - 1; i++) {
      // Cancelled rows do not count as pending, but they count toward the day.
      await addInvite({
        email: email(`c${i}`),
        invitedBy: "m0",
        createdAt: NOW - 1000,
        cancelledAt: NOW - 500,
      });
    }
    expect((await invite(db, "h1", email("tenth"), "m0", NOW)).outcome).toBe("invited");
    expect(await invite(db, "h1", email("eleventh"), "m0", NOW)).toEqual({ outcome: "limit" });
    // Once the oldest has aged past 24 hours there is room again.
    expect((await invite(db, "h1", email("later"), "m0", NOW + DAY - 999)).outcome).toBe("invited");
  });

  test("invite then cancel eleven times in a day is refused the eleventh time", async () => {
    await household();
    for (let i = 0; i < MAX_INVITES_PER_HOUSEHOLD_PER_DAY; i++) {
      const result = await invite(db, "h1", email(`x${i}`), "m0", NOW + i);
      if (result.outcome !== "invited") throw new Error(`invitation ${i} refused`);
      expect(await cancelInvite(db, "h1", result.id, NOW + i)).toBe(true);
    }
    expect(await invite(db, "h1", email("x-last"), "m0", NOW + 20)).toEqual({ outcome: "limit" });
  });

  test("deployment daily limit: the 100th is accepted, the 101st refused, for members and the operator alike", async () => {
    await household();
    await addHousehold("h2");
    for (let i = 0; i < MAX_INVITES_PER_DEPLOYMENT_PER_DAY - 1; i++) {
      await addInvite({
        email: email(`z${i}`),
        household: "h2",
        invitedBy: null,
        createdAt: NOW - 1000,
        cancelledAt: NOW - 500,
      });
    }
    expect((await invite(db, "h1", email("hundredth"), "m0", NOW)).outcome).toBe("invited");
    expect(await invite(db, "h1", email("over"), "m0", NOW)).toEqual({ outcome: "limit" });
    expect(await invite(db, "h1", email("over"), null, NOW)).toEqual({ outcome: "limit" });
    expect(await count("invite", "email = ?1", email("over"))).toBe(0);
  });

  test("an operator invitation ignores the household's limits and respects the deployment's", async () => {
    await household();
    for (let i = 0; i < MAX_PENDING_INVITES_PER_HOUSEHOLD + 3; i++) {
      await addInvite({ email: email(`q${i}`), invitedBy: "m0", createdAt: NOW - 100 });
    }
    expect(await invite(db, "h1", email("member-try"), "m0", NOW)).toEqual({ outcome: "limit" });
    expect((await invite(db, "h1", email("operator-try"), null, NOW)).outcome).toBe("invited");
  });

  test("members plus usable pending invitations stop at the member cap", async () => {
    await household(MAX_MEMBERS_PER_HOUSEHOLD - 1);
    expect((await invite(db, "h1", email("last-seat"), "m0", NOW)).outcome).toBe("invited");
    expect(await invite(db, "h1", email("no-seat"), "m0", NOW)).toEqual({ outcome: "limit" });
    // A void row does not hold a seat.
    await db.prepare('UPDATE "invite" SET "void" = 1').run();
    expect((await invite(db, "h1", email("seat-again"), "m0", NOW)).outcome).toBe("invited");
  });

  test("the limits decide before the address is looked at: a refusal looks the same for a known and an unknown address", async () => {
    await household();
    await addHousehold("h2");
    await addMemberUser("known", email("known"), "h2");
    for (let i = 0; i < MAX_PENDING_INVITES_PER_HOUSEHOLD; i++) {
      await addInvite({
        email: email(`p${i}`),
        invitedBy: "m0",
        createdAt: NOW - 2 * DAY,
        expiresAt: NOW + DAY,
      });
    }
    const known = await invite(db, "h1", email("known"), "m0", NOW);
    const unknown = await invite(db, "h1", email("unknown"), "m0", NOW);
    expect(known).toEqual({ outcome: "limit" });
    expect(unknown).toEqual(known);
  });

  test("concurrent invitations by one household cannot overrun the limits", async () => {
    await household(1);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => invite(db, "h1", email(`c${i}`), "m0", NOW)),
    );
    // One member plus nine usable invitations fills the ten seats; the rest are refused.
    expect(results.filter((r) => r.outcome === "invited")).toHaveLength(
      MAX_MEMBERS_PER_HOUSEHOLD - 1,
    );
    expect(results.filter((r) => r.outcome === "limit")).toHaveLength(11);
    expect(await count("invite")).toBe(MAX_MEMBERS_PER_HOUSEHOLD - 1);
  });

  test("twenty concurrent invitations of addresses that are already members leave exactly ten rows", async () => {
    // Void rows hold no seat, so here the pending and daily limits are what stop the twentieth.
    await household(1);
    await addHousehold("h2");
    for (let i = 0; i < 20; i++) await addMemberUser(`k${i}`, email(`k${i}`), "h2");
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => invite(db, "h1", email(`k${i}`), "m0", NOW)),
    );
    expect(results.filter((r) => r.outcome === "invited")).toHaveLength(
      MAX_INVITES_PER_HOUSEHOLD_PER_DAY,
    );
    expect(await count("invite", "household_id = 'h1'")).toBe(10);
    expect(await count("invite", "household_id = 'h1' AND void = 1")).toBe(10);
  });

  test("concurrent invitations of one address by two households leave one usable and one void row", async () => {
    await household();
    await addHousehold("h2");
    await addMemberUser("o2", email("o2"), "h2", "owner");
    const [a, b] = await Promise.all([
      invite(db, "h1", email("shared"), "m0", NOW),
      invite(db, "h2", email("shared"), "o2", NOW),
    ]);
    expect([a.outcome, b.outcome]).toEqual(["invited", "invited"]);
    expect(await count("invite", "void = 0 AND email = ?1", email("shared"))).toBe(1);
    expect(await count("invite", "void = 1 AND email = ?1", email("shared"))).toBe(1);
  });
});

// ---- Cancel -------------------------------------------------------------------------------------

describe("cancelInvite", () => {
  test("cancels its own pending invitation, void ones too; twice is harmless", async () => {
    await addHousehold("h1");
    const usable = await addInvite({ email: email(1) });
    const voided = await addInvite({ email: email(2), void: true });
    expect(await cancelInvite(db, "h1", usable, NOW + 5)).toBe(true);
    expect(await cancelInvite(db, "h1", voided, NOW + 5)).toBe(true);
    expect(await cancelInvite(db, "h1", usable, NOW + 9)).toBe(false);
    expect(await all("SELECT id, cancelled_at FROM invite ORDER BY id")).toEqual([
      { id: usable, cancelled_at: NOW + 5 },
      { id: voided, cancelled_at: NOW + 5 },
    ]);
    expect(await listPendingInvites(db, "h1", NOW)).toEqual([]);
  });

  test("another household's id and a nonexistent id give the same answer and change nothing", async () => {
    await addHousehold("h1");
    await addHousehold("h2");
    const theirs = await addInvite({ email: email(1), household: "h2" });
    const before = await snapshot();
    const other = await cancelInvite(db, "h1", theirs, NOW);
    const missing = await cancelInvite(db, "h1", "no-such-id", NOW);
    expect(other).toBe(false);
    expect(missing).toBe(other);
    expect(await snapshot()).toBe(before);
  });

  test("a used invitation is not cancelled", async () => {
    await addHousehold("h1");
    const used = await addInvite({ email: email(1), usedAt: NOW - 1 });
    expect(await cancelInvite(db, "h1", used, NOW)).toBe(false);
  });
});

// ---- Account delete and member removal ----------------------------------------------------------

describe("deleteOrphanAccount", () => {
  test("deletes an orphan's user, session and account rows", async () => {
    await addFullUser("orphan", email("orphan"));
    await addFullUser("bystander", email("bystander"));
    expect(await deleteOrphanAccount(db, "orphan")).toBe(true);
    expect(await count("user", "id = 'orphan'")).toBe(0);
    expect(await count("session", "\"userId\" = 'orphan'")).toBe(0);
    expect(await count("account", "\"userId\" = 'orphan'")).toBe(0);
    expect(await count("user", "id = 'bystander'")).toBe(1);
    expect(await count("session", "\"userId\" = 'bystander'")).toBe(1);
  });

  test("given a member's user id it deletes nothing", async () => {
    await addHousehold("h1");
    await addMemberUser("m", email("m"), "h1");
    const before = await snapshot();
    expect(await deleteOrphanAccount(db, "m")).toBe(false);
    expect(await snapshot()).toBe(before);
  });

  test("an unknown user id is harmless", async () => {
    expect(await deleteOrphanAccount(db, "nobody")).toBe(false);
  });
});

describe("removeMember", () => {
  async function twoHouseholds() {
    await addHousehold("h1", "One");
    await addHousehold("h2", "Two");
    await addMemberUser("o1", email("o1"), "h1", "owner", NOW);
    await addMemberUser("m1", email("m1"), "h1", "member", NOW + 1);
    await addMemberUser("o2", email("o2"), "h2", "owner", NOW);
    await addMemberUser("m2", email("m2"), "h2", "member", NOW + 1);
    // m1 sent two invitations (one pending, one used); o1 and m2 sent one each.
    await addInvite({ id: "sent-pending", email: email("a"), invitedBy: "m1" });
    await addInvite({ id: "sent-used", email: email("b"), invitedBy: "m1", usedAt: NOW });
    await addInvite({ id: "owner-pending", email: email("c"), invitedBy: "o1" });
    await addInvite({ id: "other-pending", email: email("d"), household: "h2", invitedBy: "m2" });
    // Invitations to m1's address (an older one that was used, a void one from elsewhere).
    await addInvite({ id: "to-member", email: email("m1"), usedAt: NOW });
    await addInvite({ id: "to-void", email: email("m1"), household: "h2", void: true });
  }

  test("afterwards nothing refers to the user or the address, and their pending invitations are cancelled", async () => {
    await twoHouseholds();
    const others = JSON.stringify(
      await all(
        `SELECT * FROM "invite" WHERE id NOT IN ('sent-pending','sent-used','to-member','to-void') ORDER BY id`,
      ),
    );
    expect(await removeMember(db, "h1", "m1", { now: NOW + 50 })).toBe("removed");
    expect(await traceOf("m1", email("m1"))).toEqual([]);
    expect(
      await all(
        "SELECT id, cancelled_at, used_at FROM invite WHERE id IN ('sent-pending','sent-used')",
      ),
    ).toEqual([
      { id: "sent-pending", cancelled_at: NOW + 50, used_at: null },
      { id: "sent-used", cancelled_at: null, used_at: NOW },
    ]);
    expect(await hasUsableInvite(db, email("a"), NOW + 60)).toBe(false);
    expect(
      JSON.stringify(
        await all(
          `SELECT * FROM "invite" WHERE id NOT IN ('sent-pending','sent-used','to-member','to-void') ORDER BY id`,
        ),
      ),
    ).toBe(others);
  });

  test("a code under the Better Auth identifier is removed with its owner", async () => {
    await twoHouseholds();
    await removeMember(db, "h1", "m1");
    expect(await count("verification", "identifier = ?1", `sign-in-otp-${email("m1")}`)).toBe(0);
    expect(await count("verification")).toBe(3);
  });

  test("other members and other households are untouched", async () => {
    await twoHouseholds();
    const keep = async () =>
      JSON.stringify([
        await all(`SELECT * FROM "user" WHERE id != 'm1' ORDER BY id`),
        await all(`SELECT * FROM "session" WHERE "userId" != 'm1' ORDER BY id`),
        await all(`SELECT * FROM "account" WHERE "userId" != 'm1' ORDER BY id`),
        await all(`SELECT * FROM "member" WHERE user_id != 'm1' ORDER BY user_id`),
        await all(`SELECT * FROM "household" ORDER BY id`),
        await all(`SELECT * FROM "connector_key" WHERE email != ?1 ORDER BY email`, email("m1")),
        await all(`SELECT * FROM "code_request" WHERE email != ?1 ORDER BY rowid`, email("m1")),
        await all(`SELECT * FROM "verification" WHERE id != 'v-m1' ORDER BY id`),
      ]);
    const before = await keep();
    await removeMember(db, "h1", "m1");
    expect(await keep()).toBe(before);
  });

  test("the wrong household id does nothing", async () => {
    await twoHouseholds();
    const before = await snapshot();
    expect(await removeMember(db, "h2", "m1")).toBe("not-found");
    expect(await removeMember(db, "nope", "m1")).toBe("not-found");
    expect(await removeMember(db, "h1", "nobody")).toBe("not-found");
    expect(await snapshot()).toBe(before);
  });

  test("refuseOwner leaves an owner alone and still removes a plain member", async () => {
    await twoHouseholds();
    const before = await snapshot();
    expect(await removeMember(db, "h1", "o1", { refuseOwner: true })).toBe("is-owner");
    expect(await snapshot()).toBe(before);
    expect(await removeMember(db, "h1", "m1", { refuseOwner: true })).toBe("removed");
    expect(await removeMember(db, "h1", "m1", { refuseOwner: true })).toBe("not-found");
  });

  test("the operator can remove an owner", async () => {
    await twoHouseholds();
    expect(await removeMember(db, "h1", "o1")).toBe("removed");
    expect(await traceOf("o1", email("o1"))).toEqual([]);
  });
});

// ---- Create a household -------------------------------------------------------------------------

describe("createHousehold", () => {
  test("the first household gets the id `household`; the second a random valid id; the marker exists after either", async () => {
    const first = await createHousehold(db, "Smith Family", [email(1), email(2)], NOW);
    expect(first).toEqual({
      outcome: "created",
      id: FIRST_HOUSEHOLD_ID,
      toEmail: [email(1), email(2)],
    });
    expect(await all("SELECT * FROM deployment_state")).toEqual([
      { id: 1, first_household_at: NOW },
    ]);
    const second = await createHousehold(db, "Jones Family", [email(3)], NOW + 10);
    if (second.outcome !== "created") throw new Error("not created");
    expect(second.id).not.toBe(FIRST_HOUSEHOLD_ID);
    expect(isValidId(second.id)).toBe(true);
    expect(await all("SELECT * FROM deployment_state")).toEqual([
      { id: 1, first_household_at: NOW },
    ]);
    expect(await countHouseholds(db)).toBe(2);
    expect((await getHousehold(db, second.id))?.name).toBe("Jones Family");
  });

  test("the marker exists when the first household was made by another route (a marker only)", async () => {
    await db.prepare('INSERT INTO "deployment_state" VALUES (1, 5)').run();
    const made = await createHousehold(db, "Home", [email(1)], NOW);
    expect(made.outcome === "created" && made.id).not.toBe(FIRST_HOUSEHOLD_ID);
    expect(await all("SELECT * FROM deployment_state")).toEqual([{ id: 1, first_household_at: 5 }]);
  });

  test("the first address is invited as owner and the rest as members, operator-made, with seven days", async () => {
    await createHousehold(db, "Home", ["B@example.com", email(2), email(3), "b@example.com"], NOW);
    expect(
      await all(
        "SELECT email, role, invited_by, created_at, expires_at, void FROM invite ORDER BY rowid",
      ),
    ).toEqual([
      {
        email: "b@example.com",
        role: "owner",
        invited_by: null,
        created_at: NOW,
        expires_at: NOW + INVITE_TTL_MS,
        void: 0,
      },
      {
        email: email(2),
        role: "member",
        invited_by: null,
        created_at: NOW,
        expires_at: NOW + INVITE_TTL_MS,
        void: 0,
      },
      {
        email: email(3),
        role: "member",
        invited_by: null,
        created_at: NOW,
        expires_at: NOW + INVITE_TTL_MS,
        void: 0,
      },
    ]);
  });

  test("more invitations than any household limit are accepted", async () => {
    const addresses = Array.from({ length: 15 }, (_, i) => email(`bulk${i}`));
    const made = await createHousehold(db, "Big", addresses, NOW);
    expect(made.outcome === "created" && made.toEmail).toHaveLength(15);
    expect(await count("invite")).toBe(15);
  });

  test.each([
    ["an invalid name", "a/b", [email(1)]],
    ["an empty name", "  ", [email(1)]],
    ["an invalid address", "Home", [email(1), "not an address"]],
    ["no addresses", "Home", []],
  ])("%s writes nothing", async (_label, name, addresses) => {
    const result = await createHousehold(db, name, addresses, NOW);
    expect(result.outcome).not.toBe("created");
    expect(await snapshot()).toBe(await snapshotOfEmpty());
  });

  test("an address that is already a member elsewhere gets a void invitation and is not in the to-email list", async () => {
    await addHousehold("h1");
    await addMemberUser("u1", email("member"), "h1");
    await addInvite({ email: email("pending") });
    const made = await createHousehold(
      db,
      "Other",
      [email("member"), email("pending"), email("fresh")],
      NOW,
    );
    if (made.outcome !== "created") throw new Error("not created");
    expect(made.toEmail).toEqual([email("fresh")]);
    expect(await count("invite", "household_id = ?1 AND void = 1", made.id)).toBe(2);
    expect(await count("invite", "household_id = ?1 AND void = 0", made.id)).toBe(1);
  });

  test("an expired invitation for a listed address is replaced", async () => {
    await addHousehold("h1");
    await addInvite({ id: "stale", email: email(1), expiresAt: NOW - 1 });
    const made = await createHousehold(db, "Home", [email(1)], NOW);
    expect(made.outcome === "created" && made.toEmail).toEqual([email(1)]);
    expect(await count("invite", "id = 'stale' AND cancelled_at = ?1", NOW)).toBe(1);
  });

  test("two concurrent creations make two households and one marker", async () => {
    const [a, b] = await Promise.all([
      createHousehold(db, "A", [email(1)], NOW),
      createHousehold(db, "B", [email(2)], NOW),
    ]);
    expect([a.outcome, b.outcome]).toEqual(["created", "created"]);
    expect(await countHouseholds(db)).toBe(2);
    expect(await count("deployment_state")).toBe(1);
    expect(await count("household", "id = 'household'")).toBe(1);
  });
});

async function snapshotOfEmpty() {
  const out: Record<string, unknown[]> = {};
  for (const table of TABLES) out[table] = [];
  return JSON.stringify(out);
}

// ---- Delete a household's rows ------------------------------------------------------------------

describe("deleteHouseholdRows", () => {
  async function seed() {
    await createHousehold(db, "First", [email("o1")], NOW);
    await addMemberUser("o1", email("o1"), FIRST_HOUSEHOLD_ID, "owner");
    await addMemberUser("m1", email("m1"), FIRST_HOUSEHOLD_ID);
    await addHousehold("h2", "Other");
    await addMemberUser("o2", email("o2"), "h2", "owner");
    await addInvite({ email: email("x"), household: FIRST_HOUSEHOLD_ID, invitedBy: "m1" });
    await addInvite({ email: email("y"), household: "h2", invitedBy: "o2" });
  }

  test("nothing of that household or its members remains, the other household is untouched, the marker survives", async () => {
    await seed();
    const keep = async () =>
      JSON.stringify([
        await all(`SELECT * FROM "user" WHERE id = 'o2'`),
        await all(`SELECT * FROM "session" WHERE "userId" = 'o2'`),
        await all(`SELECT * FROM "member" WHERE household_id = 'h2'`),
        await all(`SELECT * FROM "household" WHERE id = 'h2'`),
        await all(`SELECT * FROM "invite" WHERE household_id = 'h2'`),
        await all(`SELECT * FROM "connector_key" WHERE email = ?1`, email("o2")),
      ]);
    const before = await keep();
    expect(await deleteHouseholdRows(db, FIRST_HOUSEHOLD_ID, NOW + 5)).toEqual({
      householdDeleted: true,
      membersRemoved: 2,
    });
    expect(await getHousehold(db, FIRST_HOUSEHOLD_ID)).toBeNull();
    expect(await count("member", "household_id = ?1", FIRST_HOUSEHOLD_ID)).toBe(0);
    expect(await count("invite", "household_id = ?1", FIRST_HOUSEHOLD_ID)).toBe(0);
    expect(await traceOf("o1", email("o1"))).toEqual([]);
    expect(await traceOf("m1", email("m1"))).toEqual([]);
    expect(await keep()).toBe(before);
    expect(await count("deployment_state")).toBe(1);
  });

  test("running it twice is fine, and an unknown household changes nothing", async () => {
    await seed();
    await deleteHouseholdRows(db, FIRST_HOUSEHOLD_ID, NOW);
    const after = await snapshot();
    expect(await deleteHouseholdRows(db, FIRST_HOUSEHOLD_ID, NOW)).toEqual({
      householdDeleted: false,
      membersRemoved: 0,
    });
    expect(await deleteHouseholdRows(db, "never-existed", NOW)).toEqual({
      householdDeleted: false,
      membersRemoved: 0,
    });
    expect(await snapshot()).toBe(after);
  });

  test("a household with no members is deleted with its invitations", async () => {
    await addHousehold("h1");
    await addInvite({ email: email(1) });
    expect(await deleteHouseholdRows(db, "h1")).toEqual({
      householdDeleted: true,
      membersRemoved: 0,
    });
    expect(await count("invite")).toBe(0);
  });
});

// ---- First household from the allow-list --------------------------------------------------------

describe("ensureFirstHousehold", () => {
  async function stale() {
    await addFullUser("stale", email("stale"));
    await db
      .prepare(`INSERT INTO "verification" ("id","identifier","value","expiresAt","createdAt","updatedAt")
                VALUES ('v-other', 'sign-in-otp-' || ?1, 'v', 'x', 'x', 'x')`)
      .bind(email("ghost"))
      .run();
  }

  test("two listed addresses with accounts and one stale account: household, two members, one invitation, nothing of the stale account", async () => {
    await addFullUser("u-first", email("first"));
    await addFullUser("u-second", email("second"));
    await stale();
    const ran = await ensureFirstHousehold(
      db,
      ` ${email("first").toUpperCase()}, ${email("second")} ,${email("third")}`,
      NOW,
    );
    expect(ran).toBe(true);
    expect(await all("SELECT * FROM household")).toEqual([
      { id: "household", name: "Household", created_at: NOW },
    ]);
    expect(await all("SELECT user_id, role FROM member ORDER BY user_id")).toEqual([
      { user_id: "u-first", role: "owner" },
      { user_id: "u-second", role: "member" },
    ]);
    expect(
      await all(
        "SELECT email, household_id, role, invited_by, expires_at, used_at, void FROM invite",
      ),
    ).toEqual([
      {
        email: email("third"),
        household_id: "household",
        role: "member",
        invited_by: null,
        expires_at: null,
        used_at: null,
        void: 0,
      },
    ]);
    expect(await traceOf("stale", email("stale"))).toEqual([]);
    expect(await count("verification", "identifier = ?1", `sign-in-otp-${email("ghost")}`)).toBe(0);
    expect(await count("user")).toBe(2);
    expect(await count("session")).toBe(2);
    expect(await count("connector_key")).toBe(2);
    expect(await all("SELECT * FROM deployment_state")).toEqual([
      { id: 1, first_household_at: NOW },
    ]);
    // The invitation never expires, so the third person can join long after.
    await addUser("u-third", email("third"));
    expect(await joinWithInvite(db, "u-third", email("third"), NOW + 1000 * DAY)).toEqual({
      householdId: "household",
      role: "member",
    });
  });

  test("the first listed address with no account: its invitation carries owner and no member is owner", async () => {
    await addFullUser("u-second", email("second"));
    expect(await ensureFirstHousehold(db, `${email("first")},${email("second")}`, NOW)).toBe(true);
    expect(await all("SELECT role FROM member")).toEqual([{ role: "member" }]);
    expect(await all("SELECT email, role FROM invite")).toEqual([
      { email: email("first"), role: "owner" },
    ]);
  });

  test("the order the list was written in decides the owner", async () => {
    await addFullUser("u-a", email("aaa"));
    await addFullUser("u-z", email("zzz"));
    await ensureFirstHousehold(db, `${email("zzz")},${email("aaa")}`, NOW);
    expect(await all("SELECT user_id FROM member WHERE role = 'owner'")).toEqual([
      { user_id: "u-z" },
    ]);
  });

  test("running it again changes nothing", async () => {
    await addFullUser("u1", email(1));
    await ensureFirstHousehold(db, email(1), NOW);
    const after = await snapshot();
    expect(await ensureFirstHousehold(db, email(1), NOW + 5)).toBe(false);
    expect(await snapshot()).toBe(after);
  });

  test("two concurrent runs: one runs, the other reports already done, and the rows are right", async () => {
    await addFullUser("u1", email(1));
    await addFullUser("u2", email(2));
    await stale();
    const list = `${email(1)},${email(2)},${email(3)}`;
    const results = await Promise.all([
      ensureFirstHousehold(db, list, NOW),
      ensureFirstHousehold(db, list, NOW + 1),
      ensureFirstHousehold(db, list, NOW + 2),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await count("household")).toBe(1);
    expect(await count("member")).toBe(2);
    expect(await count("invite")).toBe(1);
    expect(await count("deployment_state")).toBe(1);
    expect(await count("user")).toBe(2);
  });

  test.each([
    ["an empty list", ""],
    ["a missing list", undefined],
    ["only commas and spaces", " , ,"],
  ])("%s does nothing and writes no marker", async (_label, list) => {
    await addFullUser("u1", email(1));
    const before = await snapshot();
    expect(await ensureFirstHousehold(db, list, NOW)).toBe(false);
    expect(await snapshot()).toBe(before);
  });

  test("with twelve listed addresses all are admitted", async () => {
    const list = Array.from({ length: 12 }, (_, i) => email(`l${i}`));
    for (let i = 0; i < 5; i++) await addFullUser(`u${i}`, list[i] as string);
    expect(await ensureFirstHousehold(db, list.join(","), NOW)).toBe(true);
    expect(await count("member")).toBe(5);
    expect(await count("invite")).toBe(7);
  });

  test("a long list is not limited by how many parameters a statement may bind", async () => {
    const list = Array.from({ length: 150 }, (_, i) => email(`n${i}`));
    for (let i = 0; i < 3; i++) await addFullUser(`u${i}`, list[i] as string);
    expect(await ensureFirstHousehold(db, list.join(","), NOW)).toBe(true);
    expect(await count("member")).toBe(3);
    expect(await count("invite")).toBe(147);
  });

  test("a listed address that fails the invitation check but has an account still becomes a member; without an account it gets no invitation", async () => {
    await addFullUser("u1", "weird name@example.com");
    expect(
      await ensureFirstHousehold(db, "weird name@example.com,bad address,ok@example.com", NOW),
    ).toBe(true);
    expect(await all("SELECT user_id FROM member")).toEqual([{ user_id: "u1" }]);
    expect(await all("SELECT email FROM invite")).toEqual([{ email: "ok@example.com" }]);
  });

  test("after `household` is deleted it does not run again", async () => {
    await addFullUser("u1", email(1));
    await ensureFirstHousehold(db, email(1), NOW);
    await deleteHouseholdRows(db, FIRST_HOUSEHOLD_ID, NOW + 1);
    await addFullUser("u2", email(1));
    expect(await ensureFirstHousehold(db, email(1), NOW + 2)).toBe(false);
    expect(await count("household")).toBe(0);
    expect(await count("user", "id = 'u2'")).toBe(1);
  });

  test("after another household was created first it does not run and prunes nobody", async () => {
    const made = await createHousehold(db, "Made First", [email("owner")], NOW);
    if (made.outcome !== "created") throw new Error("setup");
    expect(made.id).toBe(FIRST_HOUSEHOLD_ID);
    await db.prepare('DELETE FROM "household"').run();
    await db.prepare('DELETE FROM "invite"').run();
    await createHousehold(db, "Second", [email("other")], NOW + 1);
    await addFullUser("unlisted", email("unlisted"));
    const before = await snapshot();
    expect(await ensureFirstHousehold(db, email("listed"), NOW + 2)).toBe(false);
    expect(await snapshot()).toBe(before);
    expect(await count("user", "id = 'unlisted'")).toBe(1);
  });

  test("a household that exists with no marker also stops it, and prunes nobody", async () => {
    await addHousehold("odd");
    await addFullUser("unlisted", email("unlisted"));
    expect(await ensureFirstHousehold(db, email("listed"), NOW)).toBe(false);
    expect(await count("user")).toBe(1);
    expect(await count("deployment_state")).toBe(0);
  });
});

// ---- Lookups, lists and rename ------------------------------------------------------------------

describe("lookups and lists", () => {
  test("membership, member address, usable invitation, household and count", async () => {
    await addHousehold("h1", "Home");
    await addMemberUser("u1", "Mixed@Example.com", "h1", "owner");
    await addUser("u2", email(2));
    expect(await getMembership(db, "u1")).toEqual({ householdId: "h1", role: "owner" });
    expect(await getMembership(db, "u2")).toBeNull();
    expect(await isMemberAddress(db, " MIXED@example.com")).toBe(true);
    expect(await isMemberAddress(db, email(2))).toBe(false);
    expect(await isMemberAddress(db, email(3))).toBe(false);
    await addInvite({ email: email(4), expiresAt: NOW + 10 });
    expect(await hasUsableInvite(db, email(4), NOW)).toBe(true);
    expect(await hasUsableInvite(db, email(4), NOW + 10)).toBe(false);
    expect(await hasUsableInvite(db, email(5), NOW)).toBe(false);
    expect(await getHousehold(db, "h1")).toEqual({ id: "h1", name: "Home", createdAt: NOW });
    expect(await getHousehold(db, "zz")).toBeNull();
    expect(await countHouseholds(db)).toBe(1);
  });

  test("members: owners first, then by when they joined", async () => {
    await addHousehold("h1");
    await addMemberUser("late", email("late"), "h1", "member", NOW + 30);
    await addMemberUser("early", email("early"), "h1", "member", NOW + 10);
    await addMemberUser("boss-late", "Boss@example.com", "h1", "owner", NOW + 20);
    await addMemberUser("boss-early", email("boss"), "h1", "owner", NOW + 5);
    await addHousehold("h2");
    await addMemberUser("elsewhere", email("elsewhere"), "h2");
    expect((await listMembers(db, "h1")).map((m) => m.userId)).toEqual([
      "boss-early",
      "boss-late",
      "early",
      "late",
    ]);
    expect((await listMembers(db, "h1"))[1]).toEqual({
      userId: "boss-late",
      email: "boss@example.com",
      role: "owner",
      joinedAt: NOW + 20,
    });
  });

  test("pending invitations: void shown without any marker, used, cancelled and expired left out, oldest first", async () => {
    await addHousehold("h1");
    await addHousehold("h2");
    await addInvite({ id: "b", email: email("b"), createdAt: NOW + 2 });
    await addInvite({ id: "a-void", email: email("a"), createdAt: NOW + 1, void: true });
    await addInvite({ id: "never", email: email("never"), createdAt: NOW + 3, expiresAt: null });
    await addInvite({ email: email("used"), usedAt: NOW });
    await addInvite({ email: email("cancelled"), cancelledAt: NOW });
    await addInvite({ email: email("expired"), expiresAt: NOW });
    await addInvite({ email: email("other"), household: "h2" });
    const list = await listPendingInvites(db, "h1", NOW);
    expect(list.map((i) => i.id)).toEqual(["a-void", "b", "never"]);
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(["createdAt", "email", "expiresAt", "id"]);
    expect(list[2]?.expiresAt).toBeNull();
  });

  test("households: id, name, creation time and member count", async () => {
    await addHousehold("h2", "Second", NOW + 5);
    await addHousehold("h1", "First", NOW);
    await addHousehold("h3", "Empty", NOW + 9);
    await addMemberUser("u1", email(1), "h1", "owner");
    await addMemberUser("u2", email(2), "h1");
    await addMemberUser("u3", email(3), "h2", "owner");
    expect(await listHouseholds(db)).toEqual([
      { id: "h1", name: "First", createdAt: NOW, memberCount: 2 },
      { id: "h2", name: "Second", createdAt: NOW + 5, memberCount: 1 },
      { id: "h3", name: "Empty", createdAt: NOW + 9, memberCount: 0 },
    ]);
  });
});

describe("renameHousehold", () => {
  test("a valid name is cleaned and stored", async () => {
    await addHousehold("h1", "Old");
    expect(await renameHousehold(db, "h1", "  The   O'Briens & Co  ")).toBe("renamed");
    expect((await getHousehold(db, "h1"))?.name).toBe("The O'Briens & Co");
    expect(await renameHousehold(db, "h1", "The O'Briens & Co")).toBe("renamed");
  });

  test.each([
    ["a dot", "a.b"],
    ["a slash", "a/b"],
    ["an @", "me@example"],
    ["an angle bracket", "<b>"],
    ["a right-to-left override", "evil\u202Enam"],
    ["41 characters", "x".repeat(41)],
    ["only control characters and spaces", "\u0000 \u0007\t"],
    ["an emoji", "Home 🏠"],
  ])("a name with %s is refused and the old name stays", async (_label, name) => {
    await addHousehold("h1", "Old");
    expect(await renameHousehold(db, "h1", name)).toBe("invalid-name");
    expect((await getHousehold(db, "h1"))?.name).toBe("Old");
  });

  test("an unknown id reports not-found", async () => {
    expect(await renameHousehold(db, "nope", "Fine")).toBe("not-found");
    expect(await count("household")).toBe(0);
  });
});
