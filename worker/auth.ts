import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import type { HouseholdRole } from "../shared/household-rules.ts";
import { listPermits, normalizeEmail } from "./allowlist.ts";

/**
 * Better Auth, configured for one job: emailed numeric codes (CODE_LENGTH digits) for the members of
 * households and the people invited to one. The allow-list is a secondary gate on top of that.
 *
 * This file uses no Cloudflare globals, so the schema test can import it under Node.
 * Everything environment-specific arrives through AuthDeps.
 */

export const SESSION_SECONDS = 60 * 60 * 24 * 180;
export const SESSION_UPDATE_SECONDS = 60 * 60 * 24;
export const CODE_SECONDS = 600;
export const CODE_ATTEMPTS = 5;
/** Digits in a sign-in code. The one place to change it; tests derive their patterns from it. */
export const CODE_LENGTH = 6;
export const MIN_SECRET_LENGTH = 32;

export const SEND_CODE_PATH = "/email-otp/send-verification-otp";

/**
 * What sign-in needs from the households (the real one is `authMembership` in worker/membership.ts).
 * Injected, so this file touches no database. Each method reads D1 afresh: nothing is cached.
 */
export interface AuthMembership {
  /** The address belongs to a member or has a usable invitation (after the first-household step). */
  mayStartSignIn(email: string): Promise<boolean>;
  /** The household a user belongs to (after the first-household step), or null. */
  membershipOf(userId: string): Promise<{ householdId: string; role: HouseholdRole } | null>;
  /** Uses the address's invitation to make the user a member: the membership, or null when there was none. May throw. */
  join(userId: string, email: string): Promise<{ householdId: string; role: HouseholdRole } | null>;
  /** Deletes an account that has no member row (never one that has). */
  deleteOrphan(userId: string): Promise<boolean>;
}

export type AuthDeps = {
  /** The D1 binding (or any database Better Auth accepts). */
  database: NonNullable<Parameters<typeof betterAuth>[0]>["database"];
  secret: string;
  /** The origin this request arrived on, e.g. "https://example.com". Not configured anywhere. */
  origin: string;
  /** Raw ALLOWED_EMAILS secret. A non-empty list restricts who may sign in; an empty one restricts nobody. */
  allowedEmails: string | undefined;
  /** The household rules sign-in needs (worker/membership.ts); injected so this file touches no database. */
  membership: AuthMembership;
  /** Takes one slot of the per-address hourly and daily limits; rejects when it cannot be read or written. */
  claimCodeSlot: (email: string) => Promise<boolean>;
  /** Emails the code. Must not throw. */
  deliverCode: (email: string, code: string) => Promise<void>;
  /** Runs work after the response is sent (ctx.waitUntil). */
  waitUntil: (promise: Promise<unknown>) => void;
};

/**
 * Every Better Auth endpoint we do not use, by exact path. The Worker refuses them first
 * (worker/index.ts allows only three routes); this is the second wall. Better Auth matches the
 * list exactly, so routes with a parameter (/callback/:id, /reset-password/:token) cannot be
 * listed and rely on the Worker's list alone.
 */
export const DISABLED_PATHS = [
  "/sign-up/email",
  "/sign-in/email",
  "/sign-in/social",
  "/verify-email",
  "/send-verification-email",
  "/change-email",
  "/change-password",
  "/reset-password",
  "/request-password-reset",
  "/update-user",
  "/update-session",
  "/delete-user",
  "/delete-user/callback",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/list-sessions",
  "/list-accounts",
  "/link-social",
  "/unlink-account",
  "/get-access-token",
  "/refresh-token",
  "/account-info",
  "/verify-password",
  "/ok",
  "/error",
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/email-otp/request-email-change",
  "/email-otp/change-email",
  "/forget-password/email-otp",
  // The app reads its session through GET /api/session, never through Better Auth's route.
  "/get-session",
];

const looksLikeEmail = (s: string) => s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

export function buildAuthOptions(deps: AuthDeps) {
  // Assigned right after betterAuth() returns; the send-code hook only runs on later requests.
  let auth: AuthHandle | undefined;

  const requestCode = async (email: string) => {
    // Which step was running, so a failure can say where without saying anything else.
    let stage: "claim" | "issue" | "deliver" = "claim";
    try {
      // Nothing is stored or sent unless the list permits the address AND it belongs to a household
      // or has a usable invitation. (The membership test runs the first-household step.)
      if (!listPermits(deps.allowedEmails, email)) return;
      if (!(await deps.membership.mayStartSignIn(email))) return;
      // Fail closed: if the counter cannot be read or written, nothing is sent.
      if (!(await deps.claimCodeSlot(email))) return;
      stage = "issue";
      const code = await issueSignInCode(
        auth as AuthHandle,
        deps.allowedEmails,
        email,
        deps.membership,
      );
      stage = "deliver";
      if (code) await deps.deliverCode(email, code);
    } catch (error) {
      // The client is told nothing. The operator gets the step and the error class: never the
      // address, the code or the error message.
      console.warn(
        JSON.stringify({
          event: "email.request_failed",
          stage,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    }
  };

  const options = {
    appName: "Provisions",
    baseURL: deps.origin,
    basePath: "/api/auth",
    secret: deps.secret,
    trustedOrigins: [deps.origin],
    database: deps.database,
    emailAndPassword: { enabled: false },
    disabledPaths: DISABLED_PATHS,
    logger: { level: "error" as const },
    telemetry: { enabled: false },
    session: {
      expiresIn: SESSION_SECONDS,
      updateAge: SESSION_UPDATE_SECONDS,
      cookieCache: { enabled: false },
    },
    advanced: {
      useSecureCookies: true,
      defaultCookieAttributes: { httpOnly: true, secure: true, sameSite: "lax" as const },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      backgroundTasks: { handler: deps.waitUntil },
      // Migrations are tested against the generated schema; skip the per-request introspection.
      database: { validateSchema: false },
    },
    rateLimit: {
      enabled: true,
      storage: "database" as const,
      window: 60,
      max: 60,
    },
    hooks: {
      // The send-code route answers every address with the same response at the same speed and
      // does the real work (allow-list, membership, counter, code, email) in the background. Nothing
      // is stored and nothing is sent for an address that may not sign in.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== SEND_CODE_PATH) return;
        const body = ctx.body as { email?: unknown; type?: unknown } | undefined;
        const email = typeof body?.email === "string" ? normalizeEmail(body.email) : "";
        if (!looksLikeEmail(email) || body?.type !== "sign-in") {
          throw new APIError("BAD_REQUEST", { message: "Invalid request" });
        }
        deps.waitUntil(requestCode(email));
        return ctx.json({ success: true });
      }),
    },
    databaseHooks: {
      user: {
        create: {
          // Backstop: an account can only ever be created for an address the list permits that is
          // invited to a household (or already belongs to one). Read-only: the invitation is used up
          // later, by session.create.before. It must THROW: returning false makes Better Auth crash
          // the route. The sign-in body is client-controlled, so the profile fields are forced:
          // nothing the client sends in `name` or `image` is stored.
          before: async (user: { email: string }) => {
            if (
              !listPermits(deps.allowedEmails, user.email) ||
              !(await deps.membership.mayStartSignIn(user.email))
            ) {
              throw new APIError("FORBIDDEN", { message: "Not allowed" });
            }
            return { data: { ...user, name: "", image: null } };
          },
        },
      },
      session: {
        create: {
          // A session is only ever created for a member. This runs for new and existing users, and
          // no session exists yet. A user who is not on the list now gets nothing (a delisted user
          // who still holds a valid code). A member is let through; anyone else must use an
          // invitation for their own address to become one. With none, the account that this
          // sign-in made (or an earlier one left) is deleted and the sign-in refused, so nobody
          // without a member row ever holds a session. The Worker turns every refusal into the
          // same uniform 400. If the join itself throws, the error propagates and the sign-in
          // fails: an account with no member row may remain, which is harmless (it is nobody, and
          // the next sign-in tries the join again).
          before: async (session: { userId: string }) => {
            const context = await (auth as AuthHandle).$context;
            const user = await context.internalAdapter.findUserById(session.userId);
            if (!user || !listPermits(deps.allowedEmails, user.email)) {
              throw new APIError("FORBIDDEN", { message: "Not allowed" });
            }
            if ((await deps.membership.membershipOf(session.userId)) !== null) return;
            if ((await deps.membership.join(session.userId, user.email)) !== null) return;
            await deps.membership.deleteOrphan(session.userId);
            throw new APIError("FORBIDDEN", { message: "Not allowed" });
          },
        },
      },
    },
    plugins: [
      emailOTP({
        otpLength: CODE_LENGTH,
        expiresIn: CODE_SECONDS,
        allowedAttempts: CODE_ATTEMPTS,
        // Better Auth 1.7.32 accepts { hash } and, on sign-in, hashes the guess the same way and
        // compares with constantTimeEqual (plugins/email-otp/otp-token.mjs). Keyed with the auth
        // secret, so a reader of D1 alone cannot brute-force the six digits offline.
        storeOTP: { hash: (code: string) => hmacCode(deps.secret, code) },
        // The router's own limit per client IP for the code routes (default is 3 a minute).
        rateLimit: { window: 60, max: 10 },
        // Unreachable: the before hook above answers the send route. If it ever were reached
        // this must not send, because it would bypass the per-address counter.
        sendVerificationOTP: async () => {},
      }),
    ],
  };

  const attach = (instance: unknown) => {
    auth = instance as AuthHandle;
  };
  return { options, attach };
}

export function createAuth(deps: AuthDeps) {
  const { options, attach } = buildAuthOptions(deps);
  const auth = betterAuth(options);
  attach(auth);
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

type CodeIssuer = {
  api: {
    createVerificationOTP: (args: { body: { email: string; type: "sign-in" } }) => Promise<string>;
  };
};

type AuthHandle = CodeIssuer & {
  $context: Promise<{
    internalAdapter: { findUserById: (id: string) => Promise<{ email: string } | null> };
  }>;
};

/** HMAC-SHA-256 of the code, keyed with the auth secret, hex encoded. */
async function hmacCode(secret: string, code: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(code));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Creates a sign-in code WITHOUT counting against the per-address limits and without
 * sending it. Better Auth's server-only `createVerificationOTP`. For the admin tool;
 * there is deliberately no HTTP route for it. Returns null for an address the list does not permit or
 * that neither belongs to a household nor has a usable invitation (the same test as the send-code job).
 */
export async function issueSignInCode(
  auth: CodeIssuer,
  allowedEmails: string | undefined,
  email: string,
  membership: Pick<AuthMembership, "mayStartSignIn">,
): Promise<string | null> {
  const normalized = normalizeEmail(email);
  if (!listPermits(allowedEmails, normalized)) return null;
  if (!(await membership.mayStartSignIn(normalized))) return null;
  return auth.api.createVerificationOTP({ body: { email: normalized, type: "sign-in" } });
}
