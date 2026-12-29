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
import { escapeHtml } from "../shared/html.ts";
import { CODE_SECONDS, SESSION_SECONDS } from "./auth.ts";

/** When the text last changed. Update it with any change to the words below. */
export const PRIVACY_CHANGED = "29 December 2026";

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
<p>This page says what ${app} keeps about you, who handles it, and what you can ask for. ${app} is a shared shopping list for households.</p>

<h2>What is kept about you</h2>
<ul>
<li><strong>Your email address.</strong> It is how you sign in. The people in your household can see it.</li>
<li><strong>Your household's list and its history.</strong> That means the items, what was bought and when, the notes, and the stores. Everyone in your household shares it. Each change is marked with a random number for the phone or browser that made it, not with your name or address.</li>
<li><strong>Your sign-in records.</strong> Each time you sign in, the service keeps a record so you stay signed in. It holds the time, the network (IP) address you used, and the kind of browser or phone. It stops working after ${sessionDays} days without use, and each day you use the app it is renewed. The record is deleted when you sign out or when you are removed. One that has run out is deleted the next time anyone who is invited or a member asks for a sign-in code.</li>
<li><strong>Sign-in code requests.</strong> Each time a code is asked for your address, the service notes your address and the time, so it can limit how many codes are sent. A note stops counting after ${CODE_NOTE_HOURS} hours and is deleted the next time someone who is invited or already a member asks for a code. A code works for ${codeMinutes} minutes and is stored only in scrambled form, next to your address. The service also counts requests per network address, to slow down people who guess codes. It keeps the network address and a count. The count starts again after a minute. Old counts are cleared as later requests arrive, so on a quiet service one can stay longer.</li>
<li><strong>Invitations.</strong> An invitation keeps the address that was invited, the household, which member sent it (if one did), and the date. It works for ${inviteDays} days. If the person never joins, it simply ends, and the record is deleted once it is ${keepDays} days old (this happens the next time anyone is invited). If someone invites an address that is already in use, the invitation does nothing, but it is listed as waiting and is cleared like the others. An invitation created when an older, single-household copy of this service was upgraded has no end date, and stays until it is used or cancelled.</li>
<li><strong>A Claude connector key, if you make one.</strong> Only a scrambled copy of the key is kept, never the key itself, with the date it was made and roughly when it was last used. Each time you make a key, the time is noted for 24 hours, to limit how many can be made in a day; the note is deleted the next time anyone makes a key after that.</li>
</ul>

<h2>Who handles it</h2>
<ul>
<li><strong>Cloudflare</strong> runs the service and stores everything above. It also keeps its own technical records of requests, which can include your network address. The service's own log lines are written to leave out email addresses and list contents.</li>
<li><strong>Plunk</strong> sends the emails. For a sign-in code it sees your address and the code. For an invitation it sees your address, the household's name, the address of the member who invited you, and the link to this site. Plunk keeps its own records under its own rules.</li>
<li><strong>Anthropic</strong> is involved only if you connect Claude yourself. Then Claude can read the items still to buy (with their notes, their stores and whether they are marked urgent) and your household's store names, look up names of things your household has had on its list before, and add items. It uses a key that you make in Settings. It cannot check things off, change or remove anything, or see when or how often things were bought. What Claude reads is handled by Anthropic under its own rules.</li>
</ul>

<h2>Who can see what</h2>
<ul>
<li>People in your household see the list, each other's email addresses, and the invitations that are waiting.</li>
<li>Other households see nothing of yours.</li>
<li>The person who runs this service can read any household's list and everyone's email address. They are meant to look only when someone has asked for help, or when it is needed to keep the service running. They can also switch on a setting, meant for helping someone who cannot get their sign-in email, that would let them sign in as you.</li>
<li>If the person who runs this service has switched on its admin web pages, those pages show them, for each member, the email address, the role, the day the member was last active, how many phones or browsers the member is signed in on, and whether the member has a Claude connector key, with the days it was made and last used. For each household they show counts about the list: how many items were ever added, how many items and stores it knows, and how big it is. The admin pages never show what is on a list (no item names, notes or store names), and they do not show network addresses or browser details. This describes what those pages display. It does not limit what the person who runs the service can reach, as the line above says.</li>
</ul>

<h2>What is not done</h2>
<ul>
<li>There is no advertising, and no tracking or analytics scripts. The app loads nothing from other websites.</li>
<li>Nothing is sold. Nothing is passed to anyone except the companies named above, and only for the purposes given there.</li>
<li>There is one cookie, the one that keeps you signed in. There are no others.</li>
<li>Your phone keeps a copy of your list and any changes not yet sent, so the app works without a connection. It also keeps the address you signed in with (or, while you are in the middle of signing in, the address you typed), and a random number that identifies that phone or browser to the service. The app files are kept too.</li>
</ul>

<h2>Getting a copy, or being removed</h2>
<ul>
<li>To be removed, ask your household's owner, or ask the person who runs the service. Removing you deletes your account, your sign-in records and any connector key at once. The items you added stay on your household's list.</li>
<li>A few records that name your address, such as an invitation sent to you by another household, can remain until they are cleared as described under Invitations.</li>
<li>To get a copy of your household's list, or to have a whole household deleted, ask the person who runs the service. ${contact}</li>
<li>Cloudflare also keeps its own recovery copies of the databases. They expire within 30 days.</li>
<li>A phone that already has your list keeps its copy until that person signs out or clears the site's data.</li>
</ul>

<h2>What to expect</h2>
<ul>
<li>${app} is free, and comes with no promise that it will always be available or that your data will be kept.</li>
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
