// The household's own screen talks to /api/household (worker/household-routes.ts). Plain fetch like
// the auth client, and nothing here keeps a copy: the member list is read each time the section
// opens and lives only in the component that shows it. Answers that are not one of those named
// below are told apart by what they are:
//   "failed"     the call returned nothing (no connection, a timeout, a captive portal): the screen
//                says household settings need a connection.
//   "signed-out" our own JSON 401: the session is gone, so the app takes the signed-out path.
//   "problem"    any other answer (a 5xx, an unknown 4xx, a body of the wrong shape).
//   "forbidden"  our 403 `forbidden`: the person's role changed since the view loaded.

import { type Answer, call, type FetchFn, isOurUnauthorized } from "./client.ts";

export interface HouseholdMember {
  email: string;
  role: "owner" | "member";
  you: boolean;
}

export interface HouseholdInvitation {
  id: string;
  email: string;
  expiresAt: number | null;
}

export interface HouseholdView {
  id: string;
  name: string;
  role: "owner" | "member";
  /** The caller's own address. */
  you: string;
  members: HouseholdMember[];
  invitations: HouseholdInvitation[];
}

/** Why a call came to nothing (see the top of this file). */
export type Trouble = "failed" | "signed-out" | "problem";
export type ReadResult = { kind: "ok"; household: HouseholdView } | { kind: Trouble };
/** `limit`: the household or the deployment is at its limit for now. `invalid`: not an address that can be invited. */
export type InviteResult = "ok" | "limit" | "invalid" | Trouble;
export type CancelResult = "ok" | Trouble;
/** `confirm`: the session is not recent enough; sign in again with a code first. */
export type RemoveResult = "ok" | "confirm" | "is-owner" | "not-found" | "forbidden" | Trouble;
export type RenameResult = "ok" | "invalid" | "forbidden" | Trouble;

export interface HouseholdClient {
  read(): Promise<ReadResult>;
  invite(email: string): Promise<InviteResult>;
  cancelInvite(id: string): Promise<CancelResult>;
  removeMember(email: string): Promise<RemoveResult>;
  rename(name: string): Promise<RenameResult>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isRole = (value: unknown): value is "owner" | "member" =>
  value === "owner" || value === "member";

/** The answer of GET /api/household, or null when it is not the shape the server sends. */
export function parseHousehold(body: unknown): HouseholdView | null {
  if (!isRecord(body)) return null;
  const { id, name, role, you, members, invitations } = body;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    !isRole(role) ||
    typeof you !== "string" ||
    !Array.isArray(members) ||
    !Array.isArray(invitations)
  ) {
    return null;
  }
  const parsedMembers: HouseholdMember[] = [];
  for (const m of members) {
    if (
      !isRecord(m) ||
      typeof m.email !== "string" ||
      !isRole(m.role) ||
      typeof m.you !== "boolean"
    ) {
      return null;
    }
    parsedMembers.push({ email: m.email, role: m.role, you: m.you });
  }
  const parsedInvitations: HouseholdInvitation[] = [];
  for (const i of invitations) {
    if (
      !isRecord(i) ||
      typeof i.id !== "string" ||
      typeof i.email !== "string" ||
      !(i.expiresAt === null || typeof i.expiresAt === "number")
    ) {
      return null;
    }
    parsedInvitations.push({ id: i.id, email: i.email, expiresAt: i.expiresAt });
  }
  return { id, name, role, you, members: parsedMembers, invitations: parsedInvitations };
}

const errorOf = (body: unknown): unknown => (isRecord(body) ? body.error : undefined);
const isOk = (body: unknown): boolean => isRecord(body) && body.ok === true;

/** What an answer that was not one of the expected ones means. */
function trouble(answer: Answer | null): Trouble {
  if (answer === null) return "failed";
  return isOurUnauthorized(answer) ? "signed-out" : "problem";
}

export function createHouseholdClient(
  fetchFn: FetchFn = (...args) => fetch(...args),
): HouseholdClient {
  return {
    async read() {
      const answer = await call(fetchFn, "GET", "/api/household");
      const household = answer?.status === 200 ? parseHousehold(answer.body) : null;
      return household === null ? { kind: trouble(answer) } : { kind: "ok", household };
    },

    async invite(email) {
      const answer = await call(fetchFn, "POST", "/api/household/invite", { email });
      if (answer?.status === 200 && isOk(answer.body)) return "ok";
      if (answer?.status === 409 && errorOf(answer.body) === "limit") return "limit";
      if (answer?.status === 400 && errorOf(answer.body) === "bad_request") return "invalid";
      return trouble(answer);
    },

    async cancelInvite(id) {
      const answer = await call(fetchFn, "POST", "/api/household/invite/cancel", { id });
      return answer?.status === 200 && isOk(answer.body) ? "ok" : trouble(answer);
    },

    async removeMember(email) {
      const answer = await call(fetchFn, "POST", "/api/household/member/remove", { email });
      if (answer?.status === 200 && isOk(answer.body)) return "ok";
      const error = errorOf(answer?.body);
      if (answer?.status === 403 && error === "confirm") return "confirm";
      if (answer?.status === 403 && error === "forbidden") return "forbidden";
      if (answer?.status === 409 && error === "is-owner") return "is-owner";
      if (answer?.status === 404 && error === "not_found") return "not-found";
      return trouble(answer);
    },

    async rename(name) {
      const answer = await call(fetchFn, "POST", "/api/household/rename", { name });
      if (answer?.status === 200 && isOk(answer.body)) return "ok";
      if (answer?.status === 400 && errorOf(answer.body) === "invalid_name") return "invalid";
      if (answer?.status === 403 && errorOf(answer.body) === "forbidden") return "forbidden";
      return trouble(answer);
    },
  };
}
