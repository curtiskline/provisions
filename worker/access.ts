// Verifies the token Cloudflare Access puts in the `Cf-Access-Jwt-Assertion` header.
//
// Access in front of the admin host is NOT enough on its own: this Worker also answers on the app's
// own host and on workers.dev, which Access does not cover, and other Access applications of the same
// team sign with the same keys under the same issuer. So the Worker checks the token itself:
//   - the signature, against the team's published keys (`<team domain>/cdn-cgi/access/certs`);
//   - the issuer, exactly the team domain;
//   - the audience, exactly this application's tag (a token for another application MUST fail);
//   - RS256 only, the expiry and not-before times (30 seconds of clock difference allowed);
//   - an `email` claim that is a non-empty string (service tokens and identities with no address fail).
// Every failure, including a failed key fetch, is a refusal: there is never a stale or empty key set.
// A refusal carries a short reason code (jose's error code or a fixed word), never the token or a claim.
//
// The key lookup is a parameter only so tests can sign their own tokens; nothing in production code
// or settings reaches it, and nothing switches verification off.

import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from "jose";
import { isInvitableAddress } from "../shared/household-rules.ts";
import { MAX_ACCESS_TOKEN_LENGTH } from "../shared/limits.ts";

export type AccessResult = { ok: true; email: string } | { ok: false; reason: string };

/** Seconds of clock difference tolerated on exp / nbf. */
const CLOCK_TOLERANCE_SECONDS = 30;
const KEY_FETCH_TIMEOUT_MS = 3000;
const KEY_COOLDOWN_MS = 30_000;

// One key set per team domain per isolate. The remote set caches keys itself and refetches on an
// unknown key id (at most once per cooldown); a failed fetch throws and is never replaced by old keys.
const keySets = new Map<string, JWTVerifyGetKey>();

function remoteKeys(teamDomain: string): JWTVerifyGetKey {
  let keys = keySets.get(teamDomain);
  if (keys === undefined) {
    keys = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`), {
      timeoutDuration: KEY_FETCH_TIMEOUT_MS,
      cooldownDuration: KEY_COOLDOWN_MS,
    });
    keySets.set(teamDomain, keys);
  }
  return keys;
}

export async function verifyAccessToken(
  token: string,
  settings: { teamDomain: string; audience: string },
  getKey?: JWTVerifyGetKey,
): Promise<AccessResult> {
  // Before any key lookup: garbage must not be able to make this Worker fetch keys.
  if (token.length > MAX_ACCESS_TOKEN_LENGTH) return { ok: false, reason: "bad_token" };
  try {
    const { payload } = await jwtVerify(token, getKey ?? remoteKeys(settings.teamDomain), {
      issuer: settings.teamDomain,
      audience: settings.audience,
      algorithms: ["RS256"],
      // jose does not require these unless told to: a signed token with no expiry would be good forever.
      // No maxTokenAge: the session length is the operator's Access setting.
      requiredClaims: ["exp", "iat"],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    const email = payload.email;
    if (typeof email !== "string") return { ok: false, reason: "no_email" };
    const trimmed = email.trim();
    // Non-ASCII is refused BEFORE lower-casing, which can fold look-alikes into ASCII (the Kelvin
    // sign U+212A becomes "k").
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to match everything outside ASCII
    if (/[^\x00-\x7f]/.test(trimmed)) return { ok: false, reason: "no_email" };
    const address = trimmed.toLowerCase();
    if (!isInvitableAddress(address)) return { ok: false, reason: "no_email" };
    return { ok: true, email: address };
  } catch (error) {
    const code = error instanceof errors.JOSEError ? error.code : undefined;
    return { ok: false, reason: typeof code === "string" ? code : "verify_failed" };
  }
}
