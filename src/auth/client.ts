// Sign-in, sign-out and the session check, over plain fetch (there is no auth library in the
// bundle). The server answers every failed code the same way, so nothing here can tell a wrong
// code from an expired one or a listed address from an unlisted one.

import { isHouseholdId } from "../../shared/household-rules.ts";

/** Digits in a sign-in code. Must match CODE_LENGTH in worker/auth.ts. */
export const CODE_LENGTH = 6;

export type SessionResult =
  /**
   * `householdId` is the household the session belongs to, or null when the answer carried none
   * that looks like an id (the phone then learns it from the first sync answer instead).
   */
  | { kind: "signed-in"; email: string; householdId: string | null }
  /** A JSON 401: no valid session (revoked or expired). Local data is kept. */
  | { kind: "signed-out" }
  /** Offline, a timeout, or an answer that is not JSON (a captive portal). */
  | { kind: "offline" };

export type SendCodeResult = "sent" | "invalid-address" | "rate-limited" | "offline" | "problem";
export type VerifyCodeResult = "ok" | "invalid-code" | "rate-limited" | "offline" | "problem";
/** "done": the server no longer has this session. "offline": it could not be reached. */
export type SignOutResult = "done" | "offline";

export interface AuthClient {
  session(): Promise<SessionResult>;
  sendCode(email: string): Promise<SendCodeResult>;
  verifyCode(email: string, code: string): Promise<VerifyCodeResult>;
  signOut(): Promise<SignOutResult>;
}

export type FetchFn = typeof fetch;

export interface Answer {
  status: number;
  body: unknown;
}

const TIMEOUT_MS = 15_000;

/** One request. Null when the server was not reached or did not answer with JSON. */
export async function call(
  fetchFn: FetchFn,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Answer | null> {
  // AbortSignal.timeout is missing on iOS 15: a controller and a timer work everywhere.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      // A captive portal's redirect is an error, never followed into HTML.
      redirect: "error",
      signal: controller.signal,
    });
    if (!(res.headers.get("content-type") ?? "").includes("application/json")) return null;
    return { status: res.status, body: await res.json() };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Exactly what the server's own guard answers with a 401: `{ "error": "unauthorized" }`. */
export function isOurUnauthorized(answer: Answer): boolean {
  if (answer.status !== 401) return false;
  const body = answer.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  return Object.keys(body).length === 1 && (body as { error?: unknown }).error === "unauthorized";
}

export function createAuthClient(fetchFn: FetchFn = (...args) => fetch(...args)): AuthClient {
  return {
    async session() {
      const answer = await call(fetchFn, "GET", "/api/session");
      if (answer === null) return { kind: "offline" };
      // Only our own JSON 401 means "signed out": any other 401 (a proxy, a portal) is "offline".
      if (isOurUnauthorized(answer)) return { kind: "signed-out" };
      const { email, householdId } = (answer.body ?? {}) as {
        email?: unknown;
        householdId?: unknown;
      };
      if (answer.status === 200 && typeof email === "string") {
        return {
          kind: "signed-in",
          email,
          householdId: isHouseholdId(householdId) ? householdId : null,
        };
      }
      return { kind: "offline" };
    },

    async sendCode(email) {
      const answer = await call(fetchFn, "POST", "/api/auth/email-otp/send-verification-otp", {
        email,
        type: "sign-in",
      });
      if (answer === null) return "offline";
      if (answer.status === 200) return "sent";
      if (answer.status === 429) return "rate-limited";
      if (answer.status === 400 || answer.status === 422) return "invalid-address";
      return "problem";
    },

    async verifyCode(email, code) {
      const answer = await call(fetchFn, "POST", "/api/auth/sign-in/email-otp", {
        email,
        otp: code,
      });
      if (answer === null) return "offline";
      if (answer.status === 200) return "ok";
      if (answer.status === 429) return "rate-limited";
      if (answer.status === 400) return "invalid-code";
      return "problem";
    },

    async signOut() {
      const answer = await call(fetchFn, "POST", "/api/auth/sign-out", {});
      if (answer === null) return "offline";
      // Better Auth answers 200 { success: true }, with or without a session to end. The one
      // other answer that means "no session": our own 401 body. A 400, a 5xx, or any body that is
      // not recognisably ours proves nothing about the session, so the sign-out stays pending.
      const body = answer.body as { success?: unknown } | null;
      if (answer.status >= 200 && answer.status < 300 && body?.success === true) return "done";
      if (isOurUnauthorized(answer)) return "done";
      return "offline";
    },
  };
}
