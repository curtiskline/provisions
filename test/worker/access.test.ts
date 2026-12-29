// worker/access.ts: the Access token check, with locally signed tokens and an injected key lookup.
import { describe, expect, test } from "vitest";
import { MAX_ACCESS_TOKEN_LENGTH } from "../../shared/limits.ts";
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

  test("a signed token with no exp, or no iat, is refused", async () => {
    for (const omit of [["exp"], ["iat"]] as const) {
      const result = await verify(await accessToken({ omit: [...omit] }));
      expect(result, omit[0]).toEqual({ ok: false, reason: "ERR_JWT_CLAIM_VALIDATION_FAILED" });
    }
  });

  test("an aud array holding this application's tag is accepted; one without it is refused", async () => {
    const withIt = await accessToken({ audience: ["another-app", AUDIENCE] });
    expect(await verify(withIt)).toEqual({ ok: true, email: OPERATOR });
    const without = await accessToken({ audience: ["another-app", "a-third"] });
    expect((await verify(without)).ok).toBe(false);
  });

  test("an address with a look-alike character is refused, not folded into a listed one", async () => {
    // U+212A (Kelvin sign) lower-cases to "k".
    const token = await accessToken({ claims: { email: "\u212Aim@example.com" } });
    expect(await verify(token)).toEqual({ ok: false, reason: "no_email" });
    expect(
      (await verify(await accessToken({ claims: { email: "k\u00efm@example.com" } }))).ok,
    ).toBe(false);
  });

  test("a claim that is not an address is refused", async () => {
    for (const email of [
      "operator",
      "a@b",
      "two@example.com,three@example.com",
      "x y@example.com",
    ]) {
      expect((await verify(await accessToken({ claims: { email } }))).ok, email).toBe(false);
    }
  });

  test("a token over the length cap is refused before any key is looked up", async () => {
    let lookups = 0;
    const getKey = (async () => {
      lookups++;
      return KEYS.publicKey;
    }) as ReturnType<typeof keyLookup>;
    const result = await verifyAccessToken(
      "a".repeat(MAX_ACCESS_TOKEN_LENGTH + 1),
      settings,
      getKey,
    );
    expect(result).toEqual({ ok: false, reason: "bad_token" });
    expect(lookups).toBe(0);
  });
});
