// Signed Cloudflare Access tokens and the admin settings, for tests of the admin pages. The worker
// test project blocks outbound fetches, so tests sign their own tokens and hand the gate a local key
// lookup (the `getKey` option of `adminGate`, worker/admin-pages.ts).
import { Hono } from "hono";
import { exportJWK, generateKeyPair, type JWTPayload, type JWTVerifyGetKey, SignJWT } from "jose";
import { type AdminGateOptions, adminGate } from "../../worker/admin-pages.ts";
import type { Env } from "../../worker/env.ts";
import type { AppEnv } from "../../worker/session.ts";

export const ADMIN_HOST = "admin.example.com";
export const TEAM_DOMAIN = "https://example-team.cloudflareaccess.com";
export const AUDIENCE = "aud-tag-0123456789abcdef";
export const OPERATOR = "operator@example.com";

/** Settings that make the admin pages configured. Spread into `call`'s `env`, then override one. */
export const ADMIN_ENV = {
  ADMIN_HOST,
  ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
  ACCESS_AUD: AUDIENCE,
  ADMIN_EMAILS: OPERATOR,
} satisfies Partial<Env>;

type Pair = { publicKey: CryptoKey; privateKey: CryptoKey };

export const newKeyPair = (alg = "RS256"): Promise<Pair> => generateKeyPair(alg);

export const KEYS = await newKeyPair();

/** A key lookup that always returns the public half of `pair` (a stand-in for the team's certs). */
export const keyLookup =
  (pair: Pair = KEYS): JWTVerifyGetKey =>
  async () =>
    pair.publicKey;

export async function publicJwk(pair: Pair = KEYS) {
  return exportJWK(pair.publicKey);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export type TokenOptions = {
  pair?: Pair;
  /** Sign with this instead of the pair's private key (for example an HS256 secret). */
  signWith?: CryptoKey | Uint8Array;
  alg?: string;
  issuer?: string;
  audience?: string | string[];
  /** Claims merged over the defaults; set a key to undefined to leave it out. */
  claims?: Record<string, unknown>;
  issuedAt?: number;
  notBefore?: number;
  expiresAt?: number;
  /** Leave the claim out of the signed token. */
  omit?: ("exp" | "iat")[];
};

/** Signs an Access-style token. Defaults: valid for the configured team, audience and OPERATOR. */
export async function accessToken(opts: TokenOptions = {}): Promise<string> {
  const claims: Record<string, unknown> = { email: OPERATOR, ...opts.claims };
  for (const key of Object.keys(claims)) if (claims[key] === undefined) delete claims[key];
  const jwt = new SignJWT(claims as JWTPayload)
    .setProtectedHeader({ alg: opts.alg ?? "RS256", kid: "test-key" })
    .setIssuer(opts.issuer ?? TEAM_DOMAIN)
    .setAudience(opts.audience ?? AUDIENCE);
  if (!opts.omit?.includes("iat")) jwt.setIssuedAt(opts.issuedAt ?? nowSeconds());
  if (!opts.omit?.includes("exp")) jwt.setExpirationTime(opts.expiresAt ?? nowSeconds() + 3600);
  if (opts.notBefore !== undefined) jwt.setNotBefore(opts.notBefore);
  const pair = opts.pair ?? KEYS;
  return jwt.sign(opts.signWith ?? pair.privateKey);
}

/**
 * A Worker app with the real gate in front and a catch-all that stands for "the rest of the app"
 * (answers 200 "app" to anything the gate lets through). `options` is how a test supplies its key
 * lookup and, for POST, a table with a test-only route.
 */
export function gatedApp(options: AdminGateOptions = { getKey: keyLookup() }) {
  const app = new Hono<AppEnv>();
  app.use("*", adminGate(options));
  app.all("*", (c) => c.text("app"));
  return app;
}
