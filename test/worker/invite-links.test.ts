// worker/invite-links.ts and the link path of createHouseholdAction, called directly: the table's
// rules (the token is never stored, expiry, limits, revoking, the atomic claim), and what a household
// made through a link does and does not do (no email, no code-allowance reset, not counted by the
// operator's daily ceiling).

import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import {
  type ActionDeps,
  createHouseholdAction,
  createLinkAction,
  getLinkAction,
  listLinksAction,
  revokeLinkAction,
} from "../../worker/admin-actions.ts";
import { hashKey } from "../../worker/connector-keys.ts";
import { createHousehold, operatorInvitesSince } from "../../worker/households.ts";
import {
  claimUse,
  countActiveLinks,
  findUsableLink,
  getLink,
  LINK_LIST_LIMIT,
  LINK_MAX_USES,
  LINK_TTL_MS,
  listLinks,
  MAX_TOKEN_LENGTH,
  makeLink,
  releaseUse,
  revokeLink,
} from "../../worker/invite-links.ts";
import { installFakePlunk, resetDatabase, resetHousehold } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const db = env.DB;
const NOW = 1_800_000_000_000;
const OWNER = "maple-owner@example.com";

const depsWith = (settings: Record<string, unknown> = {}): ActionDeps => ({
  env: { ...env, ALLOWED_EMAILS: "", APP_URL: "https://list.example.com", ...settings } as never,
  origin: "https://list.example.com",
  waitUntil: () => {},
});

const one = async (sql: string, ...binds: unknown[]) =>
  db
    .prepare(sql)
    .bind(...binds)
    .first<Record<string, unknown>>();

describe("making a link", () => {
  test("the token is 32 random bytes as base64url; only its SHA-256 is stored", async () => {
    const made = await makeLink(db, NOW);
    expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made).toMatchObject({
      createdAt: NOW,
      expiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
      maxUses: 10,
    });
    expect(LINK_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(LINK_MAX_USES).toBe(10);
    const row = await one('SELECT * FROM "invite_link" WHERE "id" = ?1', made.id);
    expect(row).toEqual({
      id: made.id,
      token_hash: await hashKey(made.token),
      created_at: NOW,
      expires_at: NOW + LINK_TTL_MS,
      max_uses: 10,
      uses: 0,
      revoked_at: null,
    });
    // Nowhere in the whole table, in any column, is the token itself.
    const everything = JSON.stringify(
      (await db.prepare('SELECT * FROM "invite_link"').all()).results,
    );
    expect(everything).not.toContain(made.token);
  });

  test("two links never share a token or an id", async () => {
    const a = await makeLink(db, NOW);
    const b = await makeLink(db, NOW);
    expect(a.token).not.toBe(b.token);
    expect(a.id).not.toBe(b.id);
  });
});

describe("finding a usable link", () => {
  test("a fresh link is found by its token, and nothing else finds it", async () => {
    const made = await makeLink(db, NOW);
    expect(await findUsableLink(db, made.token, NOW)).toBe(made.id);
    expect(await findUsableLink(db, `${made.token}x`, NOW)).toBeNull();
    expect(await findUsableLink(db, made.id, NOW)).toBeNull();
    expect(await findUsableLink(db, await hashKey(made.token), NOW)).toBeNull();
  });

  test("not a string, empty, or longer than the cap: refused without reading the database", async () => {
    const spy = { prepared: 0 };
    const counting = new Proxy(db, {
      get(target, key) {
        if (key === "prepare") spy.prepared += 1;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    for (const bad of [undefined, null, 5, {}, ["x"], "", "a".repeat(MAX_TOKEN_LENGTH + 1)]) {
      expect(await findUsableLink(counting, bad, NOW), String(bad)).toBeNull();
    }
    expect(spy.prepared).toBe(0);
  });

  test("the expiry boundary: usable one millisecond before expires_at, expired exactly at it", async () => {
    const made = await makeLink(db, NOW);
    expect(await findUsableLink(db, made.token, made.expiresAt - 1)).toBe(made.id);
    expect(await findUsableLink(db, made.token, made.expiresAt)).toBeNull();
    expect(await claimUse(db, made.id, made.expiresAt - 1)).toBe(true);
    expect(await claimUse(db, made.id, made.expiresAt)).toBe(false);
    expect((await listLinks(db, made.expiresAt))[0]?.status).toBe("expired");
  });

  test("a link with all its uses taken, or revoked, is not usable", async () => {
    const full = await makeLink(db, NOW);
    for (let i = 0; i < LINK_MAX_USES; i++) expect(await claimUse(db, full.id, NOW)).toBe(true);
    expect(await findUsableLink(db, full.token, NOW)).toBeNull();
    const revoked = await makeLink(db, NOW);
    await revokeLink(db, revoked.id, NOW);
    expect(await findUsableLink(db, revoked.token, NOW)).toBeNull();
  });
});

describe("claiming and releasing a use", () => {
  test("ten claims succeed, the eleventh does not, and uses stays at ten", async () => {
    const made = await makeLink(db, NOW);
    const results: boolean[] = [];
    for (let i = 0; i < 11; i++) results.push(await claimUse(db, made.id, NOW));
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(results[10]).toBe(false);
    expect((await one('SELECT "uses" FROM "invite_link" WHERE "id" = ?1', made.id))?.uses).toBe(10);
  });

  test("twelve at once take exactly ten", async () => {
    const made = await makeLink(db, NOW);
    const results = await Promise.all(Array.from({ length: 12 }, () => claimUse(db, made.id, NOW)));
    expect(results.filter(Boolean)).toHaveLength(10);
    expect((await one('SELECT "uses" FROM "invite_link" WHERE "id" = ?1', made.id))?.uses).toBe(10);
  });

  test("a revoked link, and an unknown id, cannot be claimed", async () => {
    const made = await makeLink(db, NOW);
    await revokeLink(db, made.id, NOW);
    expect(await claimUse(db, made.id, NOW)).toBe(false);
    expect(await claimUse(db, "no-such-link", NOW)).toBe(false);
  });

  test("a release gives one back, and never goes below zero", async () => {
    const made = await makeLink(db, NOW);
    await claimUse(db, made.id, NOW);
    await claimUse(db, made.id, NOW);
    await releaseUse(db, made.id);
    expect((await listLinks(db, NOW))[0]?.uses).toBe(1);
    await releaseUse(db, made.id);
    await releaseUse(db, made.id);
    expect((await listLinks(db, NOW))[0]?.uses).toBe(0);
    expect(await claimUse(db, made.id, NOW)).toBe(true);
  });
});

describe("listing and revoking", () => {
  test("newest first, with a status: revoked wins, then expired, then used up", async () => {
    const active = await makeLink(db, NOW);
    const used = await makeLink(db, NOW + 1);
    for (let i = 0; i < LINK_MAX_USES; i++) await claimUse(db, used.id, NOW + 1);
    const revoked = await makeLink(db, NOW + 2);
    await revokeLink(db, revoked.id, NOW + 5);
    // Both revoked and used up: revoked.
    const both = await makeLink(db, NOW + 3);
    for (let i = 0; i < LINK_MAX_USES; i++) await claimUse(db, both.id, NOW + 3);
    await revokeLink(db, both.id, NOW + 6);
    const old = await makeLink(db, NOW - LINK_TTL_MS - 1000);
    // Expired and used up: expired.
    for (let i = 0; i < LINK_MAX_USES; i++) await claimUse(db, old.id, NOW - LINK_TTL_MS);

    const listed = await listLinks(db, NOW + 10);
    expect(listed.map((l) => [l.id, l.status])).toEqual([
      [both.id, "revoked"],
      [revoked.id, "revoked"],
      [used.id, "used-up"],
      [active.id, "active"],
      [old.id, "expired"],
    ]);
    expect(listed[1]).toEqual({
      id: revoked.id,
      createdAt: NOW + 2,
      expiresAt: NOW + 2 + LINK_TTL_MS,
      maxUses: 10,
      uses: 0,
      revokedAt: NOW + 5,
      status: "revoked",
    });
    expect(await countActiveLinks(db, NOW + 10)).toBe(1);
    // No token and no hash in anything the list holds.
    expect(JSON.stringify(listed)).not.toMatch(/token|hash/i);
    expect(JSON.stringify(listed)).not.toContain(active.token);
  });

  test("revoking once sets the time; again is harmless and keeps the first time; an unknown id is not found", async () => {
    const made = await makeLink(db, NOW);
    expect(await revokeLink(db, made.id, NOW + 1)).toBe("revoked");
    expect(await revokeLink(db, made.id, NOW + 99)).toBe("already-revoked");
    expect((await listLinks(db, NOW))[0]?.revokedAt).toBe(NOW + 1);
    expect(await revokeLink(db, "no-such-link", NOW)).toBe("not-found");
  });
});

describe("the shared link actions", () => {
  test("create: the url is APP_URL plus /join/ plus the token, found nowhere in the list or the log", async () => {
    const r = await createLinkAction(depsWith());
    if (!r.ok) throw new Error(r.error);
    expect(r.url).toMatch(/^https:\/\/list\.example\.com\/join\/[A-Za-z0-9_-]{43}$/);
    expect(r.log).toEqual({ counts: { created: 1 } });
    expect(JSON.stringify(r.log)).not.toContain(r.url.split("/join/")[1] as string);
    expect(r.expiresAt - r.createdAt).toBe(LINK_TTL_MS);
    expect(r.maxUses).toBe(10);
    const token = r.url.split("/join/")[1] as string;
    expect(await findUsableLink(db, token)).toBe(r.id);
    const listed = await listLinksAction(depsWith());
    expect(listed.log).toEqual({ counts: { links: 1 } });
    expect(JSON.stringify(listed)).not.toContain(token);
  });

  test("create without a usable APP_URL is refused and makes nothing", async () => {
    for (const bad of [undefined, "", "not a url", "http://list.example.com"]) {
      expect(await createLinkAction(depsWith({ APP_URL: bad })), String(bad)).toEqual({
        ok: false,
        error: "no_site_address",
      });
    }
    expect((await one('SELECT COUNT(*) AS n FROM "invite_link"'))?.n).toBe(0);
  });

  test("revoke: revoked, then already revoked; unknown is not found with a log; a bad id is bad_request", async () => {
    const made = await makeLink(db);
    expect(await revokeLinkAction(depsWith(), made.id)).toEqual({
      ok: true,
      revoked: true,
      log: { counts: { revoked: 1 } },
    });
    expect(await revokeLinkAction(depsWith(), made.id)).toEqual({
      ok: true,
      revoked: false,
      log: { counts: { revoked: 0 } },
    });
    expect(await revokeLinkAction(depsWith(), "no-such-link")).toEqual({
      ok: false,
      error: "not_found",
      log: { counts: { revoked: 0 } },
    });
    for (const bad of [undefined, 5, "", "x".repeat(65)]) {
      expect(await revokeLinkAction(depsWith(), bad), String(bad)).toEqual({
        ok: false,
        error: "bad_request",
      });
    }
  });
});

describe("createHouseholdAction through a link", () => {
  test("link_id is on the row; nothing is emailed; no invitation is reported as sent; the result says why", async () => {
    const link = await makeLink(db);
    const r = await createHouseholdAction(depsWith(), "Maple Family", [OWNER], { linkId: link.id });
    if (!r.ok) throw new Error(r.error);
    expect(r.invitations).toEqual([{ email: OWNER, outcome: "not-emailed", reason: "via-link" }]);
    expect(r.log).toEqual({
      counts: { created: 1, addresses: 1, emailed: 0 },
      household: r.id,
    });
    expect(plunk.calls).toEqual([]);
    const row = await one(
      'SELECT "link_id", "invited_by", "role", "void" FROM "invite" WHERE "email" = ?1',
      OWNER,
    );
    expect(row).toEqual({ link_id: link.id, invited_by: null, role: "owner", void: 0 });
  });

  test("the code allowance is not reset on the link path, and is on the operator's", async () => {
    const note = async (address: string) =>
      db
        .prepare('INSERT INTO "code_request" ("email", "requested_at") VALUES (?1, ?2)')
        .bind(address, Date.now())
        .run();
    const count = async (address: string) =>
      (await one('SELECT COUNT(*) AS n FROM "code_request" WHERE "email" = ?1', address))?.n;
    await note(OWNER);
    const link = await makeLink(db);
    const viaLink = await createHouseholdAction(depsWith(), "Maple Family", [OWNER], {
      linkId: link.id,
    });
    expect(viaLink.ok).toBe(true);
    expect(await count(OWNER)).toBe(1);

    const other = "birch-owner@example.com";
    await note(other);
    const byOperator = await createHouseholdAction(depsWith(), "Birch Family", [other]);
    expect(byOperator.ok).toBe(true);
    expect(await count(other)).toBe(0);
  });

  test("link-made rows are not counted by operatorInvitesSince; operator-made rows still are", async () => {
    const link = await makeLink(db);
    await createHouseholdAction(depsWith(), "Maple Family", [OWNER], { linkId: link.id });
    expect(await operatorInvitesSince(db, 0)).toBe(0);
    await createHouseholdAction(depsWith(), "Birch Family", ["birch-owner@example.com"]);
    expect(await operatorInvitesSince(db, 0)).toBe(1);
  });

  test("without options nothing changes: link_id is NULL, the email goes, the result is the old shape", async () => {
    const r = await createHouseholdAction(depsWith(), "Maple Family", [OWNER]);
    expect(r).toMatchObject({
      ok: true,
      invitations: [{ email: OWNER, outcome: "emailed" }],
      log: { counts: { created: 1, addresses: 1, emailed: 1 } },
    });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([OWNER]);
    expect(
      (await one('SELECT "link_id" FROM "invite" WHERE "email" = ?1', OWNER))?.link_id,
    ).toBeNull();
  });

  test("a refusal through a link still leaves nothing behind", async () => {
    const link = await makeLink(db);
    const r = await createHouseholdAction(depsWith(), "<b>bad</b>", [OWNER], { linkId: link.id });
    expect(r).toMatchObject({ ok: false, error: "invalid_name" });
    expect((await one('SELECT COUNT(*) AS n FROM "invite"'))?.n).toBe(0);
    expect((await one('SELECT COUNT(*) AS n FROM "household"'))?.n).toBe(0);
  });
});

describe("one link and the cap on the list", () => {
  test("getLink returns the one link with its status, or null; getLinkAction rejects bad ids without a read", async () => {
    const made = await makeLink(db, NOW);
    await makeLink(db, NOW + 1);
    expect(await getLink(db, made.id, NOW)).toEqual({
      id: made.id,
      createdAt: NOW,
      expiresAt: NOW + LINK_TTL_MS,
      maxUses: 10,
      uses: 0,
      revokedAt: null,
      status: "active",
    });
    expect((await getLink(db, made.id, NOW + LINK_TTL_MS))?.status).toBe("expired");
    expect(await getLink(db, "no-such-link", NOW)).toBeNull();
    expect(JSON.stringify(await getLink(db, made.id, NOW))).not.toMatch(/token|hash/i);
    expect((await getLinkAction(depsWith(), made.id)).link?.id).toBe(made.id);
    for (const bad of [undefined, 5, "", "x".repeat(65), "no-such-link"]) {
      expect(await getLinkAction(depsWith(), bad), String(bad)).toEqual({ link: null });
    }
  });

  test("the list holds the newest 100 links only", async () => {
    for (let i = 0; i < LINK_LIST_LIMIT + 3; i++) await makeLink(db, NOW + i);
    const listed = await listLinks(db, NOW);
    expect(listed).toHaveLength(LINK_LIST_LIMIT);
    expect(listed[0]?.createdAt).toBe(NOW + LINK_LIST_LIMIT + 2);
    expect(listed.at(-1)?.createdAt).toBe(NOW + 3);
    expect((await listLinksAction(depsWith())).log).toEqual({
      counts: { links: LINK_LIST_LIMIT },
    });
  });
});

describe("createHousehold with and without a link id, for an address a member invited", () => {
  const PERSON = "willow-person@example.com";
  async function memberInvite() {
    await db
      .prepare('INSERT INTO "household" ("id", "name", "created_at") VALUES (?1, ?2, ?3)')
      .bind("household-of-maple", "Maple Family", NOW)
      .run();
    await db
      .prepare(
        `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at", "expires_at", "used_at", "cancelled_at", "void")
         VALUES ('member-made-invite', ?1, 'household-of-maple', 'member', 'some-member', ?2, ?3, NULL, NULL, 0)`,
      )
      .bind(PERSON, Date.now(), Date.now() + 1000 * 60 * 60)
      .run();
  }
  const memberRow = () =>
    one('SELECT "cancelled_at", "void" FROM "invite" WHERE "id" = \'member-made-invite\'');

  test("through a link the member's invitation is left alone and the new row comes out void", async () => {
    await memberInvite();
    const link = await makeLink(db);
    const r = await createHousehold(db, "Willow Family", [PERSON], "", Date.now(), link.id);
    expect(r).toMatchObject({ outcome: "created", toEmail: [], voided: [PERSON] });
    expect(await memberRow()).toEqual({ cancelled_at: null, void: 0 });
    expect(
      await one(
        'SELECT "void", "link_id" FROM "invite" WHERE "household_id" = ?1',
        (r as { id: string }).id,
      ),
    ).toEqual({ void: 1, link_id: link.id });
  });

  test("the operator's own path (no link id) still cancels it, as before", async () => {
    await memberInvite();
    const r = await createHousehold(db, "Willow Family", [PERSON], "");
    expect(r).toMatchObject({ outcome: "created", toEmail: [PERSON], voided: [] });
    expect((await memberRow())?.cancelled_at).not.toBeNull();
  });
});

describe("migration 0005 on a database that already has invitations", () => {
  test("old rows have a NULL link_id and are still counted by operatorInvitesSince", async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }
    ).TEST_MIGRATIONS;
    const alter = migrations
      .find((m) => m.name === "0005_invite_links.sql")
      ?.queries.map((q) => q.replace(/--.*$/gm, "").trim())
      .filter((q) => /^alter table/i.test(q));
    expect(alter).toHaveLength(1);
    // The suite applies every migration up front, so the state before 0005 is made by taking the
    // column off again, then the migration's own ALTER statement is run.
    await db.prepare('ALTER TABLE "invite" DROP COLUMN "link_id"').run();
    try {
      await db
        .prepare(
          `INSERT INTO "invite" ("id", "email", "household_id", "role", "invited_by", "created_at", "expires_at", "used_at", "cancelled_at", "void")
           VALUES ('old-operator-row', 'old-one@example.com', 'any-household', 'owner', NULL, ?1, NULL, NULL, NULL, 0),
                  ('old-member-row', 'old-two@example.com', 'any-household', 'member', 'some-member', ?1, NULL, NULL, NULL, 0)`,
        )
        .bind(NOW)
        .run();
      await db.prepare(alter?.[0] as string).run();
      const rows = await db.prepare('SELECT "id", "link_id" FROM "invite" ORDER BY "id"').all();
      expect(rows.results).toEqual([
        { id: "old-member-row", link_id: null },
        { id: "old-operator-row", link_id: null },
      ]);
      // Only the operator's old row counts (member-made rows never did).
      expect(await operatorInvitesSince(db, NOW - 1)).toBe(1);
    } finally {
      const has = await db
        .prepare("SELECT 1 AS found FROM pragma_table_info('invite') WHERE name = 'link_id'")
        .first();
      if (has === null) await db.prepare('ALTER TABLE "invite" ADD COLUMN "link_id" text').run();
    }
  });
});
