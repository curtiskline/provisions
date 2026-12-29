// What a household's members do from Settings (worker/household-routes.ts): list, invite, cancel,
// remove, rename. Every question here is one a member could use to learn about, or act on, something
// that is not theirs, so the answers are compared byte for byte.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  MAX_INVITES_PER_HOUSEHOLD_PER_DAY,
  MAX_MEMBERS_PER_HOUSEHOLD,
} from "../../shared/household-rules.ts";
import { authenticateKey } from "../../worker/connector-keys.ts";
import { emailInvitation } from "../../worker/email/invitation.ts";
import { FRESH_SESSION_MS } from "../../worker/household-routes.ts";
import { createHousehold, inviteAsOperator } from "../../worker/households.ts";
import app from "../../worker/index.ts";
import { admin, becomeMemberWith } from "./admin-helpers.ts";
import {
  call,
  installFakePlunk,
  ORIGIN,
  requestCode,
  resetDatabase,
  resetHousehold,
  submitCode,
  syncRequest,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const HOUR = 60 * 60 * 1000;
const MAIL = { APP_URL: ORIGIN, PLUNK_API_KEY: "test-plunk-key", EMAIL_FROM: "sender@example.com" };
/** An empty allow-list (membership alone decides) and mail that can go out. */
const SETTINGS = { ALLOWED_EMAILS: "", ...MAIL };

const ALDER = { name: "Alder Family", owner: "alder-owner@example.com" };
const BIRCH = { name: "Birch Family", owner: "birch-owner@example.com" };
const SECOND = "alder-second@example.com";
const OUTSIDER = "birch-second@example.com";

interface Home {
  id: string;
  owner: string;
  ownerCookie: string;
}

async function makeHousehold(spec: { name: string; owner: string }): Promise<Home> {
  const made = await createHousehold(env.DB, spec.name, [spec.owner], "");
  if (made.outcome !== "created") throw new Error(made.outcome);
  const ownerCookie = await becomeMemberWith(spec.owner, SETTINGS);
  return { id: made.id, owner: spec.owner, ownerCookie };
}

/** Makes the address a plain member of the household (the operator's rule function, then a real sign-in). */
async function addMember(home: Home, email: string): Promise<string> {
  const made = await inviteAsOperator(env.DB, home.id, email);
  if (made.outcome !== "invited") throw new Error(made.outcome);
  return becomeMemberWith(email, SETTINGS);
}

const post = (path: string, cookie: string, body: unknown, extra: Record<string, unknown> = {}) =>
  call(`/api/household${path}`, { cookie, body, env: { ...SETTINGS, ...extra } });
const read = (cookie: string, extra: Record<string, unknown> = {}) =>
  call("/api/household", { cookie, env: { ...SETTINGS, ...extra } });

interface Listing {
  id: string;
  name: string;
  role: string;
  you: string;
  members: { email: string; role: string; you: boolean }[];
  invitations: { id: string; email: string; expiresAt: number | null }[];
}
const listing = async (cookie: string): Promise<Listing> => {
  const res = await read(cookie);
  expect(res.status).toBe(200);
  return (await res.json()) as Listing;
};

/** Status, every header and the body: what a client could tell two answers apart by. */
async function wire(res: Response): Promise<string> {
  const headers = [...res.headers.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify({ status: res.status, headers, body: await res.text() });
}

/** Sets when the user's sessions were created (and optionally last used). */
async function ageSession(email: string, createdAt: number, updatedAt?: number) {
  await env.DB.prepare(
    `UPDATE "session" SET "createdAt" = ?2, "updatedAt" = ?3
      WHERE "userId" = (SELECT "id" FROM "user" WHERE lower("email") = ?1)`,
  )
    .bind(email, new Date(createdAt).toISOString(), new Date(updatedAt ?? createdAt).toISOString())
    .run();
}

/** Who a connector key stands for, asked as the connector asks. */
const holder = (key: string) =>
  authenticateKey(env.DB, "", new Headers({ authorization: `Bearer ${key}` }));

const count = async (sql: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n;
const inviteRows = async (id: string) =>
  (
    await env.DB.prepare('SELECT * FROM "invite" WHERE "household_id" = ?1 ORDER BY "id"')
      .bind(id)
      .all()
  ).results;

let logged: string[];
beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});
afterEach(() => vi.restoreAllMocks());

// ---- the happy path ------------------------------------------------------------------------------

describe("inviting and joining", () => {
  test("an invited address signs in and both are listed, with no invitation left", async () => {
    const alder = await makeHousehold(ALDER);
    const before = await listing(alder.ownerCookie);
    expect(before).toMatchObject({
      id: alder.id,
      name: ALDER.name,
      role: "owner",
      you: ALDER.owner,
      members: [{ email: ALDER.owner, role: "owner", you: true }],
      invitations: [],
    });

    const res = await post("/invite", alder.ownerCookie, { email: "  New-Person@Example.com " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const pending = await listing(alder.ownerCookie);
    expect(pending.invitations).toHaveLength(1);
    expect(pending.invitations[0]).toMatchObject({ email: "new-person@example.com" });
    expect(pending.invitations[0]?.expiresAt).toBeGreaterThan(Date.now());
    expect(Object.keys(pending.invitations[0] ?? {}).sort()).toEqual(["email", "expiresAt", "id"]);

    const theirCookie = await becomeMemberWith("new-person@example.com", SETTINGS);
    const after = await listing(alder.ownerCookie);
    expect(after.invitations).toEqual([]);
    expect(after.members).toEqual([
      { email: ALDER.owner, role: "owner", you: true },
      { email: "new-person@example.com", role: "member", you: false },
    ]);
    // Their own view: a member, with themselves marked.
    const theirs = await listing(theirCookie);
    expect(theirs).toMatchObject({ id: alder.id, role: "member", you: "new-person@example.com" });
    expect(theirs.members.filter((m) => m.you).map((m) => m.email)).toEqual([
      "new-person@example.com",
    ]);
  });

  test("members are listed owner first, then by address, whoever joined first", async () => {
    const alder = await makeHousehold(ALDER);
    await addMember(alder, "zed@example.com");
    await addMember(alder, "amy@example.com");
    const { members } = await listing(alder.ownerCookie);
    expect(members.map((m) => m.email)).toEqual([
      ALDER.owner,
      "amy@example.com",
      "zed@example.com",
    ]);
  });

  test("a bad address is a 400; a body that is not a JSON object is a 400; an oversize one is refused", async () => {
    const alder = await makeHousehold(ALDER);
    for (const email of [
      "not an address",
      "a@b",
      "x@@example.com",
      "",
      5,
      null,
      ["a@example.com"],
    ]) {
      const res = await post("/invite", alder.ownerCookie, { email });
      expect(res.status, JSON.stringify(email)).toBe(400);
    }
    for (const body of [[], "x", 5, null]) {
      expect((await post("/invite", alder.ownerCookie, body)).status).toBe(400);
    }
    const huge = await call("/api/household/invite", {
      cookie: alder.ownerCookie,
      env: SETTINGS,
      rawBody: JSON.stringify({ email: `${"a".repeat(6000)}@example.com` }),
      headers: { "content-type": "application/json" },
    });
    expect(huge.status).toBe(413);
    expect((await listing(alder.ownerCookie)).invitations).toEqual([]);
  });

  test("the cross-site guard and the session check apply to every route", async () => {
    const alder = await makeHousehold(ALDER);
    for (const [path, body] of [
      ["/invite", { email: "x@example.com" }],
      ["/invite/cancel", { id: "x" }],
      ["/member/remove", { email: "x@example.com" }],
      ["/rename", { name: "X" }],
    ] as const) {
      const noOrigin = await call(`/api/household${path}`, {
        cookie: alder.ownerCookie,
        env: SETTINGS,
        body,
        origin: null,
      });
      expect(noOrigin.status, path).toBe(403);
      const elsewhere = await call(`/api/household${path}`, {
        cookie: alder.ownerCookie,
        env: SETTINGS,
        body,
        origin: "https://evil.example.com",
      });
      expect(elsewhere.status, path).toBe(403);
      expect((await call(`/api/household${path}`, { env: SETTINGS, body })).status, path).toBe(401);
    }
    expect((await call("/api/household", { env: SETTINGS })).status).toBe(401);
    expect(await count('SELECT COUNT(*) AS n FROM "invite" WHERE "invited_by" IS NOT NULL')).toBe(
      0,
    );
  });
});

// ---- the one answer ------------------------------------------------------------------------------

describe("invite answers the same whoever the address is", () => {
  test("unknown, a member here, a member elsewhere, already invited: identical on the wire; one email goes out", async () => {
    const alder = await makeHousehold(ALDER);
    const birch = await makeHousehold(BIRCH);
    await addMember(alder, SECOND);
    await addMember(birch, OUTSIDER);
    // Invited by the operator elsewhere (a usable invitation the address already holds).
    await inviteAsOperator(env.DB, birch.id, "operator-invited@example.com");
    plunk.calls.length = 0;

    const answers: string[] = [];
    for (const address of [
      "stranger@example.com",
      SECOND,
      OUTSIDER,
      "operator-invited@example.com",
    ]) {
      answers.push(await wire(await post("/invite", alder.ownerCookie, { email: address })));
    }
    expect(new Set(answers).size, answers.join("\n")).toBe(1);
    expect(JSON.parse(answers[0] as string)).toMatchObject({ status: 200, body: '{"ok":true}' });

    // An email only for the first; the sender double saw nothing else.
    expect(plunk.calls.map((c) => c.payload.to)).toEqual(["stranger@example.com"]);
    expect(plunk.calls[0]?.payload.body).toContain(ALDER.owner);
    expect(plunk.calls[0]?.payload.body).toContain(ALDER.name);

    // All four are listed as pending, indistinguishable in shape (a void one is listed like any other).
    const { invitations } = await listing(alder.ownerCookie);
    expect(invitations.map((i) => i.email).sort()).toEqual(
      [SECOND, OUTSIDER, "operator-invited@example.com", "stranger@example.com"].sort(),
    );
    for (const i of invitations)
      expect(Object.keys(i).sort()).toEqual(["email", "expiresAt", "id"]);
  });

  test("the email is sent in the background: the answer comes back while the sender is still waiting", async () => {
    const alder = await makeHousehold(ALDER);
    plunk.calls.length = 0;
    const open = globalThis.fetch;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      started += 1;
      await gate;
      return open(input, init);
    }) as typeof fetch;
    try {
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request(`${ORIGIN}/api/household/invite`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: alder.ownerCookie,
            "cf-connecting-ip": "203.0.113.77",
          },
          body: JSON.stringify({ email: "slow@example.com" }),
        }),
        { ...env, ...SETTINGS } as never,
        ctx,
      );
      // The response is complete and the email has not gone out.
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      await vi.waitFor(() => expect(started).toBe(1));
      expect(plunk.calls).toHaveLength(0);
      release();
      await waitOnExecutionContext(ctx);
      expect(plunk.calls.map((c) => c.payload.to)).toEqual(["slow@example.com"]);
    } finally {
      release();
      globalThis.fetch = open;
    }
  });

  test("whatever happens to the email, the answer is the same", async () => {
    const alder = await makeHousehold(ALDER);
    const answers: string[] = [];
    for (const [n, extra] of [
      [0, {}],
      [1, { EMAIL_SENDING: "off" }],
      [2, { APP_URL: "" }],
      [3, { PLUNK_API_KEY: "" }],
    ] as const) {
      answers.push(
        await wire(
          await post("/invite", alder.ownerCookie, { email: `try${n}@example.com` }, extra),
        ),
      );
    }
    plunk.mode = 500;
    answers.push(
      await wire(await post("/invite", alder.ownerCookie, { email: "try4@example.com" })),
    );
    plunk.mode = "throw";
    answers.push(
      await wire(await post("/invite", alder.ownerCookie, { email: "try5@example.com" })),
    );
    expect(new Set(answers).size, answers.join("\n")).toBe(1);
    expect((await listing(alder.ownerCookie)).invitations).toHaveLength(6);
  });

  test("a member's invitation never resets anyone's sign-in code allowance", async () => {
    const alder = await makeHousehold(ALDER);
    const rows = async () =>
      count('SELECT COUNT(*) AS n FROM "code_request" WHERE "email" = ?1', "late@example.com");
    await env.DB.prepare('INSERT INTO "code_request" ("email", "requested_at") VALUES (?1, ?2)')
      .bind("late@example.com", Date.now() - 1000)
      .run();
    expect(await rows()).toBe(1);
    expect((await post("/invite", alder.ownerCookie, { email: "late@example.com" })).status).toBe(
      200,
    );
    expect(await rows()).toBe(1);
    // And not for a known address either.
    await addMember(alder, SECOND);
    await env.DB.prepare('INSERT INTO "code_request" ("email", "requested_at") VALUES (?1, ?2)')
      .bind(SECOND, Date.now() - 1000)
      .run();
    await post("/invite", alder.ownerCookie, { email: SECOND });
    expect(await count('SELECT COUNT(*) AS n FROM "code_request" WHERE "email" = ?1', SECOND)).toBe(
      1,
    );
  });
});

// ---- the per-address limit on the EMAIL ----------------------------------------------------------

describe("the email to one outside address is limited, the invitation is not", () => {
  const TARGET = "popular@example.com";
  /** Invites the address and cancels the invitation at once, so the next one is not void. */
  async function inviteAndCancel(home: Home, address: string, extra: Record<string, unknown> = {}) {
    const res = await post("/invite", home.ownerCookie, { email: address }, extra);
    const { invitations } = await listing(home.ownerCookie);
    const mine = invitations.find((i) => i.email === address.toLowerCase());
    if (mine !== undefined) {
      await post("/invite/cancel", home.ownerCookie, { id: mine.id });
    }
    return res;
  }
  /** A member-made row for the address made `ago` ms ago, cancelled (so it holds no place). */
  async function seedRow(
    address: string,
    household: string,
    ago: number,
    invitedBy: string | null,
  ) {
    await env.DB.prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at",
                             "used_at","cancelled_at","void") VALUES (?1,?2,?3,'member',?4,?5,?6,NULL,?5,0)`,
    )
      .bind(crypto.randomUUID(), address, household, invitedBy, Date.now() - ago, Date.now() + HOUR)
      .run();
  }

  test("the first two in 24 hours are emailed, the third and later are not; every answer is identical and every row is made", async () => {
    const alder = await makeHousehold(ALDER);
    const birch = await makeHousehold(BIRCH);
    plunk.calls.length = 0;
    const answers: string[] = [];
    // Two households count together: the address is the deployment's, not the household's.
    answers.push(await wire(await inviteAndCancel(alder, TARGET)));
    answers.push(await wire(await inviteAndCancel(birch, TARGET)));
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([TARGET, TARGET]);
    answers.push(await wire(await inviteAndCancel(alder, TARGET)));
    answers.push(await wire(await inviteAndCancel(birch, TARGET.toUpperCase())));
    expect(plunk.calls).toHaveLength(2);
    expect(new Set(answers).size, answers.join("\n")).toBe(1);
    expect(JSON.parse(answers[0] as string)).toMatchObject({ status: 200, body: '{"ok":true}' });
    // The rows were all made (cancelled by the helper), the limit is only on the email.
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM "invite" WHERE "email" = ?1 AND "invited_by" IS NOT NULL',
        TARGET,
      ),
    ).toBe(4);
    // Logged like the other outcomes, with the household and no address.
    const limited = logged.filter((l) => l.includes('"outcome":"address-limit"'));
    expect(limited).toHaveLength(2);
    for (const line of limited) {
      expect(JSON.parse(line)).toMatchObject({ event: "invitation.email" });
      expect(line).not.toContain("example.com");
    }
  });

  test("a later invitation that stays pending is answered the same as an emailed one", async () => {
    const alder = await makeHousehold(ALDER);
    await seedRow(TARGET, alder.id, HOUR, "someone");
    await seedRow(TARGET, alder.id, 2 * HOUR, "someone");
    plunk.calls.length = 0;
    const limited = await wire(await post("/invite", alder.ownerCookie, { email: TARGET }));
    const fresh = await wire(
      await post("/invite", alder.ownerCookie, { email: "fresh@example.com" }),
    );
    expect(limited).toBe(fresh);
    expect(plunk.calls.map((c) => c.payload.to)).toEqual(["fresh@example.com"]);
    expect((await listing(alder.ownerCookie)).invitations.map((i) => i.email).sort()).toEqual([
      "fresh@example.com",
      TARGET,
    ]);
  });

  test("rows older than 24 hours, the operator's rows and other addresses do not count", async () => {
    const alder = await makeHousehold(ALDER);
    await seedRow(TARGET, alder.id, 25 * HOUR, "someone");
    await seedRow(TARGET, alder.id, 26 * HOUR, "someone");
    await seedRow(TARGET, alder.id, HOUR, null);
    await seedRow(TARGET, alder.id, 2 * HOUR, null);
    await seedRow("other@example.com", alder.id, HOUR, "someone");
    await seedRow("other@example.com", alder.id, 2 * HOUR, "someone");
    plunk.calls.length = 0;
    await post("/invite", alder.ownerCookie, { email: TARGET });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual([TARGET]);
  });

  test("the operator's invitation is neither limited by it nor counted by it", async () => {
    const empty = await createHousehold(env.DB, "Empty Family", ["first@example.com"], "");
    if (empty.outcome !== "created") throw new Error(empty.outcome);
    const alder = await makeHousehold(ALDER);
    await seedRow("busy@example.com", alder.id, HOUR, "someone");
    await seedRow("busy@example.com", alder.id, 2 * HOUR, "someone");
    await seedRow("busy@example.com", alder.id, 3 * HOUR, "someone");
    plunk.calls.length = 0;
    const res = await admin(
      `/invite?household=${empty.id}`,
      { email: "busy@example.com" },
      { env: SETTINGS },
    );
    expect(await res.json()).toMatchObject({ usable: true, emailed: true });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual(["busy@example.com"]);
    // Operator-made rows for an address do not count toward a member's invitation to it.
    plunk.calls.length = 0;
    await seedRow("counted@example.com", alder.id, HOUR, null);
    await seedRow("counted@example.com", alder.id, 2 * HOUR, null);
    await seedRow("counted@example.com", alder.id, 3 * HOUR, null);
    await post("/invite", alder.ownerCookie, { email: "counted@example.com" });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual(["counted@example.com"]);
  });

  test("emailInvitation counts case-insensitively, and returns address-limit only for a member-made call", async () => {
    const alder = await makeHousehold(ALDER);
    await seedRow("Mixed.Case@Example.com", alder.id, HOUR, "someone");
    await seedRow("MIXED.CASE@EXAMPLE.COM", alder.id, 2 * HOUR, "someone");
    await seedRow("mixed.case@example.com", alder.id, 3 * HOUR, "someone");
    const invite = {
      address: "mixed.case@example.com",
      householdName: ALDER.name,
      inviterAddress: ALDER.owner,
    };
    plunk.calls.length = 0;
    const env2 = { ...env, ...SETTINGS };
    expect(await emailInvitation(env2, alder.id, invite, undefined, { db: env.DB })).toBe(
      "address-limit",
    );
    expect(plunk.calls).toHaveLength(0);
    // Without the member-made marker (the operator's calls) the limit is never looked at.
    expect(await emailInvitation(env2, alder.id, { ...invite, inviterAddress: null })).toBe("sent");
    expect(plunk.calls).toHaveLength(1);
  });
});

// ---- limits --------------------------------------------------------------------------------------

describe("limits", () => {
  test("the household fills up (members and pending count together) and the answer is `limit`", async () => {
    const alder = await makeHousehold(ALDER);
    const birch = await makeHousehold(BIRCH);
    await addMember(birch, OUTSIDER);
    // One member: members plus pending invitations may not reach the cap.
    const room = MAX_MEMBERS_PER_HOUSEHOLD - 1;
    for (let n = 0; n < room; n++) {
      const res = await post("/invite", alder.ownerCookie, { email: `fill${n}@example.com` });
      expect(res.status, `invitation ${n + 1}`).toBe(200);
    }
    const unknown = await wire(
      await post("/invite", alder.ownerCookie, { email: "over@example.com" }),
    );
    const known = await wire(await post("/invite", alder.ownerCookie, { email: OUTSIDER }));
    const owner = await wire(await post("/invite", alder.ownerCookie, { email: ALDER.owner }));
    expect(JSON.parse(unknown)).toMatchObject({ status: 409, body: '{"error":"limit"}' });
    // At the limit a known address answers exactly as an unknown one: the limit cannot depend on it.
    expect(known).toBe(unknown);
    expect(owner).toBe(unknown);
    expect((await listing(alder.ownerCookie)).invitations).toHaveLength(room);
  });

  test("the daily limit counts cancelled invitations too; the 11th in a day is `limit`", async () => {
    const alder = await makeHousehold(ALDER);
    const birch = await makeHousehold(BIRCH);
    await addMember(birch, OUTSIDER);
    for (let n = 0; n < MAX_INVITES_PER_HOUSEHOLD_PER_DAY; n++) {
      expect(
        (await post("/invite", alder.ownerCookie, { email: `day${n}@example.com` })).status,
      ).toBe(200);
      const { invitations } = await listing(alder.ownerCookie);
      const cancelled = await post("/invite/cancel", alder.ownerCookie, { id: invitations[0]?.id });
      expect(cancelled.status).toBe(200);
    }
    expect((await listing(alder.ownerCookie)).invitations).toEqual([]);
    const unknown = await wire(
      await post("/invite", alder.ownerCookie, { email: "eleventh@example.com" }),
    );
    const known = await wire(await post("/invite", alder.ownerCookie, { email: OUTSIDER }));
    expect(JSON.parse(unknown)).toMatchObject({ status: 409, body: '{"error":"limit"}' });
    expect(known).toBe(unknown);
  });
});

// ---- cancel --------------------------------------------------------------------------------------

describe("cancel", () => {
  test("another household's id, an unknown id and a used or cancelled one answer the same, and change nothing", async () => {
    const alder = await makeHousehold(ALDER);
    const birch = await makeHousehold(BIRCH);
    await post("/invite", birch.ownerCookie, { email: "birch-guest@example.com" });
    const theirs = (await listing(birch.ownerCookie)).invitations[0]?.id as string;
    // One of Alder's own that is used (the person signed in) and one that is cancelled.
    await post("/invite", alder.ownerCookie, { email: "joined@example.com" });
    const usedId = (await listing(alder.ownerCookie)).invitations[0]?.id as string;
    await becomeMemberWith("joined@example.com", SETTINGS);
    await post("/invite", alder.ownerCookie, { email: "withdrawn@example.com" });
    const withdrawnId = (await listing(alder.ownerCookie)).invitations[0]?.id as string;
    expect((await post("/invite/cancel", alder.ownerCookie, { id: withdrawnId })).status).toBe(200);

    const before = await inviteRows(birch.id);
    const alderBefore = await inviteRows(alder.id);
    const answers: string[] = [];
    for (const id of [theirs, "no-such-invitation", usedId, withdrawnId, "", "x".repeat(99)]) {
      answers.push(await wire(await post("/invite/cancel", alder.ownerCookie, { id })));
    }
    expect(new Set(answers).size, answers.join("\n")).toBe(1);
    expect(JSON.parse(answers[0] as string)).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(await inviteRows(birch.id)).toEqual(before);
    expect(await inviteRows(alder.id)).toEqual(alderBefore);
    // Birch can still see its invitation, pending.
    expect((await listing(birch.ownerCookie)).invitations.map((i) => i.id)).toEqual([theirs]);
  });

  test("any member may cancel one of their household's invitations, and it can no longer be used", async () => {
    const alder = await makeHousehold(ALDER);
    const secondCookie = await addMember(alder, SECOND);
    await post("/invite", alder.ownerCookie, { email: "guest@example.com" });
    const id = (await listing(secondCookie)).invitations[0]?.id as string;
    expect((await post("/invite/cancel", secondCookie, { id })).status).toBe(200);
    expect((await listing(alder.ownerCookie)).invitations).toEqual([]);
    // Cancelling twice is harmless.
    expect((await post("/invite/cancel", secondCookie, { id })).status).toBe(200);
    // The cancelled invitation cannot be used: no code, no session.
    const stranger = await admin(
      "/sign-in-code",
      { email: "guest@example.com" },
      { env: SETTINGS },
    );
    expect(stranger.status).toBe(403);
  });

  test("a body without a usable id is a 400", async () => {
    const alder = await makeHousehold(ALDER);
    for (const body of [{}, { id: 4 }, { id: null }, { id: "y".repeat(101) }]) {
      expect((await post("/invite/cancel", alder.ownerCookie, body)).status).toBe(400);
    }
  });
});

// ---- who may remove and rename --------------------------------------------------------------------

describe("owner only", () => {
  test("a member cannot remove or rename: 403, nothing changed; the owner can", async () => {
    const alder = await makeHousehold(ALDER);
    const secondCookie = await addMember(alder, SECOND);
    await addMember(alder, "third@example.com");

    const removeAttempt = await post("/member/remove", secondCookie, {
      email: "third@example.com",
    });
    expect(removeAttempt.status).toBe(403);
    expect(await removeAttempt.json()).toEqual({ error: "forbidden" });
    const renameAttempt = await post("/rename", secondCookie, { name: "Hijacked" });
    expect(renameAttempt.status).toBe(403);
    expect(await renameAttempt.json()).toEqual({ error: "forbidden" });
    // A member cannot remove themselves or the owner by the same route either.
    expect((await post("/member/remove", secondCookie, { email: SECOND })).status).toBe(403);
    expect((await post("/member/remove", secondCookie, { email: ALDER.owner })).status).toBe(403);
    const unchanged = await listing(alder.ownerCookie);
    expect(unchanged.name).toBe(ALDER.name);
    expect(unchanged.members).toHaveLength(3);

    const renamed = await post("/rename", alder.ownerCookie, { name: "  Alder   Home " });
    expect(renamed.status).toBe(200);
    expect((await listing(alder.ownerCookie)).name).toBe("Alder Home");
    // The session answer carries the new name too.
    const session = await call("/api/session", { cookie: secondCookie, env: SETTINGS });
    expect(await session.json()).toMatchObject({ householdName: "Alder Home" });

    const removed = await post("/member/remove", alder.ownerCookie, { email: "Third@Example.com" });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });
    expect((await listing(alder.ownerCookie)).members.map((m) => m.email)).toEqual([
      ALDER.owner,
      SECOND,
    ]);
  });

  test("the owner cannot be removed, by anyone, themselves included", async () => {
    const alder = await makeHousehold(ALDER);
    const secondCookie = await addMember(alder, SECOND);
    const self = await post("/member/remove", alder.ownerCookie, { email: ALDER.owner });
    expect(self.status).toBe(409);
    expect(await self.json()).toEqual({ error: "is-owner" });
    expect((await post("/member/remove", secondCookie, { email: ALDER.owner })).status).toBe(403);
    expect((await listing(alder.ownerCookie)).members.map((m) => m.role)).toEqual([
      "owner",
      "member",
    ]);
    expect((await call("/api/session", { cookie: alder.ownerCookie, env: SETTINGS })).status).toBe(
      200,
    );
  });

  test("an address that is not in the household, or is in another one, is not found and nothing changes", async () => {
    const alder = await makeHousehold(ALDER);
    const birch = await makeHousehold(BIRCH);
    const outsiderCookie = await addMember(birch, OUTSIDER);
    for (const email of ["nobody@example.com", OUTSIDER, BIRCH.owner]) {
      const res = await post("/member/remove", alder.ownerCookie, { email });
      expect(res.status, email).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
    expect((await listing(birch.ownerCookie)).members).toHaveLength(2);
    expect((await call("/api/session", { cookie: outsiderCookie, env: SETTINGS })).status).toBe(
      200,
    );
  });

  test("rename: the same wording rule as the operator's create; bad names are 400 and change nothing", async () => {
    const alder = await makeHousehold(ALDER);
    for (const name of ["", "   ", "<b>x</b>", "a".repeat(41), "https://x.example", 7, null]) {
      const res = await post("/rename", alder.ownerCookie, { name });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_name" });
    }
    const created = await admin(
      "/household/create",
      { name: "<b>x</b>", emails: ["whoever@example.com"] },
      { env: SETTINGS },
    );
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual({ error: "invalid_name" });
    expect((await listing(alder.ownerCookie)).name).toBe(ALDER.name);
  });
});

// ---- after a removal -------------------------------------------------------------------------------

describe("after a removal", () => {
  test("the removed person is locked out everywhere and the owner's list no longer shows them", async () => {
    const alder = await makeHousehold(ALDER);
    const secondCookie = await addMember(alder, SECOND);
    const keyReply = await admin("/connector-key/create", { email: SECOND }, { env: SETTINGS });
    const { key } = (await keyReply.json()) as { key: string };
    expect(await holder(key)).not.toBeNull();
    // A sign-in code waits for them.
    await requestCode(SECOND, { env: SETTINGS });
    const code = plunk.lastCode();
    expect((await call("/api/session", { cookie: secondCookie, env: SETTINGS })).status).toBe(200);

    expect((await post("/member/remove", alder.ownerCookie, { email: SECOND })).status).toBe(200);

    expect((await call("/api/session", { cookie: secondCookie, env: SETTINGS })).status).toBe(401);
    const sync = await call("/api/sync", {
      cookie: secondCookie,
      env: SETTINGS,
      body: syncRequest("x", { householdId: alder.id }),
    });
    expect(sync.status).toBe(401);
    expect(await holder(key)).toBeNull();
    const reuse = await submitCode(SECOND, code, { env: SETTINGS });
    expect(reuse.status).toBe(400);
    expect(reuse.headers.getSetCookie()).toEqual([]);
    expect(await count('SELECT COUNT(*) AS n FROM "user" WHERE lower("email") = ?1', SECOND)).toBe(
      0,
    );
    expect(
      await count('SELECT COUNT(*) AS n FROM "connector_key" WHERE "email" = ?1', SECOND),
    ).toBe(0);
    const { members } = await listing(alder.ownerCookie);
    expect(members.map((m) => m.email)).toEqual([ALDER.owner]);
    // Removing someone is not a way to invite them back: they need a fresh invitation.
    expect((await admin("/sign-in-code", { email: SECOND }, { env: SETTINGS })).status).toBe(403);
  });

  test("the invitations a removed member sent are cancelled", async () => {
    const alder = await makeHousehold(ALDER);
    const secondCookie = await addMember(alder, SECOND);
    await post("/invite", secondCookie, { email: "theirs@example.com" });
    expect((await listing(alder.ownerCookie)).invitations).toHaveLength(1);
    await post("/member/remove", alder.ownerCookie, { email: SECOND });
    expect((await listing(alder.ownerCookie)).invitations).toEqual([]);
  });
});

// ---- a recent sign-in -------------------------------------------------------------------------------

describe("removing needs a session created within 24 hours", () => {
  test("25 hours old: `confirm` and nobody is removed; 23 hours old: removed", async () => {
    const alder = await makeHousehold(ALDER);
    await addMember(alder, SECOND);
    await ageSession(ALDER.owner, Date.now() - 25 * HOUR);
    const old = await post("/member/remove", alder.ownerCookie, { email: SECOND });
    expect(old.status).toBe(403);
    expect(await old.json()).toEqual({ error: "confirm" });
    expect((await listing(alder.ownerCookie)).members).toHaveLength(2);
    expect(await count('SELECT COUNT(*) AS n FROM "user" WHERE lower("email") = ?1', SECOND)).toBe(
      1,
    );

    await ageSession(ALDER.owner, Date.now() - 23 * HOUR);
    const recent = await post("/member/remove", alder.ownerCookie, { email: SECOND });
    expect(recent.status).toBe(200);
    expect((await listing(alder.ownerCookie)).members).toHaveLength(1);
  });

  test("only createdAt counts: an old session used a moment ago is still old", async () => {
    const alder = await makeHousehold(ALDER);
    await addMember(alder, SECOND);
    await ageSession(ALDER.owner, Date.now() - 25 * HOUR, Date.now());
    await env.DB.prepare('UPDATE "session" SET "expiresAt" = ?1')
      .bind(new Date(Date.now() + 100 * 24 * HOUR).toISOString())
      .run();
    // It was used just now (and may even be renewed by this very call): the answer is still `confirm`.
    const res = await post("/member/remove", alder.ownerCookie, { email: SECOND });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "confirm" });
    expect(FRESH_SESSION_MS).toBe(24 * HOUR);
    expect((await listing(alder.ownerCookie)).members).toHaveLength(2);
  });

  test("a member is refused before the age matters, and an unknown address does not reveal itself to an old session", async () => {
    const alder = await makeHousehold(ALDER);
    await ageSession(ALDER.owner, Date.now() - 48 * HOUR);
    const a = await wire(
      await post("/member/remove", alder.ownerCookie, { email: "nobody@example.com" }),
    );
    const b = await wire(await post("/member/remove", alder.ownerCookie, { email: ALDER.owner }));
    expect(a).toBe(b);
    expect(JSON.parse(a)).toMatchObject({ status: 403, body: '{"error":"confirm"}' });
  });

  test("a fresh sign-in in place makes a session that may remove, and the old one still does not", async () => {
    const alder = await makeHousehold(ALDER);
    await addMember(alder, SECOND);
    await ageSession(ALDER.owner, Date.now() - 30 * HOUR);
    const oldCookie = alder.ownerCookie;
    expect((await post("/member/remove", oldCookie, { email: SECOND })).status).toBe(403);
    const newCookie = await becomeMemberWith(ALDER.owner, SETTINGS);
    // Signing in again leaves the same person in the same household, and the session answer says so.
    expect((await listing(newCookie)).id).toBe(alder.id);
    const answer = await call("/api/session", { cookie: newCookie, env: SETTINGS });
    expect(await answer.json()).toMatchObject({ householdId: alder.id, email: ALDER.owner });
    expect((await call("/api/session", { cookie: oldCookie, env: SETTINGS })).status).toBe(200);
    expect((await post("/member/remove", oldCookie, { email: SECOND })).status).toBe(403);
    expect((await post("/member/remove", newCookie, { email: SECOND })).status).toBe(200);
  });
});

// ---- the operator's invite -------------------------------------------------------------------------

describe("the operator's invite", () => {
  test("into a household with members: 409, nothing written, nothing sent", async () => {
    const alder = await makeHousehold(ALDER);
    plunk.calls.length = 0;
    const rowsBefore = await inviteRows(alder.id);
    const res = await admin(
      `/invite?household=${alder.id}`,
      { email: "guest@example.com" },
      { env: SETTINGS },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "has_members" });
    expect(await inviteRows(alder.id)).toEqual(rowsBefore);
    expect(plunk.calls).toHaveLength(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM "invite" WHERE "email" = ?1', "guest@example.com"),
    ).toBe(0);
  });

  test("into a household with none, an address that is a member of ANOTHER household is void: nothing is emailed", async () => {
    const birch = await makeHousehold(BIRCH);
    await addMember(birch, OUTSIDER);
    const empty = await createHousehold(env.DB, "Empty Family", ["first@example.com"], "");
    if (empty.outcome !== "created") throw new Error(empty.outcome);
    plunk.calls.length = 0;
    const res = await admin(
      `/invite?household=${empty.id}`,
      { email: OUTSIDER },
      { env: SETTINGS },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ usable: false, emailed: false, reason: "void" });
    expect(plunk.calls).toHaveLength(0);
    // The row exists but is void: it can never be used, and the member stays where they were.
    expect(
      await count(
        'SELECT "void" AS n FROM "invite" WHERE "household_id" = ?1 AND "email" = ?2',
        empty.id,
        OUTSIDER,
      ),
    ).toBe(1);
  });

  test("into a household with none: it works, emails, and gives a fresh code allowance", async () => {
    // An owner invited who never signed in: the household has no members yet.
    const made = await createHousehold(env.DB, "Empty Family", ["first@example.com"], "");
    if (made.outcome !== "created") throw new Error(made.outcome);
    await env.DB.prepare('INSERT INTO "code_request" ("email", "requested_at") VALUES (?1, ?2)')
      .bind("replacement@example.com", Date.now() - 1000)
      .run();
    plunk.calls.length = 0;
    const res = await admin(
      `/invite?household=${made.id}`,
      { email: "replacement@example.com" },
      { env: SETTINGS },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ usable: true, emailed: true });
    expect(plunk.calls.map((c) => c.payload.to)).toEqual(["replacement@example.com"]);
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM "code_request" WHERE "email" = ?1',
        "replacement@example.com",
      ),
    ).toBe(0);
  });
});

// ---- logs ------------------------------------------------------------------------------------------

describe("logs", () => {
  test("one line per call, with exactly these fields, and never an address or a name", async () => {
    const alder = await makeHousehold(ALDER);
    const birch = await makeHousehold(BIRCH);
    await addMember(birch, OUTSIDER);
    logged.length = 0;

    await read(alder.ownerCookie);
    await post("/invite", alder.ownerCookie, { email: "logme@example.com" });
    await post("/invite", alder.ownerCookie, { email: OUTSIDER });
    await post("/invite", alder.ownerCookie, { email: "bad address" });
    const id = (await listing(alder.ownerCookie)).invitations[0]?.id as string;
    logged.length = 0;
    await post("/invite/cancel", alder.ownerCookie, { id });
    await post("/rename", alder.ownerCookie, { name: "Logged Home" });
    await post("/rename", alder.ownerCookie, { name: "<>" });
    await addMember(alder, SECOND);
    await post("/member/remove", alder.ownerCookie, { email: SECOND });
    await post("/member/remove", alder.ownerCookie, { email: ALDER.owner });
    await ageSession(ALDER.owner, Date.now() - 48 * HOUR);
    await post("/member/remove", alder.ownerCookie, { email: "x@example.com" });

    const lines = logged
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter(
        (l): l is Record<string, unknown> => l !== null && String(l.event).startsWith("household."),
      );
    const shapes = lines.map(({ event, outcome, ...rest }) => [
      event,
      outcome,
      Object.keys(rest).sort(),
    ]);
    expect(shapes).toEqual([
      ["household.cancel", "ok", ["cancelled", "household"]],
      ["household.rename", "renamed", ["household"]],
      ["household.rename", "invalid-name", ["household"]],
      ["household.remove", "removed", ["household", "removed"]],
      ["household.remove", "is-owner", ["household", "removed"]],
      ["household.remove", "confirm", ["household"]],
    ]);
    for (const line of lines) expect(line.household).toBe(alder.id);

    // The same for the lines the earlier calls wrote.
    logged.length = 0;
    await read(alder.ownerCookie);
    await post("/invite", alder.ownerCookie, { email: "again@example.com" });
    await post("/invite", alder.ownerCookie, { email: OUTSIDER });
    await post("/invite", alder.ownerCookie, { email: "bad address" });
    const kinds = logged
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .map((l) => [l.event, l.outcome]);
    expect(kinds).toEqual([
      ["household.read", "ok"],
      ["household.invite", "invited"],
      ["invitation.email", "sent"],
      ["household.invite", "invited"],
      ["invitation.email", "void"],
      ["household.invite", "invalid-address"],
    ]);

    // Nothing at all that was logged names an address or a household.
    const everything = logged.join("\n");
    expect(everything).not.toContain("@");
    for (const name of [ALDER.name, BIRCH.name, "Alder Home", "Logged Home"]) {
      expect(everything).not.toContain(name);
    }
  });

  test("every new route's log, from a whole session of use, is free of addresses and names", async () => {
    const alder = await makeHousehold(ALDER);
    const secondCookie = await addMember(alder, SECOND);
    logged.length = 0;
    await read(alder.ownerCookie);
    await read(secondCookie);
    await post("/invite", alder.ownerCookie, { email: "scan@example.com" });
    await post("/invite", secondCookie, { email: "scan2@example.com" });
    await post("/invite/cancel", secondCookie, { id: "nope" });
    await post("/rename", secondCookie, { name: "Nope" });
    await post("/rename", alder.ownerCookie, { name: "Scanned Home" });
    await post("/member/remove", alder.ownerCookie, { email: SECOND });
    expect(logged.length).toBeGreaterThan(5);
    const everything = logged.join("\n");
    expect(everything).not.toContain("@");
    for (const name of [ALDER.name, "Scanned Home"]) expect(everything).not.toContain(name);
  });
});
