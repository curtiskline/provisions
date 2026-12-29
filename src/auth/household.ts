// The household's own screen talks to /api/household (worker/household-routes.ts). Plain fetch like
// the auth client, and nothing here keeps a copy: the member list is read each time the section
// opens and lives only in the component that shows it. Every failure that is not one of the
// answers named below (no connection, a timeout, a captive portal, a 5xx, a 401) is "failed", and the
// screen says household settings need a connection.

import { call, type FetchFn } from "./client.ts";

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

export type ReadResult = { kind: "ok"; household: HouseholdView } | { kind: "failed" };
/** `limit`: the household or the deployment is at its limit for now. `invalid`: not an address that can be invited. */
export type InviteResult = "ok" | "limit" | "invalid" | "failed";
export type CancelResult = "ok" | "failed";
/** `confirm`: the session is not recent enough; sign in again with a code first. */
export type RemoveResult = "ok" | "confirm" | "is-owner" | "not-found" | "failed";
export type RenameResult = "ok" | "invalid" | "failed";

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

export function createHouseholdClient(
  fetchFn: FetchFn = (...args) => fetch(...args),
): HouseholdClient {
  return {
    async read() {
      const answer = await call(fetchFn, "GET", "/api/household");
      const household = answer?.status === 200 ? parseHousehold(answer.body) : null;
      return household === null ? { kind: "failed" } : { kind: "ok", household };
    },

    async invite(email) {
      const answer = await call(fetchFn, "POST", "/api/household/invite", { email });
      if (answer === null) return "failed";
      if (answer.status === 200 && isOk(answer.body)) return "ok";
      if (answer.status === 409 && errorOf(answer.body) === "limit") return "limit";
      if (answer.status === 400 && errorOf(answer.body) === "bad_request") return "invalid";
      return "failed";
    },

    async cancelInvite(id) {
      const answer = await call(fetchFn, "POST", "/api/household/invite/cancel", { id });
      return answer?.status === 200 && isOk(answer.body) ? "ok" : "failed";
    },

    async removeMember(email) {
      const answer = await call(fetchFn, "POST", "/api/household/member/remove", { email });
      if (answer === null) return "failed";
      if (answer.status === 200 && isOk(answer.body)) return "ok";
      const error = errorOf(answer.body);
      if (answer.status === 403 && error === "confirm") return "confirm";
      if (answer.status === 409 && error === "is-owner") return "is-owner";
      if (answer.status === 404 && error === "not_found") return "not-found";
      return "failed";
    },

    async rename(name) {
      const answer = await call(fetchFn, "POST", "/api/household/rename", { name });
      if (answer === null) return "failed";
      if (answer.status === 200 && isOk(answer.body)) return "ok";
      if (answer.status === 400 && errorOf(answer.body) === "invalid_name") return "invalid";
      return "failed";
    },
  };
}
