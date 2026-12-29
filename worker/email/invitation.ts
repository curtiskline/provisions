// The invitation email: who built it, what it says, and the one function that decides whether to
// send it. The wording is fixed. The only variable text is the household's name and the inviter's
// address, and both are checked before anything is built; the link is the deployment's own setting
// (APP_URL), never anything stored or taken from the request.
//
// `emailInvitation` is the single place the decision to email is made. The operator's routes show
// its outcome (they are trusted); a member-facing route must call it and must NOT pass its outcome
// to the client, because "void" would reveal that an address already belongs somewhere.
//
// Logging: the household id and the outcome only. Never an address, never a name.

import {
  cleanHouseholdName,
  INVITE_TTL_MS,
  isInvitableAddress,
  normalizeAddress,
} from "../../shared/household-rules.ts";
import { escapeHtml } from "../../shared/html.ts";
import { listPermits } from "../allowlist.ts";
import { CODE_LENGTH } from "../auth.ts";
import type { InviteEmail } from "../households.ts";
import { deliver, emailAppName, type MailEnv } from "./send.ts";

export type InvitationEnv = MailEnv & { APP_URL?: string; ALLOWED_EMAILS?: string };

/**
 * Pass for an invitation a MEMBER made (never the operator's): the per-address limit on EMAIL is
 * applied. A row is member-made when its `invited_by` is not NULL; the operator's rows have NULL.
 */
export interface MemberMade {
  db: D1Database;
  now?: number;
}

/** A member-made invitation is emailed only while no more than this many were made for the address in 24 hours (the new one counted). */
export const MAX_MEMBER_INVITE_EMAILS_PER_ADDRESS_PER_DAY = 2;

/** What happened to one invitation's email. Only `sent` means a message went out. */
export type InvitationOutcome =
  | "sent"
  | "void"
  | "no-site-address"
  | "sending-off"
  | "failed"
  | "refused-name"
  | "not-listed"
  | "address-limit";

const DAY_MS = 24 * 60 * 60 * 1000;

// ---- the site address ---------------------------------------------------------------------------

const HOST = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*";
const HTTPS_ADDRESS = new RegExp(`^https://(${HOST})(?::(\\d{1,5}))?/?$`, "i");
const LOCAL_ADDRESS = /^http:\/\/(localhost|127\.0\.0\.1)(?::(\d{1,5}))?\/?$/i;

/**
 * The deployment's address for the link in an invitation, or null (which counts as unset). Accepts
 * `https://host[:port]` (one trailing slash allowed, and dropped) and, for local runs,
 * `http://localhost[:port]` or `http://127.0.0.1[:port]`. A path, query, fragment, credentials, any
 * other scheme and plain http to a real host are all refused. The result is lower-case.
 */
export function siteAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text.length > 253) return null;
  const match = HTTPS_ADDRESS.exec(text) ?? LOCAL_ADDRESS.exec(text);
  if (match === null) return null;
  const [, host, port] = match;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  const scheme = text.slice(0, text.indexOf("://")).toLowerCase();
  return `${scheme}://${(host as string).toLowerCase()}${port === undefined ? "" : `:${Number(port)}`}`;
}

// ---- what may be written into the email ---------------------------------------------------------

// A scheme or a bare web address, markup, a control character, and the characters that change text
// direction or are invisible (every format character, line and paragraph separators). Household
// names cannot hold most of these (cleanHouseholdName refuses them); this is the second wall for a
// value that came from anywhere else.
const HOSTILE_NAME =
  /[a-z][a-z0-9+.-]*:|\/\/|www\.|[<>]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}]/iu;

/** The name as it may appear in an email, or null: it must be exactly what the rules module would store. */
export function nameForEmail(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const cleaned = cleanHouseholdName(name);
  if (cleaned === null || cleaned !== name) return null;
  return HOSTILE_NAME.test(name) ? null : name;
}

/** The inviter as it may appear in an email: a plain address exactly as normalised, or null. */
function inviterForEmail(address: unknown): string | null {
  if (typeof address !== "string") return null;
  const normalized = normalizeAddress(address);
  return normalized === address && isInvitableAddress(normalized) ? normalized : null;
}

export interface BuiltInvitation {
  subject: string;
  /**
   * The paragraphs as plain text: the one source the HTML is made from. Plunk's send API takes an
   * HTML body only (no plain-text alternative), so nothing sends them as text; tests read them.
   */
  paragraphs: string[];
  html: string;
}

/**
 * Subject, paragraphs and HTML for an invitation. Pure. `ttlMs` is how long the invitation lasts
 * (null: it never expires, and the sentence about it is left out). Returns null when the household
 * name or the inviter's address is not fit to appear in an email, so nothing can be built from it.
 */
export function buildInvitation(
  invite: Pick<InviteEmail, "householdName" | "inviterAddress">,
  appUrl: string,
  appName: string,
  ttlMs: number | null = INVITE_TTL_MS,
): BuiltInvitation | null {
  const name = nameForEmail(invite.householdName);
  if (name === null) return null;
  const inviter = invite.inviterAddress === null ? null : inviterForEmail(invite.inviterAddress);
  if (invite.inviterAddress !== null && inviter === null) return null;

  const app = appName;
  const intro =
    inviter === null
      ? `You have been invited to the shopping list ${name} on ${app}.`
      : `${inviter} invited you to the shopping list ${name} on ${app}.`;
  const rest = `and sign in with this email address. You will get a ${CODE_LENGTH}-digit code by email; there is no password.`;
  const iphone = "On an iPhone, add the site to your Home Screen first and sign in there.";
  const days = ttlMs === null ? null : Math.max(1, Math.round(ttlMs / DAY_MS));
  const lasts =
    days === null ? null : `This invitation lasts ${days} ${days === 1 ? "day" : "days"}.`;

  const opening = `Open ${appUrl} ${rest}`;
  const paragraphs = [intro, opening, iphone, ...(lasts === null ? [] : [lasts])];
  const link = escapeHtml(appUrl);
  const html = paragraphs
    .map((paragraph) => {
      const escaped = escapeHtml(paragraph);
      return `<p>${paragraph === opening ? escaped.replace(link, `<a href="${link}">${link}</a>`) : escaped}</p>`;
    })
    .join("");
  return { subject: `You're invited to a shopping list on ${app}`, paragraphs, html };
}

// ---- sending ------------------------------------------------------------------------------------

const log = (household: string, outcome: InvitationOutcome) =>
  console.log(JSON.stringify({ event: "invitation.email", household, outcome }));

/**
 * The decision and the send, for one invitation. `invite` is `serverOnlyEmailToSend` from the rules
 * module: null for a void invitation (nothing is sent). Never throws, and none of the outcomes
 * undoes the invitation. A name or inviter that fails the checks is `refused-name`; with no usable
 * APP_URL it is `no-site-address`; with EMAIL_SENDING=off it is `sending-off`; a failed send is
 * `failed`.
 */
export async function emailInvitation(
  env: InvitationEnv,
  householdId: string,
  invite: InviteEmail | null,
  ttlMs: number | null = INVITE_TTL_MS,
  memberMade?: MemberMade,
): Promise<InvitationOutcome> {
  const outcome = await decide(env, invite, ttlMs, memberMade);
  log(householdId, outcome);
  return outcome;
}

/**
 * True when more than MAX_MEMBER_INVITE_EMAILS_PER_ADDRESS_PER_DAY member-made invitation rows exist
 * for the address (case-insensitive, any household, cancelled and void rows included) from the last
 * 24 hours. The row for this invitation is already written, so it is counted. A lookup that fails
 * counts as over: nothing is emailed that cannot be counted.
 */
async function overAddressLimit(memberMade: MemberMade, address: string): Promise<boolean> {
  try {
    const row = await memberMade.db
      .prepare(
        `SELECT COUNT(*) AS n FROM "invite"
          WHERE lower("email") = ?1 AND "invited_by" IS NOT NULL AND "created_at" > ?2`,
      )
      .bind(address, (memberMade.now ?? Date.now()) - DAY_MS)
      .first<{ n: number }>();
    return (row?.n ?? 0) > MAX_MEMBER_INVITE_EMAILS_PER_ADDRESS_PER_DAY;
  } catch {
    return true;
  }
}

async function decide(
  env: InvitationEnv,
  invite: InviteEmail | null,
  ttlMs: number | null,
  memberMade: MemberMade | undefined,
): Promise<InvitationOutcome> {
  if (invite === null) return "void";
  const address = normalizeAddress(invite.address);
  if (
    !isInvitableAddress(address) ||
    nameForEmail(invite.householdName) === null ||
    (invite.inviterAddress !== null && inviterForEmail(invite.inviterAddress) === null)
  ) {
    return "refused-name";
  }
  // The allow-list of an older deployment would refuse this address at sign-in, so no code would
  // ever arrive: an email saying "you are invited" would be a lie.
  if (!listPermits(env.ALLOWED_EMAILS, address)) return "not-listed";
  const url = siteAddress(env.APP_URL);
  if (url === null) return "no-site-address";
  const appName = emailAppName(env);
  const built = buildInvitation(invite, url, appName, ttlMs);
  if (built === null) return "refused-name";
  if (memberMade !== undefined && (await overAddressLimit(memberMade, address))) {
    return "address-limit";
  }
  const from = env.EMAIL_FROM?.trim();
  const result = await deliver(
    env,
    from
      ? { to: address, from, fromName: appName, subject: built.subject, body: built.html }
      : { error: "not_configured" },
  );
  if (result.ok) return "sent";
  return result.error === "sending_off" ? "sending-off" : "failed";
}
