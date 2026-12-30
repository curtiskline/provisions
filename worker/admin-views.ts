// The operator's read-only admin pages (registered in worker/admin-pages.ts). Counts and dates
// only: every figure comes from worker/admin-stats.ts, and these handlers never read the
// `session` table or a household object themselves. Nothing here prints an item name, a note, a
// store name, an IP address or a browser description, and nothing is logged.
import { isHouseholdId } from "../shared/household-rules.ts";
import type { AdminContext, AdminHandler } from "./admin-pages.ts";
import {
  type Cell,
  cssResponse,
  dayOfMs,
  defs,
  esc,
  htmlResponse,
  humanBytes,
  layout,
  notFoundPage,
  notice,
  postForm,
  raw,
  table,
  textInput,
} from "./admin-render.ts";
import {
  countsFor,
  deploymentTotals,
  type HouseholdDetail,
  householdDetail,
  householdRows,
  type MemberDetail,
} from "./admin-stats.ts";
import type { HouseholdCounts } from "./household.ts";
import { countActiveLinks } from "./invite-links.ts";
import { APP_VERSION } from "./version.ts";

const NOT_AVAILABLE = "not available";
const LAST_ACTIVE_NOTE_HOUSEHOLDS =
  '"Items added" counts every time something was put on the list, including things later removed, and does not include imported history. "Last active" is the most recent day someone in the household used the app (UTC). It can trail real use by up to a day, and it shows no date when nobody is signed in on any device.';
const LAST_ACTIVE_NOTE_PEOPLE =
  '"Last active" is the most recent day the person used the app (UTC). It comes from their sign-in record, so it can trail real use by up to a day, and it shows no date after they sign out or are signed out.';

const fail = (ctx: AdminContext) => notFoundPage({ env: ctx.env, operator: ctx.operator });
const page = (ctx: AdminContext, title: string, current: "overview" | "households", body: string) =>
  htmlResponse(layout({ env: ctx.env, operator: ctx.operator, title, current, body }));

const link = (href: string, text: string): Cell => raw(`<a href="${esc(href)}">${esc(text)}</a>`);

/** A household's page address, only from an id that passed the same check the route uses. */
const householdLink = (id: string, text: string): Cell =>
  isHouseholdId(id) ? link(`/admin/households/${id}`, text) : text;

const onOff = (on: boolean) => (on ? "on" : "off");
const orNotSet = (value: string | undefined) => (value?.trim() ? value.trim() : "not set");

export const overview: AdminHandler = async (ctx) => {
  const { env } = ctx;
  const now = Date.now();
  const [totals, activeLinks] = await Promise.all([
    deploymentTotals(env.DB, now),
    countActiveLinks(env.DB, now),
  ]);
  const allowList = (env.ALLOWED_EMAILS ?? "").trim() !== "";
  const warning =
    env.ADMIN_SIGN_IN_CODES === "on"
      ? notice(
          "warning",
          "WARNING: the helper setting that lets the operator obtain sign-in codes is on. It should be off except while rescuing someone.",
        )
      : "";
  const body =
    "<h1>Overview</h1>" +
    warning +
    "<h2>Totals</h2>" +
    defs([
      ["Households", String(totals.households)],
      ["People", String(totals.people)],
      ["Active in the last 7 days", String(totals.active7)],
      ["Active in the last 30 days", String(totals.active30)],
      ["Invitations waiting", String(totals.invitationsWaiting)],
      ["Invite links", `${activeLinks} active`],
      ["Sign-in codes sent in the last 24 hours", String(totals.codesSent24h)],
    ]) +
    "<h2>Service</h2>" +
    defs(
      [
        ["Version", APP_VERSION],
        ["App address", orNotSet(env.APP_URL)],
        ["Email sending", onOff(env.EMAIL_SENDING !== "off")],
        ["Sender address", orNotSet(env.EMAIL_FROM)],
        ["Allow list", onOff(allowList)],
        ["Operator sign-in codes", onOff(env.ADMIN_SIGN_IN_CODES === "on")],
      ],
      "lines",
    ) +
    `<p><a href="/admin/households">Households</a> \u00b7 <a href="/admin/links">Invite links</a></p>`;
  return page(ctx, "Overview", "overview", body);
};

/** A plain positive integer with no leading zero ("01", "+1", "1.5", "1e1" are all refused). */
const PAGE_NUMBER = /^[1-9][0-9]{0,8}$/;

export const households: AdminHandler = async (ctx) => {
  const raw_ = ctx.url.searchParams.get("page");
  if (raw_ !== null && !PAGE_NUMBER.test(raw_)) return fail(ctx);
  const requested = raw_ === null ? 1 : Number(raw_);
  const now = Date.now();
  const result = await householdRows(ctx.env.DB, { page: requested }, now);
  if (result === null) return fail(ctx);
  const counts = await countsFor(
    ctx.env,
    ctx.env.DB,
    result.rows.map((r) => r.id),
  );
  const figure = (c: HouseholdCounts | null | undefined, pick: (c: HouseholdCounts) => number) =>
    c ? String(pick(c)) : NOT_AVAILABLE;
  let content: string;
  if (result.rows.length === 0) {
    content = "<p>No households yet.</p>";
  } else {
    content = table(
      "households",
      "Households",
      [
        { label: "Name" },
        { label: "Made on" },
        { label: "Members", numeric: true },
        { label: "Invitations waiting", numeric: true },
        { label: "Last active" },
        { label: "Items added", numeric: true },
        { label: "Known items", numeric: true },
        { label: "Stores", numeric: true },
      ],
      result.rows.map((r) => {
        const c = counts.get(r.id);
        return [
          householdLink(r.id, r.name),
          dayOfMs(r.createdAt),
          String(r.members),
          String(r.invitationsWaiting),
          r.lastActiveDay ?? "no date",
          figure(c, (x) => x.adds),
          figure(c, (x) => x.items),
          figure(c, (x) => x.stores),
        ];
      }),
    );
  }
  let pager = "";
  if (result.pages > 1) {
    const prev =
      result.page > 1 ? `<a href="/admin/households?page=${result.page - 1}">Previous</a>` : "";
    const next =
      result.page < result.pages
        ? `<a href="/admin/households?page=${result.page + 1}">Next</a>`
        : "";
    pager = `<p class="pager">${prev}<span>Page ${result.page} of ${result.pages}</span>${next}</p>`;
  }
  const body = `<h1>Households</h1><p><a href="/admin/households/new">New household</a></p>${content}${pager}<p class="note">${esc(LAST_ACTIVE_NOTE_HOUSEHOLDS)}</p>`;
  return page(ctx, "Households", "households", body);
};

/** The per-member buttons: each its own form with one hidden id, named for the person it acts on. */
function memberActions(householdId: string, m: MemberDetail): Cell {
  if (m.email === "") return "none";
  const base = `/admin/households/${householdId}`;
  const one = (path: string, label: string, danger = false) =>
    postForm(`${base}/${path}`, [["user", m.userId]], label, {
      danger,
      ariaLabel: `${label}: ${m.email}`,
    });
  return raw(
    `<div class="actions">${one("sign-out", "Sign out everywhere")}` +
      `${m.connectorKey === null ? "" : one("revoke-key", "Revoke connector key", true)}` +
      `${one("remove-member", "Remove", true)}</div>`,
  );
}

function membersTable(detail: HouseholdDetail): string {
  if (detail.members.length === 0) return "<p>No members.</p>";
  return table(
    "members",
    "Members",
    [
      { label: "Address" },
      { label: "Role" },
      { label: "Joined" },
      { label: "Last active" },
      { label: "Devices signed in", numeric: true },
      { label: "Claude connector", wrap: true },
      { label: "Actions", actions: true },
    ],
    detail.members.map((m) => [
      m.email === "" ? "no address" : m.email,
      m.role === "owner" ? "Owner" : "Member",
      dayOfMs(m.joinedAt),
      m.lastActiveDay ?? "no date",
      m.devices === 0 ? "none" : String(m.devices),
      m.connectorKey === null
        ? "none"
        : `key made ${dayOfMs(m.connectorKey.createdAt)}, ${
            m.connectorKey.lastUsedDay === null
              ? "never used"
              : `last used ${m.connectorKey.lastUsedDay}`
          }`,
      memberActions(detail.household.id, m),
    ]),
  );
}

const NO_ADDRESS_NOTE = "A member with no address can only be managed with the command-line tool.";
const UNUSABLE_NOTE =
  "An invitation marked 'cannot be used' was made for an address that was already invited or already a member. It still counts as waiting until it is cancelled or ends.";

function invitationsTable(detail: HouseholdDetail): string {
  if (detail.invitations.length === 0) return "<p>No invitations waiting.</p>";
  const note = detail.invitations.some((i) => !i.usable)
    ? `<p class="note">${esc(UNUSABLE_NOTE)}</p>`
    : "";
  return (
    table(
      "invitations",
      "Invitations waiting",
      [
        { label: "Address" },
        { label: "Sent on" },
        { label: "Ends on" },
        { label: "Status" },
        { label: "Sent by" },
        { label: "Actions", actions: true },
      ],
      detail.invitations.map((i) => [
        i.email,
        dayOfMs(i.createdAt),
        i.expiresAt === null ? "does not end" : dayOfMs(i.expiresAt),
        i.usable
          ? "waiting"
          : raw(
              `<span title="${esc("Made for an address that was already invited or already a member, so it can never be used.")}">cannot be used</span>`,
            ),
        i.byMember ? "a member" : "the operator",
        raw(
          `<div class="actions">${postForm(`/admin/households/${detail.household.id}/cancel-invitation`, [["invite", i.id]], "Cancel", { danger: true, ariaLabel: `Cancel invitation for ${i.email}` })}</div>`,
        ),
      ]),
    ) + note
  );
}

/** The operator may invite only into a household nobody has joined; members invite people themselves. */
function inviteSection(detail: HouseholdDetail): string {
  if (detail.members.length > 0) {
    return "<p>Members invite people themselves from the app's Household screen.</p>";
  }
  return (
    "<h2>Invite someone</h2>" +
    postForm(`/admin/households/${detail.household.id}/invite`, [], "Review invitation", {
      primary: true,
      fields: textInput("email", "Address to invite", "", {
        id: "invite-address",
        maxLength: 254,
        required: true,
      }),
    })
  );
}

export const householdPage: AdminHandler = async (ctx) => {
  const id = ctx.params.id;
  // The route only matches ids that passed isHouseholdId; check again before it reaches a link.
  if (id === undefined || !isHouseholdId(id)) return fail(ctx);
  const detail = await householdDetail(ctx.env.DB, id, Date.now());
  if (detail === null) return fail(ctx);
  const counts = (await countsFor(ctx.env, ctx.env.DB, [id])).get(id) ?? null;
  const countLines: [string, Cell][] = counts
    ? [
        ["Items added", String(counts.adds)],
        ["Known items", String(counts.items)],
        ["Stores", String(counts.stores)],
        ["Imported purchases", String(counts.purchases)],
        ["Changes", String(counts.sequence)],
        ["Size on disk", humanBytes(counts.bytes)],
      ]
    : [
        ["Items added", NOT_AVAILABLE],
        ["Known items", NOT_AVAILABLE],
        ["Stores", NOT_AVAILABLE],
        ["Imported purchases", NOT_AVAILABLE],
        ["Changes", NOT_AVAILABLE],
        ["Size on disk", NOT_AVAILABLE],
      ];
  const body =
    `<h1>${esc(detail.household.name)}</h1>` +
    `<p class="muted">Made on ${dayOfMs(detail.household.createdAt)}</p>` +
    `<p><a href="/admin/households">All households</a></p>` +
    "<h2>Counts</h2>" +
    defs(countLines) +
    "<h2>Members</h2>" +
    membersTable(detail) +
    (detail.members.some((m) => m.email === "")
      ? `<p class="note">${esc(NO_ADDRESS_NOTE)}</p>`
      : "") +
    `<p class="note">${esc(LAST_ACTIVE_NOTE_PEOPLE)}</p>` +
    "<h2>Invitations</h2>" +
    invitationsTable(detail) +
    inviteSection(detail);
  return page(ctx, detail.household.name, "households", body);
};

export const stylesheet: AdminHandler = () => cssResponse();
