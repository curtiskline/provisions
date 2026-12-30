// HTML building for the operator's admin pages (worker/admin-views.ts uses it). Counts and dates
// only: nothing here knows how to print an item, a note, a store name, an address of a device or a
// browser. Every value that came from a person or a setting goes through `esc` at the point of
// output; attribute values are double-quoted. The pages load no script and carry no inline style.
//
// For later units (forms, confirmation and result pages): `layout` wraps any body; `notice` is a
// status block; `table` and `defs` build the tables and figure lists; `esc` escapes text; `raw`
// marks markup that is already safe so `table` does not escape it again; `htmlResponse` and
// `cssResponse` make the responses (the gate adds ADMIN_HEADERS); `notFoundPage` is the 404 page.
import { escapeHtml } from "../shared/html.ts";
import type { Env } from "./env.ts";

export const esc = escapeHtml;

/** Markup that is already safe: built by this file from escaped parts. */
export type Safe = { readonly html: string };
export const raw = (html: string): Safe => ({ html });
/** A table cell: plain text (escaped on output) or safe markup. */
export type Cell = string | Safe;
const cellHtml = (c: Cell): string => (typeof c === "string" ? esc(c) : c.html);

/** The app's name as worker/privacy.ts works it out. */
export const appNameOf = (env: Pick<Env, "APP_NAME">): string =>
  (env.APP_NAME ?? "").trim() || "Provisions";

/** A time in milliseconds as a UTC day, "YYYY-MM-DD". */
export function dayOfMs(ms: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "unknown";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString().slice(0, 10);
}

/** A byte count for people: "512 B", "1.2 KB", "3.4 MB"; "unknown" for a value that is not a count. */
export function humanBytes(bytes: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  // Round first, so a value that would print as 1024.0 moves up to the next unit.
  while (Math.round(value * 10) / 10 >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

export type NavKey = "overview" | "households" | "links";
const NAV: { key: NavKey; href: string; label: string }[] = [
  { key: "overview", href: "/admin/", label: "Overview" },
  { key: "households", href: "/admin/households", label: "Households" },
  { key: "links", href: "/admin/links", label: "Invite links" },
];

export type LayoutOptions = {
  env: Pick<Env, "APP_NAME">;
  operator: string;
  /** The page's own name, used in the title and (by the caller) the heading. */
  title: string;
  /** Which navigation link is the current page; none for a 404. */
  current?: NavKey;
  /** The markup inside <main>, including the one <h1>. */
  body: string;
};

/** The one layout every admin page shares. */
export function layout(o: LayoutOptions): string {
  const app = esc(`${appNameOf(o.env)} admin`);
  const nav = NAV.map(
    (n) => `<a href="${n.href}"${n.key === o.current ? ' aria-current="page"' : ""}>${n.label}</a>`,
  ).join("");
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex">` +
    `<title>${esc(o.title)} \u00b7 ${app}</title>` +
    `<link rel="stylesheet" href="/admin/admin.css"></head><body>` +
    `<header class="top"><strong class="brand">${app}</strong>` +
    `<nav aria-label="Admin">${nav}</nav>` +
    `<span class="who">${esc(o.operator)} <a href="/cdn-cgi/access/logout">Sign out</a></span></header>` +
    `<main>${o.body}</main></body></html>`
  );
}

/** A coloured-by-class block for a message. `kind` picks the style: info, warning or error. */
export function notice(kind: "info" | "warning" | "error", html: Cell): string {
  const role = kind === "info" ? "status" : "alert";
  return `<p class="notice ${kind}" role="${role}">${cellHtml(html)}</p>`;
}

/** `wrap`: a cell of running text that may take two lines (the other cells never wrap). */
export type Column = { label: string; numeric?: boolean; actions?: boolean; wrap?: boolean };

/** A real table; `id` is a constant slug the caller passes (unique on the page). It has a caption, header cells with scope, and its own sideways-scrolling container. */
export function table(id: string, caption: string, columns: Column[], rows: Cell[][]): string {
  const head = columns
    .map((c) => `<th scope="col"${c.numeric ? ' class="num"' : ""}>${esc(c.label)}</th>`)
    .join("");
  const body = rows
    .map((row) => {
      const cells = row.map((cell, i) => {
        const col = columns[i];
        const cls = col?.numeric
          ? ' class="num"'
          : col?.actions
            ? ' class="acts"'
            : col?.wrap
              ? ' class="wrap"'
              : "";
        // The first cell names the row.
        return i === 0
          ? `<th scope="row">${cellHtml(cell)}</th>`
          : `<td${cls}>${cellHtml(cell)}</td>`;
      });
      return `<tr>${cells.join("")}</tr>`;
    })
    .join("");
  return (
    `<div class="scroll" tabindex="0" role="region" aria-labelledby="${id}-caption">` +
    `<table><caption id="${id}-caption">${esc(caption)}</caption><thead><tr>${head}</tr></thead>` +
    `<tbody>${body}</tbody></table></div>`
  );
}

/** Labelled figures as a definition list. */
export function defs(items: [label: string, value: Cell][], className = "facts"): string {
  return (
    `<dl class="${className}">` +
    items
      .map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${cellHtml(value)}</dd></div>`)
      .join("") +
    "</dl>"
  );
}

/** An attribute value or text with the characters a newline would lose in a value kept as it is. */
const attr = (value: string): string => esc(value).replace(/\r/g, "&#13;").replace(/\n/g, "&#10;");

export type PostFormOptions = {
  /** A calm red button (Remove, Cancel, Revoke). */
  danger?: boolean;
  /** The filled main button of a confirmation. */
  primary?: boolean;
  /** The button's accessible name when the visible label alone does not say whom it acts on. */
  ariaLabel?: string;
  /** Visible fields built by `textInput` / `textArea`, placed before the button. */
  fields?: string;
};

/**
 * A form that POSTs to an admin path (never a query string, never an address: the caller builds
 * `action` from an id that passed its check). Every hidden value and label is escaped; values are
 * kept exactly, newlines included. The page has no script, so this is a plain submit.
 */
export function postForm(
  action: string,
  hidden: [name: string, value: string][],
  buttonLabel: string,
  opts: PostFormOptions = {},
): string {
  if (!/^\/admin\/[A-Za-z0-9_/-]+$/.test(action)) throw new Error("not an admin path");
  const inputs = hidden
    .map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${attr(value)}">`)
    .join("");
  const cls = `btn${opts.danger ? " danger" : ""}${opts.primary ? " primary" : ""}`;
  const label = opts.ariaLabel === undefined ? "" : ` aria-label="${esc(opts.ariaLabel)}"`;
  return (
    `<form method="post" action="${action}">${inputs}${opts.fields ?? ""}` +
    `<button type="submit" class="${cls}"${label}>${esc(buttonLabel)}</button></form>`
  );
}

export type FieldOptions = { id: string; maxLength: number; required?: boolean };

/** A one-line text field with its label. `id` is a constant the caller picks. */
export function textInput(name: string, label: string, value: string, o: FieldOptions): string {
  return (
    `<div class="field"><label for="${o.id}">${esc(label)}</label>` +
    `<input type="text" id="${o.id}" name="${esc(name)}" value="${attr(value)}" maxlength="${o.maxLength}" autocomplete="off"${o.required ? " required" : ""}></div>`
  );
}

/** A multi-line field with its label. */
export function textArea(
  name: string,
  label: string,
  value: string,
  o: FieldOptions & { rows?: number },
): string {
  return (
    `<div class="field"><label for="${o.id}">${esc(label)}</label>` +
    `<textarea id="${o.id}" name="${esc(name)}" rows="${o.rows ?? 6}" maxlength="${o.maxLength}"${o.required ? " required" : ""}>${esc(value)}</textarea></div>`
  );
}

export const htmlResponse = (html: string, status = 200): Response =>
  new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

export const cssResponse = (): Response =>
  new Response(ADMIN_CSS, { headers: { "Content-Type": "text/css; charset=utf-8" } });

/** The admin layout with a short message, status 404. */
export function notFoundPage(o: Pick<LayoutOptions, "env" | "operator">): Response {
  return htmlResponse(
    layout({
      ...o,
      title: "Not found",
      body: `<h1>Not found</h1><p>There is nothing at this address. <a href="/admin/">Back to the overview</a>.</p>`,
    }),
    404,
  );
}

// The member app's colour tokens (src/styles.css), as custom properties, light and dark.
export const ADMIN_CSS = `:root {
  color-scheme: light dark;
  --background: #f6f7f4;
  --surface: #ffffff;
  --text: #1b1f1c;
  --muted: #566058;
  --border: #d6dcd5;
  --accent: #1f7a3f;
  --danger: #b3261e;
  --accent-contrast: #ffffff;
  --urgent: #a84e00;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #101311;
    --surface: #1a1e1b;
    --text: #eceeea;
    --muted: #a4ada6;
    --border: #303832;
    --accent: #5fc27f;
    --danger: #ff8f86;
    --accent-contrast: #07130b;
    --urgent: #f2b04a;
  }
}
* { box-sizing: border-box; }
html {
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  line-height: 1.5;
  background: var(--background);
  color: var(--text);
  -webkit-text-size-adjust: 100%;
}
body { margin: 0; }
a { color: var(--accent); text-underline-offset: 2px; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.top {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1.25rem;
  padding: 0.6rem 1rem; background: var(--surface); border-bottom: 1px solid var(--border);
}
.brand { margin-right: auto; }
.top nav { display: flex; gap: 1rem; }
.top nav a { color: var(--text); text-decoration: none; padding: 0.15rem 0; border-bottom: 2px solid transparent; }
.top nav a[aria-current="page"] { border-bottom-color: var(--accent); font-weight: 600; }
.who { color: var(--muted); font-size: 0.9rem; overflow-wrap: anywhere; }
main { max-width: 80rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.5rem; margin: 0.5rem 0 1rem; overflow-wrap: anywhere; }
h2 { font-size: 1.15rem; margin: 2rem 0 0.5rem; }
p { margin: 0.5rem 0; }
.muted, .note { color: var(--muted); font-size: 0.9rem; }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 0.75rem; margin: 0 0 1rem; }
.facts div { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 0.6rem 0.8rem; }
.facts dt { color: var(--muted); font-size: 0.85rem; }
.facts dd { margin: 0; font-size: 1.4rem; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.lines { margin: 0 0 1rem; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
.lines div { display: flex; flex-wrap: wrap; gap: 0.1rem 1rem; padding: 0.45rem 0.8rem; border-top: 1px solid var(--border); }
.lines div:first-child { border-top: 0; }
.lines dt { color: var(--muted); min-width: 12rem; }
.lines dd { margin: 0; overflow-wrap: anywhere; }
.notice { padding: 0.6rem 0.8rem; border: 1px solid var(--border); border-left-width: 5px; border-radius: 6px; background: var(--surface); }
.notice.warning { border-left-color: var(--urgent); }
.notice.error { border-left-color: var(--danger); }
.notice.info { border-left-color: var(--accent); }
.scroll { overflow-x: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; max-width: 100%; }
table { border-collapse: collapse; width: 100%; font-size: 0.95rem; }
/* The caption names the table for a screen reader; the heading above it already shows the same words. */
caption { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
th, td { padding: 0.45rem 0.8rem; border-top: 1px solid var(--border); text-align: left; vertical-align: top; white-space: nowrap; }
thead th { color: var(--muted); font-size: 0.85rem; font-weight: 600; border-top: 0; white-space: normal; vertical-align: bottom; }
/* The first cell (a name or an address) may wrap, but never letter by letter: the table scrolls sideways instead. */
tbody th { font-weight: 600; white-space: normal; overflow-wrap: break-word; min-width: 11rem; max-width: 24rem; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.field { margin: 0.75rem 0; }
label { display: block; font-weight: 600; margin-bottom: 0.25rem; }
input[type="text"], textarea { width: 100%; max-width: 36rem; font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 0.5rem 0.6rem; min-height: 44px; }
.btn { font: inherit; min-height: 44px; padding: 0.35rem 0.9rem; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); cursor: pointer; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); font-weight: 600; }
.btn.danger { color: var(--danger); border-color: var(--danger); }
.btn.danger.primary { background: var(--danger); color: var(--background); }
/* Row buttons sit side by side and are smaller than a page's main button; a touch screen gets full-height ones. */
td.acts { white-space: nowrap; }
td.wrap { white-space: normal; min-width: 10rem; }
thead th.num { white-space: normal; }
.acts .actions { display: flex; gap: 0.4rem; }
.acts form { display: inline-block; margin: 0; }
.acts .btn { min-height: 32px; padding: 0.15rem 0.6rem; font-size: 0.85rem; }
@media (pointer: coarse) { .acts .btn { min-height: 44px; } }
.row { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: center; margin: 1rem 0; }
/* An invite link, shown once: one click selects all of it, so it can be copied without script. */
.link { display: block; user-select: all; overflow-wrap: anywhere; font-family: ui-monospace, monospace; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 0.6rem 0.8rem; margin: 0.75rem 0; }
.pager { display: flex; gap: 1rem; align-items: center; margin: 1rem 0; }
`;
