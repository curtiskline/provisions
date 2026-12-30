// The operator's everyday actions as plain functions, with no Hono context: the /api/admin routes
// (worker/admin.ts) and the admin web pages both call these, so the two cannot drift. Each takes the
// dependencies it needs and plain arguments, and returns a discriminated result that the caller maps
// to its own answer (a status and JSON for the API, a message for a page).
//
//   createHouseholdAction   make a household, ready its list, email the invitations, undo a half-made one
//   inviteAction            invite the first person into a household nobody has joined
//   cancelInviteAction      cancel every pending invitation of an address in a household
//   removeMemberAction      remove a member (an owner too: only the operator may)
//   endSessionsAction       end every session of a person
//   revokeConnectorKeyAction  revoke a member's connector key
//   createLinkAction, listLinksAction, revokeLinkAction  make, list and revoke invite links
//
// What stays with the caller: resolving WHICH household (the `household` parameter, "the only
// household", `no_household`, `household_required`), reading and capping the request, and
// authenticating the operator. An action takes an already resolved household id.
//
// Logging: an action never logs. A result that has something to log carries `log` (the counts, and
// the household when the line names one); the caller emits `{ event: "admin", action, ... }` from it
// exactly once. No log ever holds an address, a name, a code or a key. An action throws only when
// the database or the object throws, as the routes always have (the caller answers 500).
//
// The error strings are the API's (`bad_request`, `has_members`, ...); a page maps them to words.

import { FIRST_HOUSEHOLD_ID, normalizeAddress } from "../shared/household-rules.ts";
import { listPermits, normalizeEmail } from "./allowlist.ts";
import { revokeKeyOfMember } from "./connector-keys.ts";
import { emailInvitation, type InvitationOutcome, siteAddress } from "./email/invitation.ts";
import type { Env } from "./env.ts";
import { existingHouseholdId, type HouseholdId, householdStub } from "./household-ref.ts";
import {
  type CreateHouseholdResult as CreateRulesResult,
  cancelInvite,
  canOwnNewHousehold,
  createHousehold,
  getHousehold,
  inviteAsOperator,
  listMembers,
  listPendingInvites,
  removeMember,
  resetCodeAllowance,
  rollBackNewHousehold,
} from "./households.ts";
import { getLink, type LinkRow, listLinks, makeLink, revokeLink } from "./invite-links.ts";
import { authConfigured, authForEnv } from "./session.ts";

/**
 * What the actions need from the outside. `env` is the deployment's bindings and settings.
 * `origin` and `waitUntil` are used only to build the Better Auth handle (`endSessionsAction`):
 * the origin the request arrived on, and the way to run work after the response.
 */
export interface ActionDeps {
  env: Env;
  origin: string;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** The pieces of the one `{ event: "admin", action }` log line: numeric counts, and the household if it names one. */
export interface ActionLog {
  counts: Record<string, number>;
  household?: HouseholdId;
}

/** The most addresses one household creation may name. */
export const MAX_CREATE_ADDRESSES = 10;

/** What `createHousehold` can refuse with, and the error each becomes. Total: a new refusal is a compile error here. */
const RULE_REFUSALS = {
  "invalid-name": "invalid_name",
  "invalid-address": "invalid_address",
  "no-addresses": "no_addresses",
} as const satisfies Record<Exclude<CreateRulesResult["outcome"], "created">, CreateHouseholdError>;

/** The longest household name text accepted before the name rules run. */
const MAX_NAME_INPUT = 200;
/** The longest address text accepted. */
const MAX_ADDRESS_LENGTH = 254;

/** An address as the operator typed it, normalised, or null when it is not shaped like one. */
export function parseAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = normalizeEmail(raw);
  return normalized.length <= MAX_ADDRESS_LENGTH && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
    ? normalized
    : null;
}

/** Why an invitation's email did not go out: any outcome but `sent`. */
export type NotEmailedReason = Exclude<InvitationOutcome, "sent">;

/** What the operator is told about one invitation's email. Operator-side only: a member-facing route must not show this. */
export type EmailAnswer = { emailed: true } | { emailed: false; reason: NotEmailedReason };

export const emailAnswer = (outcome: InvitationOutcome): EmailAnswer =>
  outcome === "sent" ? { emailed: true } : { emailed: false, reason: outcome };

// ---- create a household ---------------------------------------------------------------------------

/** `via-link`: no email is sent for a household made through an invite link (the person asks for their own code). */
export type CreateInvitationResult =
  | { email: string; outcome: "void" }
  | { email: string; outcome: "emailed" }
  | {
      email: string;
      outcome: "not-emailed";
      reason: Exclude<NotEmailedReason, "void"> | "via-link";
    };

/** How a household is made when it is not the operator naming it. */
export interface CreateHouseholdOptions {
  /**
   * The invite link the household is made through. The invitation rows carry it, the address's
   * code allowance is NOT reset (a stranger holding a link must not be able to reset anyone's) and no
   * invitation email is sent: the person is about to ask for a sign-in code themselves.
   */
  linkId?: string;
}

export type CreateHouseholdError =
  | "invalid_name"
  | "no_addresses"
  | "too_many_addresses"
  | "invalid_address"
  | "owner_unusable"
  | "rollback_failed"
  | "holds_earlier_list"
  | "internal";

export type CreateHouseholdResult =
  | {
      ok: true;
      id: HouseholdId;
      name: string;
      invitations: CreateInvitationResult[];
      log: ActionLog;
    }
  | { ok: false; error: CreateHouseholdError; log?: ActionLog };

/**
 * Makes a household for the operator: checks the name and addresses, refuses an owner who cannot
 * own a new household, makes the rows, readies the household's object, emails each usable
 * invitation (its outcome and reason are in the result, per address) and takes everything back if
 * the household cannot be made whole. `name` and `emails` are whatever the caller received.
 * With `options.linkId` it is made through an invite link: see `CreateHouseholdOptions`.
 */
export async function createHouseholdAction(
  deps: ActionDeps,
  name: unknown,
  emails: unknown,
  options?: CreateHouseholdOptions,
): Promise<CreateHouseholdResult> {
  const { env } = deps;
  if (typeof name !== "string" || name.length > MAX_NAME_INPUT) {
    return { ok: false, error: "invalid_name" };
  }
  if (!Array.isArray(emails) || emails.length === 0) return { ok: false, error: "no_addresses" };
  if (emails.length > MAX_CREATE_ADDRESSES) return { ok: false, error: "too_many_addresses" };
  if (!emails.every((e) => typeof e === "string" && e.length <= MAX_ADDRESS_LENGTH)) {
    return { ok: false, error: "invalid_address" };
  }
  // Decided before anything is written: createHousehold (when not through a link) cancels
  // member-made invitations for every address in the batch, and a rollback cannot put them back. (The check after it stays as a
  // backstop for a race.)
  if (!(await canOwnNewHousehold(env.DB, emails[0] as string))) {
    return {
      ok: false,
      error: "owner_unusable",
      log: { counts: { created: 0, ownerVoid: 1 } },
    };
  }
  const linkId = options?.linkId ?? null;
  const created = await createHousehold(
    env.DB,
    name,
    emails as string[],
    env.ALLOWED_EMAILS,
    Date.now(),
    linkId,
  );
  if (created.outcome !== "created") {
    return {
      ok: false,
      error: RULE_REFUSALS[created.outcome],
      log: { counts: { created: 0 } },
    };
  }
  const voided = new Set(created.voided);
  // The ordered, normalised, de-duplicated addresses (the input order, as createHousehold used).
  const ordered = [...new Set((emails as string[]).map(normalizeAddress))];
  // The first address becomes the owner. If its invitation is void (already a member, or already
  // invited by the operator) nobody could own the household: take it all back.
  // The rollback can itself fail: say so truthfully, never that it was done when it was not.
  const tryRollBack = async (): Promise<boolean> => {
    try {
      await rollBackNewHousehold(env.DB, created.id);
      return true;
    } catch {
      return false;
    }
  };
  if (voided.has(ordered[0] as string)) {
    const rolledBack = await tryRollBack();
    return {
      ok: false,
      error: rolledBack ? "owner_unusable" : "rollback_failed",
      log: { counts: { created: 0, rolledBack: rolledBack ? 1 : 0, ownerVoid: 1 } },
    };
  }
  // Make the new household's object ready, as `init` does. If it cannot be (or the call throws),
  // take the rows back: a household whose object is unusable would be listed and could take people in.
  let hid: HouseholdId | null = null;
  let stored: Awaited<ReturnType<typeof getHousehold>> = null;
  let failure: "internal" | "holds_earlier_list" | null = "internal";
  try {
    hid = await existingHouseholdId(env.DB, created.id);
    const ready = hid === null ? null : await householdStub(env, hid).adminInit();
    if (hid !== null && ready !== null) {
      if (ready.ok && ready.created) failure = null;
      // The id `household` is the one a deployment upgraded from a single household uses for its
      // old list. If that object is ready but was not made just now, this household would open
      // it, unless it verifiably holds nothing at all (an earlier failed attempt of this very
      // command leaves exactly that behind). `hasData` covers every table: items, item keys,
      // lines (pointers), purchases and adds (history), stores, applied changes (op_log) and the
      // change index. When the status cannot be read, refuse.
      else if (hid === FIRST_HOUSEHOLD_ID && ready.ok && !ready.created) {
        const status = await householdStub(env, hid).adminStatus();
        const pristine =
          !("error" in status) && status.state === "ready" && !status.hasData && !status.wiping;
        failure = pristine ? null : "holds_earlier_list";
      } else if (
        hid === FIRST_HOUSEHOLD_ID &&
        !ready.ok &&
        (ready.error === "has_data" || ready.error === "importing")
      ) {
        failure = "holds_earlier_list";
      } else if (ready.ok) failure = null;
    }
    if (failure === null && hid !== null) stored = await getHousehold(env.DB, hid);
  } catch {
    failure = "internal";
  }
  if (failure !== null || hid === null) {
    const rolledBack = await tryRollBack();
    const log = { counts: { created: 0, rolledBack: rolledBack ? 1 : 0 } };
    if (!rolledBack) return { ok: false, error: "rollback_failed", log };
    return {
      ok: false,
      error: failure === "holds_earlier_list" ? "holds_earlier_list" : "internal",
      log,
    };
  }
  const householdName = stored?.name ?? "";
  if (linkId !== null) {
    // Through a link: nothing is sent and no allowance is reset (see CreateHouseholdOptions).
    return {
      ok: true,
      id: hid,
      name: householdName,
      invitations: ordered.map(
        (address): CreateInvitationResult =>
          voided.has(address)
            ? { email: address, outcome: "void" }
            : { email: address, outcome: "not-emailed", reason: "via-link" },
      ),
      log: { counts: { created: 1, addresses: ordered.length, emailed: 0 }, household: hid },
    };
  }
  // The operator gave these addresses a usable invitation: each starts a fresh code allowance.
  await resetCodeAllowance(env.DB, created.toEmail);
  const outcomes = new Map<string, InvitationOutcome>();
  await Promise.all(
    created.toEmail.map(async (address) => {
      let outcome: InvitationOutcome;
      try {
        outcome = await emailInvitation(env, hid, {
          address,
          householdName,
          inviterAddress: null,
        });
      } catch {
        outcome = "failed";
      }
      outcomes.set(address, outcome);
    }),
  );
  const invitations = ordered.map((address): CreateInvitationResult => {
    const outcome: InvitationOutcome = voided.has(address)
      ? "void"
      : (outcomes.get(address) ?? "failed");
    if (outcome === "void") return { email: address, outcome: "void" };
    return outcome === "sent"
      ? { email: address, outcome: "emailed" }
      : { email: address, outcome: "not-emailed", reason: outcome };
  });
  return {
    ok: true,
    id: hid,
    name: householdName,
    invitations,
    log: {
      counts: {
        created: 1,
        addresses: ordered.length,
        emailed: [...outcomes.values()].filter((o) => o === "sent").length,
      },
      household: hid,
    },
  };
}

// ---- invite ---------------------------------------------------------------------------------------

export type InviteError = "bad_request" | "has_members" | "limit" | "no_household";

export type InviteResult =
  | ({
      ok: true;
      /** A person can sign in with it (false: the address is a member of, or invited to, another household, or already holds the operator's invitation). */
      usable: boolean;
      /** Whether the allow-list (when non-empty) names the address. */
      listed: boolean;
      expiresAt: number | null;
      log: ActionLog;
      /**
       * Set when the invitation was made but reading back its end date threw: `expiresAt` is null
       * and `error` is what was thrown. The API logs, then rethrows it (as it always did); a page
       * says the end date could not be read.
       */
      expiryLookupFailed?: { error: unknown };
    } & EmailAnswer)
  | { ok: false; error: InviteError; log?: ActionLog };

/**
 * The operator's invitation, for getting the FIRST person into a household (for example after the
 * owner's invitation expired). A household with members invites its own people from Settings, so
 * this refuses it (`has_members`) and writes and sends nothing. The operator has no daily limit.
 */
export async function inviteAction(
  deps: ActionDeps,
  household: HouseholdId,
  rawEmail: unknown,
): Promise<InviteResult> {
  const { env } = deps;
  const email = parseAddress(rawEmail);
  if (email === null) return { ok: false, error: "bad_request" };
  if ((await listMembers(env.DB, household)).length > 0) {
    return {
      ok: false,
      error: "has_members",
      log: { counts: { invited: 0, hasMembers: 1 }, household },
    };
  }
  const result = await inviteAsOperator(env.DB, household, email);
  if (result.outcome !== "invited") {
    const log = { counts: { invited: 0 }, household };
    if (result.outcome === "invalid-address") return { ok: false, error: "bad_request", log };
    if (result.outcome === "limit") return { ok: false, error: "limit", log };
    return { ok: false, error: "no_household", log };
  }
  // The operator may be told: usable (a person can sign in with it) or void (the address is a member
  // of, or invited to, ANOTHER household, or already holds the operator's invitation), whether the
  // allow-list would stop them (a non-empty list that does not name the address), and whether the
  // email went out.
  const usable = result.serverOnlyEmailToSend !== null;
  const listed = listPermits(env.ALLOWED_EMAILS, email);
  // A usable invitation means the address is not a member: give it a fresh code allowance (the
  // operator's remedy for an invited person locked out for the day). Never for a void invitation.
  if (usable) await resetCodeAllowance(env.DB, [email]);
  const outcome = await emailInvitation(env, household, result.serverOnlyEmailToSend);
  const log = {
    counts: {
      invited: 1,
      usable: usable ? 1 : 0,
      listed: listed ? 1 : 0,
      emailed: outcome === "sent" ? 1 : 0,
    },
    household,
  };
  // The invitation exists and the email has gone (or been refused) by now: a failure here must not
  // hide that, so it is carried in the result.
  try {
    const pending = (await listPendingInvites(env.DB, household)).find((i) => i.email === email);
    return {
      ok: true,
      usable,
      listed,
      expiresAt: pending?.expiresAt ?? null,
      ...emailAnswer(outcome),
      log,
    };
  } catch (error) {
    return {
      ok: true,
      usable,
      listed,
      expiresAt: null,
      ...emailAnswer(outcome),
      log,
      expiryLookupFailed: { error },
    };
  }
}

// ---- cancel an invitation -------------------------------------------------------------------------

export type CancelInviteResult =
  | { ok: true; cancelled: number; log: ActionLog }
  | { ok: false; error: "bad_request" }
  | { ok: false; error: "not_invited"; log: ActionLog };

/** Cancels every pending invitation of the address in THIS household (void ones, and first-household ones that never expire, included). */
export async function cancelInviteAction(
  deps: ActionDeps,
  household: HouseholdId,
  rawEmail: unknown,
): Promise<CancelInviteResult> {
  const { env } = deps;
  const email = parseAddress(rawEmail);
  if (email === null) return { ok: false, error: "bad_request" };
  // Looked up from the household's own pending list.
  const pending = (await listPendingInvites(env.DB, household)).filter((i) => i.email === email);
  let cancelled = 0;
  for (const invite of pending) {
    if (await cancelInvite(env.DB, household, invite.id)) cancelled += 1;
  }
  const log = { counts: { cancelled }, household };
  if (cancelled === 0) return { ok: false, error: "not_invited", log };
  return { ok: true, cancelled, log };
}

// ---- remove a member ------------------------------------------------------------------------------

export type RemoveMemberActionResult =
  | { ok: true; log: ActionLog }
  | { ok: false; error: "bad_request" }
  | { ok: false; error: "not_a_member"; log: ActionLog };

/**
 * Removes the member with this address from THIS household, whatever other households hold. The
 * operator may remove an owner (there is no `refuseOwner`); another member is promoted if needed.
 */
export async function removeMemberAction(
  deps: ActionDeps,
  household: HouseholdId,
  rawEmail: unknown,
): Promise<RemoveMemberActionResult> {
  const { env } = deps;
  const email = parseAddress(rawEmail);
  if (email === null) return { ok: false, error: "bad_request" };
  const member = (await listMembers(env.DB, household)).find((m) => m.email === email);
  if (member === undefined) {
    return { ok: false, error: "not_a_member", log: { counts: { removed: 0 }, household } };
  }
  const result = await removeMember(env.DB, household, member.userId);
  const log = { counts: { removed: result === "removed" ? 1 : 0 }, household };
  if (result !== "removed") return { ok: false, error: "not_a_member", log };
  return { ok: true, log };
}

// ---- end a person's sessions ----------------------------------------------------------------------

export type EndSessionsResult =
  { ok: true; log: ActionLog } | { ok: false; error: "bad_request" | "not_configured" };

/** Ends every session of the person with this address. An address with no user gets the same answer as one that had sessions. */
export async function endSessionsAction(
  deps: ActionDeps,
  rawEmail: unknown,
): Promise<EndSessionsResult> {
  const { env } = deps;
  const email = parseAddress(rawEmail);
  if (email === null) return { ok: false, error: "bad_request" };
  if (!authConfigured(env)) return { ok: false, error: "not_configured" };
  const context = await authForEnv(env, deps.origin, deps.waitUntil).$context;
  const found = await context.internalAdapter.findUserByEmail(email);
  if (found?.user) await context.internalAdapter.deleteUserSessions(found.user.id);
  return { ok: true, log: { counts: {} } };
}

// ---- revoke a connector key -----------------------------------------------------------------------

export type RevokeConnectorKeyResult =
  { ok: true; revoked: boolean; log: ActionLog } | { ok: false; error: "bad_request" };

/** Revokes the connector key of the member of THIS household with that address: the same address in another household changes nothing. */
export async function revokeConnectorKeyAction(
  deps: ActionDeps,
  household: HouseholdId,
  rawEmail: unknown,
): Promise<RevokeConnectorKeyResult> {
  const email = parseAddress(rawEmail);
  if (email === null) return { ok: false, error: "bad_request" };
  const revoked = await revokeKeyOfMember(deps.env.DB, household, email);
  return { ok: true, revoked, log: { counts: { revoked: revoked ? 1 : 0 }, household } };
}

// ---- invite links ---------------------------------------------------------------------------------

/** The longest link id accepted before it is looked up. */
const MAX_LINK_ID_LENGTH = 64;

export type CreateLinkResult =
  | {
      ok: true;
      id: string;
      /** The whole link, built from APP_URL. It exists nowhere else: the caller shows it once and never logs it. */
      url: string;
      createdAt: number;
      expiresAt: number;
      maxUses: number;
      log: ActionLog;
    }
  | { ok: false; error: "no_site_address" };

/**
 * Makes an invite link. The address in it is the deployment's own (`APP_URL`), never the host the
 * request arrived on (which could be the admin host, or whatever a client chose): without a usable
 * `APP_URL` nothing is made.
 */
export async function createLinkAction(deps: ActionDeps): Promise<CreateLinkResult> {
  const site = siteAddress(deps.env.APP_URL);
  if (site === null) return { ok: false, error: "no_site_address" };
  const made = await makeLink(deps.env.DB);
  return {
    ok: true,
    id: made.id,
    url: `${site}/join/${made.token}`,
    createdAt: made.createdAt,
    expiresAt: made.expiresAt,
    maxUses: made.maxUses,
    log: { counts: { created: 1 } },
  };
}

export type ListLinksResult = { ok: true; links: LinkRow[]; log: ActionLog };

/** The newest links (at most LINK_LIST_LIMIT), newest first, with their status. Never a token or a hash: the database holds neither. */
export async function listLinksAction(deps: ActionDeps): Promise<ListLinksResult> {
  const links = await listLinks(deps.env.DB);
  return { ok: true, links, log: { counts: { links: links.length } } };
}

/** One link by id (null when none, or when the id is not a plausible one). Never a token or a hash. */
export async function getLinkAction(
  deps: ActionDeps,
  rawId: unknown,
): Promise<{ link: LinkRow | null }> {
  if (typeof rawId !== "string" || rawId === "" || rawId.length > MAX_LINK_ID_LENGTH) {
    return { link: null };
  }
  return { link: await getLink(deps.env.DB, rawId) };
}

export type RevokeLinkResult =
  | { ok: true; revoked: boolean; log: ActionLog }
  | { ok: false; error: "bad_request" }
  | { ok: false; error: "not_found"; log: ActionLog };

/**
 * Revokes a link. `revoked` is false when it already was (nothing changes, the first time stays on
 * record). Households already made from it stay, and people who already gave their address can still
 * finish signing in: only new uses stop.
 */
export async function revokeLinkAction(
  deps: ActionDeps,
  rawId: unknown,
): Promise<RevokeLinkResult> {
  if (typeof rawId !== "string" || rawId === "" || rawId.length > MAX_LINK_ID_LENGTH) {
    return { ok: false, error: "bad_request" };
  }
  const outcome = await revokeLink(deps.env.DB, rawId);
  if (outcome === "not-found") {
    return { ok: false, error: "not_found", log: { counts: { revoked: 0 } } };
  }
  const revoked = outcome === "revoked";
  return { ok: true, revoked, log: { counts: { revoked: revoked ? 1 : 0 } } };
}
