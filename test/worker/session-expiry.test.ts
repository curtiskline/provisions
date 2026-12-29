// Sign-in records that have run out are deleted when a code is requested for an address that may sign
// in (worker/code-limit.ts), the same moment old code_request rows go. The privacy page says so.

import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { createHousehold, inviteAsOperator } from "../../worker/households.ts";
import { becomeMemberWith } from "./admin-helpers.ts";
import { call, installFakePlunk, requestCode, resetDatabase } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();

const NO_LIST = { ALLOWED_EMAILS: "" };
const OWNER = "alder-owner@example.com";
const INVITED = "alder-guest@example.com";
const STRANGER = "stranger@example.com";
const DAY = 24 * 60 * 60 * 1000;

const sessions = async () =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM "session"').first<{ n: number }>())?.n;
const codeRows = async () =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM "code_request"').first<{ n: number }>())?.n;
const ask = (email: string) => requestCode(email, { env: NO_LIST });
const status = (cookie: string) => call("/api/session", { cookie, env: NO_LIST });

/** A household whose owner is signed in, with one invitation pending. Returns the owner's cookie. */
async function world() {
  const made = await createHousehold(env.DB, "Alder Family", [OWNER], "");
  if (made.outcome !== "created") throw new Error(made.outcome);
  const cookie = await becomeMemberWith(OWNER, NO_LIST);
  expect((await inviteAsOperator(env.DB, made.id, INVITED)).outcome).toBe("invited");
  return cookie;
}

const expireSessions = () =>
  env.DB.prepare('UPDATE "session" SET "expiresAt" = ?')
    .bind(new Date(Date.now() - DAY).toISOString())
    .run();

describe("sign-in records that have run out", () => {
  test("a live session survives a code request and still signs in", async () => {
    const cookie = await world();
    expect(await sessions()).toBe(1);
    await ask(OWNER);
    await ask(INVITED);
    expect(await sessions()).toBe(1);
    expect((await status(cookie)).status).toBe(200);
  });

  test("the stored expiry is ISO text, which the comparison relies on", async () => {
    await world();
    const row = await env.DB.prepare(
      'SELECT typeof("expiresAt") AS kind, "expiresAt" AS at FROM "session"',
    ).first<{ kind: string; at: string }>();
    expect(row?.kind).toBe("text");
    expect(row?.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });

  test("an expired one is gone after the next code request for a member", async () => {
    await world();
    await expireSessions();
    expect(await sessions()).toBe(1);
    await ask(OWNER);
    expect(await sessions()).toBe(0);
  });

  test("an expired one is gone after the next code request for an invited address", async () => {
    await world();
    await expireSessions();
    await ask(INVITED);
    expect(await sessions()).toBe(0);
  });

  test("only the expired one goes when a live one is there too", async () => {
    const cookie = await world();
    await env.DB.prepare(
      `INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","userId")
       SELECT 'old','${new Date(Date.now() - DAY).toISOString()}','old-token',
              "createdAt","updatedAt","userId" FROM "session"`,
    ).run();
    expect(await sessions()).toBe(2);
    await ask(OWNER);
    expect(await sessions()).toBe(1);
    expect((await status(cookie)).status).toBe(200);
  });

  test("a code request for an unknown address changes nothing", async () => {
    await world();
    await expireSessions();
    const before = await codeRows();
    plunk.calls = [];
    expect((await ask(STRANGER)).status).toBe(200);
    expect(plunk.calls).toHaveLength(0);
    expect(await codeRows()).toBe(before);
    expect(await sessions()).toBe(1);
  });
});
