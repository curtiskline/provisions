// worker/access.ts: the Access token check, with locally signed tokens and an injected key lookup.
import { describe, expect, test } from "vitest";
import { verifyAccessToken } from "../../worker/access.ts";
import {
  AUDIENCE,
  accessToken,
  KEYS,
  keyLookup,
  newKeyPair,
  OPERATOR,
  TEAM_DOMAIN,
} from "./access-helpers.ts";

const settings = { teamDomain: TEAM_DOMAIN, audience: AUDIENCE };
const verify = (token: string, getKey = keyLookup()) => verifyAccessToken(token, settings, getKey);
const now = () => Math.floor(Date.now() / 1000);

describe("verifyAccessToken", () => {
  test("accepts a good token and returns the address trimmed and lower-cased", async () => {
    expect(await verify(await accessToken())).toEqual({ ok: true, email: OPERATOR });
    const messy = await accessToken({ claims: { email: "  Operator@Example.COM " } });
    expect(await verify(messy)).toEqual({ ok: true, email: "operator@example.com" });
  });

  test.each([
    [
      "wrong audience",
      () => accessToken({ audience: "another-app" }),
      "ERR_JWT_CLAIM_VALIDATION_FAILED",
    ],
    [
      "wrong issuer",
      () => accessToken({ issuer: "https://other.cloudflareaccess.com" }),
      "ERR_JWT_CLAIM_VALIDATION_FAILED",
    ],
    [
      "issuer with trailing slash",
      () => accessToken({ issuer: `${TEAM_DOMAIN}/` }),
      "ERR_JWT_CLAIM_VALIDATION_FAILED",
    ],
    [
      "expired",
      () => accessToken({ issuedAt: now() - 7200, expiresAt: now() - 3600 }),
      "ERR_JWT_EXPIRED",
    ],
    [
      "not yet valid",
      () => accessToken({ notBefore: now() + 600 }),
      "ERR_JWT_CLAIM_VALIDATION_FAILED",
    ],
    ["no email", () => accessToken({ claims: { email: undefined } }), "no_email"],
    ["numeric email", () => accessToken({ claims: { email: 5 } }), "no_email"],
    ["blank email", () => accessToken({ claims: { email: "  " } }), "no_email"],
  ])("refuses %s", async (_name, make, reason) => {
    const result = await verify(await make());
    expect(result).toEqual({ ok: false, reason });
  });

  test("tolerates a few seconds of clock difference but not a minute", async () => {
    expect((await verify(await accessToken({ expiresAt: now() - 10 }))).ok).toBe(true);
    expect((await verify(await accessToken({ expiresAt: now() - 90 }))).ok).toBe(false);
  });

  test("refuses a token signed by another key", async () => {
    const other = await newKeyPair();
    const result = await verify(await accessToken({ pair: other }));
    expect(result).toEqual({ ok: false, reason: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" });
  });

  test("refuses other algorithms, whatever the key", async () => {
    const es = await newKeyPair("ES256");
    const esToken = await accessToken({ pair: es, alg: "ES256" });
    expect((await verify(esToken, keyLookup(es))).ok).toBe(false);
    const secret = new TextEncoder().encode("a-shared-secret-of-at-least-32-bytes!!");
    const hsToken = await accessToken({ alg: "HS256", signWith: secret });
    expect((await verify(hsToken)).ok).toBe(false);
  });

  test("refuses garbage", async () => {
    expect((await verify("not-a-token")).ok).toBe(false);
    expect((await verify("")).ok).toBe(false);
  });

  test("a key lookup that throws is a refusal, never a pass", async () => {
    const failing = async () => {
      throw new Error("certs unreachable");
    };
    const result = await verifyAccessToken(await accessToken(), settings, failing);
    expect(result.ok).toBe(false);
    expect(await verify(await accessToken(), keyLookup(KEYS))).toMatchObject({ ok: true });
  });

  test("a reason never contains the token or an address", async () => {
    const token = await accessToken({ audience: "x" });
    const result = await verify(token);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain("example.com");
  });
});
