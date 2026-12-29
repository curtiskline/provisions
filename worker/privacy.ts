// The privacy page, written by the Worker at /privacy. It is not part of the app bundle on purpose:
// it must open as a plain link in a browser with no session, it must show this deployment's own
// name and contact address (settings, read when the page is asked for), and the service worker
// must never answer it with the app shell (vite.config.ts denies it; shared/worker-pages.ts).
//
// Every sentence here describes what the code does. Numbers come from the same constants the code
// uses, so the page cannot drift from them. When behaviour changes, change the text and PRIVACY_CHANGED.
// The only variable text is the app name and the contact address, and both are escaped.

import { isContactAddress } from "../shared/contact.ts";
import { INVITE_RETENTION_MS, INVITE_TTL_MS } from "../shared/household-rules.ts";
import { CODE_SECONDS, SESSION_SECONDS } from "./auth.ts";
import { escapeHtml } from "./email/send.ts";

/** When the text last changed. Update it with any change to the words below. */
export const PRIVACY_CHANGED = "28 December 2026";

/** The 24 hours code_request rows count for (worker/code-limit.ts). */
const CODE_NOTE_HOURS = 24;
const DAY_SECONDS = 24 * 60 * 60;
const DAY_MS = DAY_SECONDS * 1000;

/**
 * The same headers public/_headers gives the app's own pages, plus no-cache: the page is rebuilt from
 * settings on every request and holds nothing that is worth keeping in a shared cache. A test
 * compares these with public/_headers.
 */
export const PRIVACY_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000",
  "Cache-Control": "no-cache",
};

const days = (ms: number) => Math.round(ms / DAY_MS);

/** The contact sentence: the address (a mail link when it is a plain address), or who to ask instead. */
function contactLine(raw: string | undefined): string {
  const address = (raw ?? "").trim();
  if (address === "") {
    return "Ask the person who invited you. They can pass your question on to whoever runs this service.";
  }
  const shown = escapeHtml(address);
  return isContactAddress(address)
    ? `Write to <a href="mailto:${shown}">${shown}</a>.`
    : `Write to ${shown}.`;
}

/**
 * The two settings the page reads. Declared here, not taken from Env, so this file (like auth.ts)
 * has no Cloudflare types and a Node test can import it.
 */
export type PrivacySettings = { APP_NAME?: string; CONTACT_EMAIL?: string };

export function renderPrivacyPage(env: PrivacySettings): string {
  const name = (env.APP_NAME ?? "").trim() || "Provisions";
  const app = escapeHtml(name);
  const contact = contactLine(env.CONTACT_EMAIL);
  const sessionDays = Math.round(SESSION_SECONDS / DAY_SECONDS);
  const codeMinutes = Math.round(CODE_SECONDS / 60);
  const inviteDays = days(INVITE_TTL_MS);
  const keepDays = days(INVITE_RETENTION_MS);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
<link rel="stylesheet" href="/privacy.css">
<title>Privacy - ${app}</title>
</head>
<body>
<main class="page">
<p class="back"><a href="/">Back to the app</a></p>
<h1>Privacy at ${app}</h1>
<p>This page says what ${app} keeps about you, who handles it, and what you can ask for. ${app} is a shared shopping list for households. It is free and is run by one person.</p>

<h2>What is kept about you</h2>
<ul>
<li><strong>Your email address.</strong> It is how you sign in. The people in your household can see it.</li>
<li><strong>Your household's list and its history.</strong> That means the items, what was bought and when, the notes, and the stores. Everyone in your household shares it.</li>
<li><strong>Your sign-in records.</strong> Each time you sign in, the service keeps a record so you stay signed in. It holds the time, the network (IP) address you used, and the kind of browser or phone. It stops working after ${sessionDays} days without use, and each day you use the app it is renewed. An old record is deleted when you sign out, when you are removed, or the next time it is used after it ran out.</li>
<li><strong>Sign-in code requests.</strong> Each time a code is asked for your address, the service notes your address and the time, so it can limit how many codes are sent. A note stops counting after ${CODE_NOTE_HOURS} hours and is deleted the next time anyone asks for a code. The code itself is kept in scrambled form for ${codeMinutes} minutes. The service also counts requests per network address over one minute, to slow down people who guess codes.</li>
<li><strong>Invitations.</strong> An invitation keeps the address that was invited, the household, who invited it, and the date. It works for ${inviteDays} days. If the person never joins, it simply ends, and the record is deleted once it is ${keepDays} days old (this happens the next time anyone is invited). Sometimes an invitation is made for an address that already belongs to a household or already has an invitation waiting. A record is still kept. It cannot be used, it looks like any other waiting invitation, and it is cleared in the same way.</li>
<li><strong>A Claude connector key, if you make one.</strong> Only a scrambled copy of the key is kept, never the key itself, with the date it was made and roughly when it was last used.</li>
</ul>

<h2>Who handles it</h2>
<ul>
<li><strong>Cloudflare</strong> runs the service and stores everything above.</li>
<li><strong>Plunk</strong> sends the emails. For a sign-in code it sees your address and the code. For an invitation it sees your address, the household's name, the address of the member who invited you, and the link to this site. Plunk keeps its own records under its own rules.</li>
<li><strong>Anthropic</strong> is involved only if you connect Claude yourself. Then Claude can read the items still to buy, with their notes and stores, look up the names your household uses for things, and add items. It uses a key made for you. It cannot check things off, change or remove anything, or see what was bought before.</li>
</ul>

<h2>Who can see what</h2>
<ul>
<li>People in your household see the list, each other's email addresses, and the invitations that are waiting.</li>
<li>Other households see nothing of yours.</li>
<li>The person who runs this service can read any household's list and everyone's email address. They are meant to look only when doing maintenance you have asked for.</li>
</ul>

<h2>What is not done</h2>
<ul>
<li>There is no advertising, and no tracking or analytics scripts. The app loads nothing from other websites.</li>
<li>Nothing is sold. Nothing is passed to anyone except the companies named above, and only for the purposes given there.</li>
<li>There is one cookie, the one that keeps you signed in. There are no others.</li>
<li>Your phone keeps a copy of your list and any changes not yet sent, so the app works without a connection. While you are signing in it also keeps your email address, so a reload does not lose your place. The app files are kept too.</li>
</ul>

<h2>Getting a copy, or being removed</h2>
<ul>
<li>To be removed, ask your household's owner, or ask the person who runs the service. Removing you deletes your account, your sign-in records and any connector key at once. The items you added stay on your household's list.</li>
<li>To get a copy of your household's list, or to have a whole household deleted, ask the person who runs the service. ${contact}</li>
<li>Cloudflare also keeps its own recovery copies of the databases. They expire within 30 days.</li>
<li>A phone that already has your list keeps its copy until that person signs out or clears the site's data.</li>
</ul>

<h2>What to expect</h2>
<ul>
<li>${app} is free and is run by one person. There is no promise that it will always be available, or that your data will be kept.</li>
<li>Keep nothing in it that you cannot afford to lose.</li>
<li>It is meant for adults.</li>
</ul>

<h2>Questions</h2>
<p>${contact}</p>

<p class="small">Last changed: ${PRIVACY_CHANGED}.</p>
<p class="back"><a href="/">Back to the app</a></p>
</main>
</body>
</html>
`;
}
