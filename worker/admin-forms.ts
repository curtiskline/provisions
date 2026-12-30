// The operator's everyday actions as admin web pages (registered in worker/admin-pages.ts). There are
// exactly six, each calling the SAME function the command-line API calls (worker/admin-actions.ts):
// create a household, invite to a household nobody has joined, cancel an invitation, remove a member,
// sign a member out everywhere, revoke a member's Claude connector key. Nothing lower is touched.
//
// Every action is two POSTs to one path. The first (no `confirm=yes`) shows what will happen, to
// whom, and does nothing and logs nothing. The second (`confirm` exactly `yes`) performs it and shows
// the result in the same response. There are no redirects: a refreshed result re-sends the POST.
// Repeating is harmless for remove, cancel, sign out and revoke (the person or invitation is gone
// from the page's own list, so the repeat is the admin 404, or a plain "nothing to do"); a repeated
// create is refused (`owner_unusable`); a repeated invite adds a record that cannot be used, and it
// counts toward the day's ceiling. A GET on an action path is not in the table, so it is a 404.
//
// People are named by internal id in the posted form (`user=<user id>`, `invite=<invitation id>`),
// never by address, and the id is resolved ONLY against `householdDetail` of the household in the
// path: an id of another household, an unknown id or a malformed one is the admin 404 page and
// nothing happens. The create form and the invite form carry addresses typed by the operator in the
// POST body (never in a URL).
//
// Logging: one line per CONFIRMED request, done or refused (a no-op or a refusal carries counts only; a
// refusal the action gives no log descriptor for, such as a bad request, writes none),
// and never for a confirmation page. The line is { event: "admin_page", action, ...counts,
// household }, from the action's own log descriptor. Never an address, a name or the operator.
import { INVITE_TTL_MS, isHouseholdId } from "../shared/household-rules.ts";
import { MAX_PAGE_INVITES_PER_DAY } from "../shared/limits.ts";
import {
  type ActionDeps,
  type ActionLog,
  type CreateHouseholdError,
  type CreateInvitationResult,
  cancelInviteAction,
  createHouseholdAction,
  endSessionsAction,
  inviteAction,
  MAX_CREATE_ADDRESSES,
  parseAddress,
  removeMemberAction,
  revokeConnectorKeyAction,
} from "./admin-actions.ts";
import type { AdminContext, AdminHandler } from "./admin-pages.ts";
import {
  dayOfMs,
  esc,
  htmlResponse,
  layout,
  type NavKey,
  notFoundPage,
  notice,
  postForm,
  table,
  textArea,
  textInput,
} from "./admin-render.ts";
import { type HouseholdDetail, householdDetail, type MemberDetail } from "./admin-stats.ts";
import { siteAddress } from "./email/invitation.ts";
import { existingHouseholdId, type HouseholdId } from "./household-ref.ts";
import { operatorInvitesSince } from "./households.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** An internal id (a user id or an invitation id): letters, digits, hyphen, underscore. Checked before any query. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_NAME_FIELD = 200;
const MAX_ADDRESSES_FIELD = 4000;
const MAX_ADDRESS_FIELD = 254;

// ---- small shared pieces ----------------------------------------------------------------------------

/** One form field: present, a string, and no longer than `max`; else null. */
export function field(form: URLSearchParams | undefined, name: string, max: number): string | null {
  const value = form?.get(name);
  return typeof value === "string" && value.length <= max ? value : null;
}

export const confirmed = (form: URLSearchParams | undefined) => form?.get("confirm") === "yes";

/**
 * What the actions get. `origin` only becomes the base URL and trusted origin of the Better Auth
 * handle `endSessionsAction` builds (to delete a person's sessions); no link or cookie is made from
 * it here. It must never be the admin host name, so it is the app's own address (APP_URL) when that
 * is set and valid, and the request's origin only when it is not.
 */
export function depsOf(ctx: AdminContext): ActionDeps {
  return {
    env: ctx.env,
    origin: siteAddress(ctx.env.APP_URL) ?? ctx.url.origin,
    waitUntil: ctx.waitUntil,
  };
}

/** The one line for a performed action. Counts and the household id only. */
export function logAction(action: string, log: ActionLog | undefined, household?: string): void {
  if (log === undefined) return;
  const id = log.household ?? household;
  console.log(
    JSON.stringify({
      event: "admin_page",
      action,
      ...log.counts,
      ...(id ? { household: id } : {}),
    }),
  );
}

export const fail = (ctx: AdminContext) => notFoundPage({ env: ctx.env, operator: ctx.operator });

function respond(
  ctx: AdminContext,
  title: string,
  body: string,
  status = 200,
  current: NavKey = "households",
): Response {
  return htmlResponse(
    layout({ env: ctx.env, operator: ctx.operator, title, current, body }),
    status,
  );
}

export const paragraphs = (lines: string[]) => lines.map((l) => `<p>${esc(l)}</p>`).join("");
export const back = (href: string, text: string) => `<p><a href="${href}">${esc(text)}</a></p>`;

export type Confirm = {
  title: string;
  /** The navigation link to mark as the current page (default: Households). */
  current?: NavKey;
  lines: string[];
  action: string;
  hidden: [string, string][];
  button: string;
  danger?: boolean;
  backHref: string;
  /** Extra markup after the sentences (a table of addresses, a notice). */
  extra?: string;
};

/** The confirmation page every action uses: says what will happen, and does nothing. */
export function confirmPage(ctx: AdminContext, c: Confirm): Response {
  const body =
    `<h1>${esc(c.title)}</h1>${paragraphs(c.lines)}${c.extra ?? ""}` +
    `<div class="row">${postForm(c.action, [...c.hidden, ["confirm", "yes"]], c.button, {
      primary: true,
      ...(c.danger ? { danger: true } : {}),
    })}<a href="${c.backHref}">Back</a></div>`;
  return respond(ctx, c.title, body, 200, c.current);
}

export type Result = {
  title: string;
  current?: NavKey;
  kind: "info" | "warning" | "error";
  message: string;
  status: number;
  backHref: string;
  backLabel: string;
  extra?: string;
};

/** The result page every action uses. */
export function resultPage(ctx: AdminContext, r: Result): Response {
  const body =
    `<h1>${esc(r.title)}</h1>${notice(r.kind, r.message)}${r.extra ?? ""}` +
    back(r.backHref, r.backLabel);
  return respond(ctx, r.title, body, r.status, r.current);
}

/** Refuses an invitation request over the day's ceiling: nothing is made. */
function ceilingPage(
  ctx: AdminContext,
  counted: number,
  adding: number,
  backHref: string,
): Response {
  return resultPage(ctx, {
    title: "Daily limit reached",
    kind: "error",
    message:
      `The day's ceiling on invitation requests from these pages is reached: ${counted} ` +
      `${counted === 1 ? "request was" : "requests were"} counted in the last 24 hours, the ceiling is ` +
      `${MAX_PAGE_INVITES_PER_DAY}, and this would add ${adding}. Nothing was made. ` +
      "The command-line tool is not limited.",
    status: 429,
    backHref,
    backLabel: "Back",
  });
}

/**
 * True (with the count) when `adding` more invitation requests would pass the ceiling.
 * The count is of operator invitations from ANY source, so heavy command-line use in the same day
 * can stop the pages (the command-line tool itself is never limited), and a first-household step can
 * exceed the ceiling once.
 */
async function overCeiling(ctx: AdminContext, adding: number): Promise<number | null> {
  const counted = await operatorInvitesSince(ctx.env.DB, Date.now() - DAY_MS);
  return counted + adding > MAX_PAGE_INVITES_PER_DAY ? counted : null;
}

/** The household in the path, as D1 shows it, or null (unknown or malformed). Reaches no household object. */
async function householdOf(
  ctx: AdminContext,
): Promise<{ id: HouseholdId; detail: HouseholdDetail } | null> {
  const raw = ctx.params.id;
  if (raw === undefined || !isHouseholdId(raw)) return null;
  const hid = await existingHouseholdId(ctx.env.DB, raw);
  if (hid === null) return null;
  const detail = await householdDetail(ctx.env.DB, hid, Date.now());
  return detail === null ? null : { id: hid, detail };
}

/** The member or invitation the posted id names, among THIS household's own, or null. */
function resolvePerson(
  detail: HouseholdDetail,
  kind: "user" | "invite",
  form: URLSearchParams | undefined,
): { email: string; member?: MemberDetail } | null {
  const id = field(form, kind, 64);
  if (id === null || !ID_PATTERN.test(id)) return null;
  if (kind === "user") {
    const member = detail.members.find((m) => m.userId === id);
    // A member whose user row has no address cannot be named to an action: command-line tool only.
    return member === undefined || member.email === "" ? null : { email: member.email, member };
  }
  const invitation = detail.invitations.find((i) => i.id === id);
  return invitation === undefined ? null : { email: invitation.email };
}

const NOT_EMAILED: Record<string, string> = {
  "no-site-address": "not emailed: the app's address (APP_URL) is not set",
  "sending-off": "not emailed: email sending is off",
  failed: "not emailed: the email service did not accept it",
  "refused-name": "not emailed: the household's name cannot go in an email",
  "not-listed": "not emailed: the address is not on the allow list",
  "address-limit": "not emailed: this address has already had its invitation emails for the day",
};
const notEmailedWords = (reason: string) => NOT_EMAILED[reason] ?? "not emailed";

/** A sentence about email when the settings already say no email can go out; else null. */
function emailSettingNote(ctx: AdminContext): string | null {
  if (ctx.env.EMAIL_SENDING === "off") {
    return "Email sending is off, so no email will be sent. The invitations are still made.";
  }
  if (siteAddress(ctx.env.APP_URL) === null) {
    return "The app's address (APP_URL) is not set, so no email will be sent. The invitations are still made.";
  }
  return null;
}

// ---- the actions on one household's page ------------------------------------------------------------

export type PersonAction = {
  /** The name in the log line. */
  name: string;
  /** The path after /admin/households/:id/. */
  path: string;
  /** Which posted id names the subject. */
  kind: "user" | "invite";
  button: string;
  danger?: boolean;
  confirm(
    who: { email: string; member?: MemberDetail },
    detail: HouseholdDetail,
  ): { title: string; lines: string[] };
  run(
    deps: ActionDeps,
    household: HouseholdId,
    email: string,
  ): Promise<{ log?: ActionLog; result: Omit<Result, "title" | "backHref" | "backLabel"> }>;
};

export const info = (message: string, status = 200) => ({ kind: "info" as const, message, status });
export const problem = (message: string, status: number) => ({
  kind: "error" as const,
  message,
  status,
});
export const BAD = problem("That request could not be understood. Nothing was changed.", 400);

/** Every action that names a person on a household's page (the invite and create forms are their own handlers). */
export const PERSON_ACTIONS: PersonAction[] = [];

function personHandler(spec: PersonAction): AdminHandler {
  PERSON_ACTIONS.push(spec);
  return async (ctx) => {
    const found = await householdOf(ctx);
    if (found === null) return fail(ctx);
    const who = resolvePerson(found.detail, spec.kind, ctx.form);
    if (who === null) return fail(ctx);
    const base = `/admin/households/${found.id}`;
    if (!confirmed(ctx.form)) {
      const text = spec.confirm(who, found.detail);
      return confirmPage(ctx, {
        ...text,
        action: `${base}/${spec.path}`,
        hidden: [[spec.kind, field(ctx.form, spec.kind, 64) ?? ""]],
        button: spec.button,
        ...(spec.danger ? { danger: true } : {}),
        backHref: base,
      });
    }
    const done = await spec.run(depsOf(ctx), found.id, who.email);
    logAction(spec.name, done.log, found.id);
    return resultPage(ctx, {
      title: spec.button,
      ...done.result,
      backHref: base,
      backLabel: `Back to ${found.detail.household.name}`,
    });
  };
}

/** Who takes over when this member is removed, in the words the confirmation uses. */
function successionLine(member: MemberDetail, detail: HouseholdDetail): string {
  const others = detail.members.filter((m) => m.userId !== member.userId);
  if (others.length === 0) {
    return "They are the last member. The household stays, with nobody in it, and its list is kept. You can invite someone into it from its page.";
  }
  if (member.role !== "owner") return "They are not the owner, so the owner stays the same.";
  if (others.some((m) => m.role === "owner")) {
    return "They are an owner, and another owner remains.";
  }
  const next = [...others].sort(
    (a, b) => a.joinedAt - b.joinedAt || (a.userId < b.userId ? -1 : 1),
  )[0] as MemberDetail;
  return `They are the owner. The member who joined earliest, ${next.email}, becomes the owner.`;
}

const cancelInvitation = personHandler({
  name: "cancel_invitation",
  path: "cancel-invitation",
  kind: "invite",
  button: "Cancel invitation",
  danger: true,
  confirm: (who, detail) => ({
    title: "Cancel this invitation?",
    lines: [
      `The invitation for ${who.email} to join ${detail.household.name} will stop working.`,
      "Every waiting invitation for this address in this household is cancelled, not only this one.",
      "Nothing else changes.",
    ],
  }),
  async run(deps, household, email) {
    const r = await cancelInviteAction(deps, household, email);
    if (r.ok) {
      return {
        log: r.log,
        result: info(
          r.cancelled === 1
            ? `Cancelled. The invitation for ${email} no longer works.`
            : `Cancelled. The ${r.cancelled} invitations for ${email} no longer work.`,
        ),
      };
    }
    if (r.error === "bad_request") return { result: BAD };
    return {
      log: r.log,
      result: info("Nothing to cancel: that invitation is no longer waiting."),
    };
  },
});

const removeMember = personHandler({
  name: "remove_member",
  path: "remove-member",
  kind: "user",
  button: "Remove member",
  danger: true,
  confirm: (who, detail) => ({
    title: "Remove this member?",
    lines: [
      `Remove ${who.email} from ${detail.household.name}?`,
      "They lose access to this household's list at once. Their account is deleted, so they are signed out on every device, their pending sign-in codes stop working, and their Claude connector key stops working.",
      "Invitations they sent are cancelled. Waiting invitations for their address are cancelled too (invitations that could never be used are left as they are).",
      "The household's list is not changed.",
      who.member ? successionLine(who.member, detail) : "",
    ].filter((l) => l !== ""),
  }),
  async run(deps, household, email) {
    const r = await removeMemberAction(deps, household, email);
    if (r.ok)
      return { log: r.log, result: info(`Removed. ${email} no longer belongs to this household.`) };
    if (r.error === "bad_request") return { result: BAD };
    return { log: r.log, result: info("Nothing to remove: they are no longer a member.") };
  },
});

const signOut = personHandler({
  name: "sign_out",
  path: "sign-out",
  kind: "user",
  button: "Sign out everywhere",
  confirm: (who, detail) => ({
    title: "Sign this person out everywhere?",
    lines: [
      `Sign ${who.email} out of every device they are signed in on. They are a member of ${detail.household.name}.`,
      "They can sign in again with a new code sent to their address. Only their sign-ins end: their account, their household and its list stay as they are.",
    ],
  }),
  async run(deps, _household, email) {
    const r = await endSessionsAction(deps, email);
    if (r.ok) {
      return {
        log: r.log,
        result: info(
          `Signed out. Every device of ${email} is signed out; they can sign in again with a new code.`,
        ),
      };
    }
    if (r.error === "not_configured") {
      return {
        result: problem(
          "Signing people out is not available: this deployment's sign-in secret is not set up. Nothing was changed.",
          503,
        ),
      };
    }
    return { result: BAD };
  },
});

const revokeKey = personHandler({
  name: "revoke_key",
  path: "revoke-key",
  kind: "user",
  button: "Revoke connector key",
  danger: true,
  confirm: (who, detail) => ({
    title: "Revoke this connector key?",
    lines: [
      `Revoke the Claude connector key of ${who.email} in ${detail.household.name}.`,
      "Claude can no longer reach the household's list with that key. They can make a new key in the app.",
    ],
  }),
  async run(deps, household, email) {
    const r = await revokeConnectorKeyAction(deps, household, email);
    if (!r.ok) return { result: BAD };
    return {
      log: r.log,
      result: info(r.revoked ? "Revoked. That key no longer works." : "They had no connector key."),
    };
  },
});

// ---- invite to a household nobody has joined --------------------------------------------------------

const invite: AdminHandler = async (ctx) => {
  const found = await householdOf(ctx);
  if (found === null) return fail(ctx);
  const { detail } = found;
  const base = `/admin/households/${found.id}`;
  const done = (r: Omit<Result, "title" | "backHref" | "backLabel">) =>
    resultPage(ctx, {
      title: "Invite someone",
      ...r,
      backHref: base,
      backLabel: `Back to ${detail.household.name}`,
    });
  const typed = field(ctx.form, "email", MAX_ADDRESS_FIELD);
  const email = parseAddress(typed);
  if (typed === null || email === null) return done(BAD);
  // Members invite people themselves from the app; the operator's invitation is only for a household
  // nobody has joined. Refused here too (and by the action), so the form never promises it.
  const hasMembers = detail.members.length > 0;
  const refusal = problem(
    "This household has members, so the operator cannot invite into it. Members invite people themselves from the app's Household screen. Nothing was made.",
    409,
  );
  if (!confirmed(ctx.form)) {
    if (hasMembers) return done(refusal);
    const counted = await overCeiling(ctx, 1);
    if (counted !== null) return ceilingPage(ctx, counted, 1, base);
    const days = Math.round(INVITE_TTL_MS / DAY_MS);
    const mail = emailSettingNote(ctx);
    return confirmPage(ctx, {
      title: "Invite this person?",
      lines: [
        `Invite ${email} to join ${detail.household.name}.`,
        mail ??
          "An invitation email will be sent to that address, unless the allow list or the address's daily limit on invitation emails stops it.",
        `The invitation ends ${days} days after it is made.`,
      ],
      action: `${base}/invite`,
      hidden: [["email", email]],
      button: "Send invitation",
      backHref: base,
    });
  }
  const counted = await overCeiling(ctx, 1);
  if (counted !== null) return ceilingPage(ctx, counted, 1, base);
  const r = await inviteAction(depsOf(ctx), found.id, email);
  logAction("invite", r.log, found.id);
  if (!r.ok) {
    if (r.error === "has_members") return done(refusal);
    if (r.error === "bad_request") return done(BAD);
    if (r.error === "limit") {
      return done(
        problem(
          "This household already has as many invitations as it may hold. Nothing was made.",
          409,
        ),
      );
    }
    return done(problem("That household no longer exists. Nothing was made.", 404));
  }
  const parts: string[] = [];
  if (!r.usable) {
    parts.push(
      `An invitation record was made for ${email}, but it cannot be used: the address was already invited or is already a member.`,
    );
  } else if (r.emailed) {
    parts.push(`Invited. An invitation email went to ${email}.`);
  } else {
    parts.push(`Invited, but ${notEmailedWords(r.reason)}.`);
  }
  if (r.usable && !r.listed) {
    parts.push(
      "The allow list does not name this address, so they could not sign in until it does.",
    );
  }
  if (r.expiryLookupFailed) {
    parts.push("The invitation was made but its end date could not be read.");
  } else if (r.expiresAt !== null) {
    parts.push(`It ends on ${dayOfMs(r.expiresAt)}.`);
  }
  return done(info(parts.join(" ")));
};

// ---- create a household -----------------------------------------------------------------------------

export const CREATE_ERRORS: Record<CreateHouseholdError, { message: string; status: number }> = {
  invalid_name: {
    message:
      "That name cannot be used. A household name is short plain text, without links or markup.",
    status: 400,
  },
  no_addresses: {
    message: "Add at least one address. The first one becomes the owner.",
    status: 400,
  },
  too_many_addresses: {
    message: `Give at most ${MAX_CREATE_ADDRESSES} addresses. Members can invite others from the app once the household exists.`,
    status: 400,
  },
  invalid_address: {
    message: "One of the addresses is not an acceptable email address. Check each line.",
    status: 400,
  },
  owner_unusable: {
    message:
      "The first address cannot own a new household: it is already a member of a household or already holds an operator invitation. Nothing was made. Put a different address first. If you just tried to make this household, it may already exist: look at the Households page.",
    status: 409,
  },
  holds_earlier_list: {
    message:
      "This would be the deployment's first household, and the list storage it would use already holds an earlier list that must not be reused. Nothing was made. Use the command-line tool to look at it.",
    status: 409,
  },
  rollback_failed: {
    message:
      "The household could not be finished and could not be fully taken back, so a half-made household may remain. Run the command-line tool's check, and look at the Households page.",
    status: 500,
  },
  internal: {
    message:
      "Something went wrong and the household was taken back. Nothing was made. Try again, or use the command-line tool.",
    status: 500,
  },
};

function createFormHtml(name: string, addresses: string, error?: string): string {
  return (
    "<h1>New household</h1>" +
    (error ? notice("error", error) : "") +
    paragraphs([
      "The first address becomes the owner. Every address gets an invitation email (when email sending is on). Give one address per line, at most " +
        `${MAX_CREATE_ADDRESSES}.`,
    ]) +
    postForm("/admin/households/new", [], "Review", {
      primary: true,
      fields:
        textInput("name", "Household name", name, {
          id: "household-name",
          maxLength: MAX_NAME_FIELD,
          required: true,
        }) +
        textArea("addresses", "Addresses, one per line", addresses, {
          id: "household-addresses",
          maxLength: MAX_ADDRESSES_FIELD,
          required: true,
        }),
    }) +
    back("/admin/households", "All households")
  );
}

export const newHouseholdForm: AdminHandler = (ctx) =>
  respond(ctx, "New household", createFormHtml("", ""));

const OUTCOME_WORDS: Record<CreateInvitationResult["outcome"], string> = {
  emailed: "emailed",
  void: "cannot be used: already invited or already a member",
  "not-emailed": "not emailed",
};

export const createHousehold: AdminHandler = async (ctx) => {
  const name = field(ctx.form, "name", MAX_NAME_FIELD);
  const text = field(ctx.form, "addresses", MAX_ADDRESSES_FIELD);
  const list = (text ?? "")
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const again = (code: CreateHouseholdError) => {
    const e = CREATE_ERRORS[code];
    return respond(
      ctx,
      "New household",
      createFormHtml(name ?? "", list.join("\n"), e.message),
      e.status,
    );
  };
  // Light checks only: the action does the real validation.
  if (name === null) return again("invalid_name");
  if (list.length === 0) return again("no_addresses");
  if (list.length > MAX_CREATE_ADDRESSES) return again("too_many_addresses");
  const distinct = new Set(list.map((a) => a.toLowerCase())).size;
  const counted = await overCeiling(ctx, distinct);
  if (counted !== null) return ceilingPage(ctx, counted, distinct, "/admin/households/new");
  if (!confirmed(ctx.form)) {
    const mail = emailSettingNote(ctx);
    const [owner, ...others] = list as [string, ...string[]];
    return confirmPage(ctx, {
      title: "Make this household?",
      lines: [
        `A household called ${name} will be made.`,
        `The owner will be ${owner}.`,
        others.length > 0 ? `Also invited: ${others.join(", ")}.` : "Nobody else is invited.",
        mail ?? `Up to ${distinct} invitation ${distinct === 1 ? "email" : "emails"} will be sent.`,
      ],
      action: "/admin/households/new",
      hidden: [
        ["name", name],
        ["addresses", list.join("\n")],
      ],
      button: "Make household",
      backHref: "/admin/households/new",
    });
  }
  const r = await createHouseholdAction(depsOf(ctx), name, list);
  logAction("create_household", r.log);
  if (!r.ok) return again(r.error);
  const idOk = isHouseholdId(r.id);
  const rows = r.invitations.map((i) => [
    i.email,
    i.outcome === "not-emailed" ? notEmailedWords(i.reason) : OUTCOME_WORDS[i.outcome],
  ]);
  return respond(
    ctx,
    "Household made",
    `<h1>Household made</h1>${notice("info", "The household was made and its list is ready.")}` +
      (idOk
        ? `<p><a href="/admin/households/${r.id}">${esc(r.name)}</a></p>`
        : `<p>${esc(r.name)}</p>`) +
      table("invitations", "Invitations", [{ label: "Address" }, { label: "Outcome" }], rows) +
      back("/admin/households", "All households"),
  );
};

export const householdActions = { cancelInvitation, removeMember, signOut, revokeKey, invite };
