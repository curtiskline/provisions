// The invite-link routes (/api/join/check and /api/join), over the same plain fetch as the auth
// client. A link is checked when the page opens and used when the form is sent. The server's
// answer to "send" does not say whether a household was made (it answers an address that already
// has an account the same way), so nothing here, or on the screen, claims one was.

import { call, type FetchFn } from "./client.ts";

/** `invalid`: unknown, expired, used up or cancelled (the server gives one answer for all four). */
export type CheckLinkResult =
  | { kind: "valid" }
  | { kind: "invalid" }
  /** Offline, a timeout, or an answer that is not JSON (a captive portal). */
  | { kind: "offline" }
  /** Any other answer (a 5xx, an unknown body). */
  | { kind: "problem" };

export type RedeemLinkResult =
  | { kind: "ok" }
  | { kind: "invalid-address" }
  | { kind: "invalid-name" }
  | { kind: "invalid-link" }
  | { kind: "offline" }
  | { kind: "problem" };

export interface JoinClient {
  checkLink(token: string): Promise<CheckLinkResult>;
  redeemLink(token: string, email: string, name: string): Promise<RedeemLinkResult>;
}

function errorOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { error } = body as { error?: unknown };
  return typeof error === "string" ? error : null;
}

function isOk(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { ok?: unknown }).ok === true;
}

export function createJoinClient(fetchFn: FetchFn = (...args) => fetch(...args)): JoinClient {
  return {
    async checkLink(token) {
      const answer = await call(fetchFn, "POST", "/api/join/check", { token });
      if (answer === null) return { kind: "offline" };
      if (answer.status === 200 && isOk(answer.body)) return { kind: "valid" };
      if (answer.status === 404 && errorOf(answer.body) === "invalid_link") {
        return { kind: "invalid" };
      }
      return { kind: "problem" };
    },

    async redeemLink(token, email, name) {
      const answer = await call(fetchFn, "POST", "/api/join", { token, email, name });
      if (answer === null) return { kind: "offline" };
      if (answer.status === 200 && isOk(answer.body)) return { kind: "ok" };
      const error = errorOf(answer.body);
      if (answer.status === 400 && error === "invalid_address") return { kind: "invalid-address" };
      if (answer.status === 400 && error === "invalid_name") return { kind: "invalid-name" };
      if (answer.status === 404 && error === "invalid_link") return { kind: "invalid-link" };
      return { kind: "problem" };
    },
  };
}
