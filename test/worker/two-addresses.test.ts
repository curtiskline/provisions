// One deployment can answer on two addresses at once (a custom domain and its workers.dev address,
// during a move; `keepWorkersDev`). Each address is its own origin: Better Auth, the cross-site
// guard and the cookies all follow the address a request arrived on, so both work together and
// neither needs to be told the other exists.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { SyncOk, SyncResponse } from "../../shared/protocol.ts";
import { op } from "../shared/op-helpers.ts";
import {
  call,
  installFakePlunk,
  makeReady,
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

const NEW = "https://list.example.com";
const OLD = "https://provisions.example-account.workers.dev";
const ME = "test@example.com";
const settings = { ALLOWED_EMAILS: ME };

async function signInAt(base: string) {
  await requestCode(ME, { base, env: settings });
  const res = await submitCode(ME, plunk.lastCode(), { base, env: settings });
  expect(res.status).toBe(200);
  const cookies = res.headers.getSetCookie();
  return { cookies, header: cookies.map((c) => c.split(";")[0]).join("; ") };
}

describe("two addresses at once", () => {
  test("a person can be signed in on both, and the cookie belongs to the address it was set on", async () => {
    const onNew = await signInAt(NEW);
    const onOld = await signInAt(OLD);
    // Host-only and Secure: no Domain attribute, so a browser keeps the two addresses apart.
    for (const cookie of [...onNew.cookies, ...onOld.cookies]) {
      expect(cookie).toMatch(/^__Secure-better-auth\.session_token=/);
      expect(cookie).toContain("Secure");
      expect(cookie).not.toMatch(/;\s*Domain=/i);
    }
    expect(
      (await call("/api/session", { base: NEW, cookie: onNew.header, env: settings })).status,
    ).toBe(200);
    expect(
      (await call("/api/session", { base: OLD, cookie: onOld.header, env: settings })).status,
    ).toBe(200);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM "session"').first<{ n: number }>())?.n,
    ).toBe(2);
    // Signing out of one leaves the other.
    const out = await call("/api/auth/sign-out", {
      base: NEW,
      body: {},
      cookie: onNew.header,
      env: settings,
    });
    expect(out.status).toBe(200);
    expect(
      (await call("/api/session", { base: NEW, cookie: onNew.header, env: settings })).status,
    ).toBe(401);
    expect(
      (await call("/api/session", { base: OLD, cookie: onOld.header, env: settings })).status,
    ).toBe(200);
  });

  test("each address accepts only its own Origin on a state-changing request", async () => {
    const onNew = await signInAt(NEW);
    const body = syncRequest("e");
    const wrong = await call("/api/sync", {
      base: NEW,
      origin: OLD,
      body,
      cookie: onNew.header,
      env: settings,
    });
    expect(wrong.status).toBe(403);
    const right = await call("/api/sync", {
      base: NEW,
      origin: NEW,
      body,
      cookie: onNew.header,
      env: settings,
    });
    expect(right.status).not.toBe(403);
  });

  test("a change made through one address is read through the other (one household behind both)", async () => {
    const onNew = await signInAt(NEW);
    const onOld = await signInAt(OLD);
    const epoch = await makeReady(theHousehold());
    const push = await call("/api/sync", {
      base: OLD,
      cookie: onOld.header,
      env: settings,
      body: syncRequest(epoch, {
        operations: [op.addTyped("device-old", Date.now(), "add-1", "item-1", "Oat milk")],
      }),
    });
    expect(push.status).toBe(200);
    const pull = await call("/api/sync", {
      base: NEW,
      cookie: onNew.header,
      env: settings,
      body: syncRequest(epoch, { deviceId: "device-new", cursor: 0 }),
    });
    const answer = (await pull.json()) as SyncResponse;
    expect(answer.kind).toBe("ok");
    const rows = JSON.stringify((answer as SyncOk).rows);
    expect(rows).toContain("Oat milk");
  });
});
