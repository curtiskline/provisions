// The operator's invite link pages (registered in worker/admin-pages.ts): the list of links, making a
// link, and revoking one. They call the same actions as the command-line API (worker/admin-actions.ts)
// and use the confirmation pattern of worker/admin-forms.ts: the first POST (no `confirm=yes`) says
// what will happen and changes nothing; the second (`confirm` exactly `yes`) does it and shows the
// result in the same response. There are no redirects, so refreshing the result page of a new link
// sends the POST again and makes another link.
//
// The link is shown ONCE, on the result page of the second POST, in a block that one click selects
// (these pages carry no script). It is never logged and never listed again: only its hash is stored.
// A link is named in the path by its id only (the id passes ID_PATTERN before any query); an id that
// names no link is the admin 404 page.
//
// Logging: one line per CONFIRMED request, { event: "admin_page", action, ...counts }, from the
// action's own log descriptor. Never the link, the token or the operator.

import { INVITE_TTL_MS } from "../shared/household-rules.ts";
import {
  createLinkAction,
  getLinkAction,
  listLinksAction,
  revokeLinkAction,
} from "./admin-actions.ts";
import {
  BAD,
  confirmed,
  confirmPage,
  depsOf,
  fail,
  ID_PATTERN,
  info,
  logAction,
  paragraphs,
  problem,
  resultPage,
} from "./admin-forms.ts";
import type { AdminHandler } from "./admin-pages.ts";
import {
  type Cell,
  dayOfMs,
  esc,
  htmlResponse,
  layout,
  postForm,
  raw,
  table,
} from "./admin-render.ts";
import { parseAllowList } from "./allowlist.ts";
import { LINK_LIST_LIMIT, LINK_MAX_USES, LINK_TTL_MS, type LinkRow } from "./invite-links.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS = Math.round(LINK_TTL_MS / DAY_MS);
const WAIT_DAYS = Math.round(INVITE_TTL_MS / DAY_MS);

/** Whether the allow-list is in force (a non-empty list): only then does it limit who can use a link. */
const listIsSet = (raw: string | undefined | null) => parseAllowList(raw).size > 0;

/** What a link does to an address that is already known, and what the allow-list does (when set). */
const WHO_CAN = (allowList: string | undefined | null) =>
  "Someone who already has an account or a waiting invitation is not given a new household: they just sign in." +
  (listIsSet(allowList) ? " Addresses that are not on the allow-list cannot use the link." : "");

const STATUS_WORDS: Record<LinkRow["status"], string> = {
  active: "active",
  expired: "expired",
  "used-up": "used up",
  revoked: "revoked",
};

const RULES = (allowList: string | undefined | null) => [
  `Each link lasts ${DAYS} days and can start up to ${LINK_MAX_USES} households. ` +
    "Whoever uses it enters an email address and a household name, and becomes the owner of the " +
    "household they make. " +
    WHO_CAN(allowList),
  "A use is taken when someone submits an address that gets a household (before they sign in), " +
    "and is given back if the household cannot be made; an address that already has an account or " +
    "a waiting invitation uses nothing. " +
    `The invitation made this way waits ${WAIT_DAYS} days. During that time your own invitation, or a new household, for that same address cannot be used until you cancel the waiting invitation from that household's page.`,
  "The link is shown once, when you make it: copy it then.",
];

export const linksPage: AdminHandler = async (ctx) => {
  const { links } = await listLinksAction(depsOf(ctx));
  const rows = links.map((l): Cell[] => [
    dayOfMs(l.createdAt),
    dayOfMs(l.expiresAt),
    `${l.uses} of ${l.maxUses}`,
    STATUS_WORDS[l.status],
    l.status === "active"
      ? raw(
          `<div class="actions">${postForm(`/admin/links/${l.id}/revoke`, [], "Revoke", {
            danger: true,
            ariaLabel: `Revoke the link made on ${dayOfMs(l.createdAt)}`,
          })}</div>`,
        )
      : "none",
  ]);
  const body =
    "<h1>Invite links</h1>" +
    paragraphs(RULES(ctx.env.ALLOWED_EMAILS)) +
    postForm("/admin/links/new", [], "Make an invite link", { primary: true }) +
    "<h2>Links</h2>" +
    (rows.length === 0
      ? "<p>No invite links yet.</p>"
      : table(
          "links",
          "Invite links",
          [
            { label: "Created" },
            { label: "Expires" },
            { label: "Used" },
            { label: "Status" },
            { label: "Actions", actions: true },
          ],
          rows,
        )) +
    (links.length >= LINK_LIST_LIMIT
      ? `<p>Only the newest ${LINK_LIST_LIMIT} links are shown.</p>`
      : "");
  return htmlResponse(
    layout({
      env: ctx.env,
      operator: ctx.operator,
      title: "Invite links",
      current: "links",
      body,
    }),
  );
};

const NO_SITE = problem(
  "The app's address (APP_URL) is not set, so there is no address to put in a link. Nothing was made. Set APP_URL, then try again.",
  409,
);

export const newLink: AdminHandler = async (ctx) => {
  const backHref = "/admin/links";
  const done = (r: { kind: "info" | "warning" | "error"; message: string; status: number }) =>
    resultPage(ctx, {
      title: "Invite link",
      current: "links",
      ...r,
      backHref,
      backLabel: "Back to invite links",
    });
  if (!confirmed(ctx.form)) {
    return confirmPage(ctx, {
      title: "Make an invite link?",
      current: "links",
      lines: [
        `The link will last ${DAYS} days and can start up to ${LINK_MAX_USES} households.`,
        "Whoever uses it becomes the owner of the household they make.",
        WHO_CAN(ctx.env.ALLOWED_EMAILS),
        "The link is shown once, on the next page. Copy it then: it cannot be shown again.",
      ],
      action: "/admin/links/new",
      hidden: [],
      button: "Make link",
      backHref,
    });
  }
  const r = await createLinkAction(depsOf(ctx));
  if (!r.ok) return done(NO_SITE);
  logAction("create_link", r.log);
  return resultPage(ctx, {
    title: "Invite link made",
    current: "links",
    kind: "info",
    message: `The link was made. It is shown only now and will not be shown again: copy it before you leave this page. It works until ${dayOfMs(r.expiresAt)} and for up to ${r.maxUses} households.`,
    status: 200,
    // Escaped once, here: `extra` is markup.
    extra: `<p><code class="link">${esc(r.url)}</code></p>`,
    backHref,
    backLabel: "Back to invite links",
  });
};

export const revokeLink: AdminHandler = async (ctx) => {
  const id = ctx.params.id;
  if (id === undefined || !ID_PATTERN.test(id)) return fail(ctx);
  const { link } = await getLinkAction(depsOf(ctx), id);
  if (link === null) return fail(ctx);
  const backHref = "/admin/links";
  const made = dayOfMs(link.createdAt);
  if (!confirmed(ctx.form)) {
    return confirmPage(ctx, {
      title: "Revoke this invite link?",
      current: "links",
      lines: [
        `The link made on ${made} will stop working at once. It has been used ${link.uses} of ${link.maxUses} times.`,
        "Households already made from it stay. People who already entered their address can still finish signing in. Nobody new can use the link.",
      ],
      action: `/admin/links/${id}/revoke`,
      hidden: [],
      button: "Revoke link",
      danger: true,
      backHref,
    });
  }
  const r = await revokeLinkAction(depsOf(ctx), id);
  if (!r.ok && r.error === "bad_request") {
    return resultPage(ctx, {
      title: "Revoke link",
      current: "links",
      ...BAD,
      backHref,
      backLabel: "Back to invite links",
    });
  }
  logAction("revoke_link", r.log);
  if (!r.ok) return fail(ctx);
  return resultPage(ctx, {
    title: "Revoke link",
    current: "links",
    ...info(
      r.revoked
        ? `Revoked. The link made on ${made} no longer works.`
        : "Nothing to do: that link was already revoked.",
    ),
    backHref,
    backLabel: "Back to invite links",
  });
};
