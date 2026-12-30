# Security

## Reporting a problem

Please report a security problem privately, through GitHub's private vulnerability reporting on this
repository: open the repository's Security tab and choose "Report a vulnerability". Do not open a
public issue for it, and do not put the details in a pull request.

Say what you found, how to reproduce it, and what you think it allows. It was built for one
household and is published as it is, so there is no promised reply time. A report will be read and a
real problem fixed as time allows.

## What is in scope

- The Worker and its API: sign-in, sessions, households, membership and invitations, the sync
  routes, the two public join routes (`/api/join/check` and `/api/join`), the admin routes, the
  optional admin web pages and the connector route and its keys.
- The admin tool and the setup script, for example a way to make them print or store a secret, or
  write household data inside the repository.
- The app, for example a way to read or change another household's list, to get past sign-in, or to
  run script in the page (the Content Security Policy is part of this).
- The personal-data guard letting a secret through that it claims to catch.

## What is not in scope

- Someone who already has your admin token, your Cloudflare account, your Plunk key or the email
  account of a member or an invited person. Those give access by design. See "If the admin token leaks" in
  [docs/self-hosting.md](docs/self-hosting.md).
- Using up an address's sign-in codes for the day by requesting them. This is known and documented
  (see "When a limit is reached" in [docs/hosting-for-others.md](docs/hosting-for-others.md)).
- Problems in Cloudflare, Plunk or other services themselves, or in a deployment someone has changed.
- A phone with a wrong clock, a lost phone that is still signed in (end its sessions with the admin
  tool), or the content of a screenshot someone shared.
- Findings from automated scanners with no demonstrated effect.

## What keeps households apart

A deployment can hold several unrelated households. This is how they are kept apart.

- **One Durable Object per household.** A household's list and history live in its own Durable Object,
  named by the household's id. Nothing else holds a list.
- **The household always comes from the signed-in member's own row.** After a session is checked, the
  member's row in the `member` table names their household, and that is the only household the
  request can reach. The household id in a sync request body is only compared with it (a mismatch is
  answered `wrong-household`); an `x-household` header or a `?household=` query on a member route is
  ignored. The Claude connector reaches a household the same way, through the member row of the key's
  address. The admin tool's `--household` is checked against the `household` table before any object
  is reached.
- **One way to reach an object.** `householdStub` in `worker/household-ref.ts` is the only place in
  `worker/` that touches the Durable Object namespace, and it takes an id of a type that can be made
  only from a member row or a checked admin parameter. A test searches for any other use.
- **A test that every route is listed.** `test/worker/isolation.test.ts` builds two households, each
  with a member who holds a real session, a connector key and different data. It lists every handler
  Hono holds, every Better Auth route the Worker lets through, every admin route and every connector
  tool, and fails if one has no entry saying how it is exercised, or an entry is stale, so a route
  added later fails until someone covers it. Each is then exercised as one household's member, in
  both directions, and the test checks that the answer holds nothing of the other household, that the
  other household's object tables, export and D1 rows are unchanged, and that the Durable Object
  namespace was asked for the acting household's object and no other. It tests this code, not
  Cloudflare's own separation of objects.

The operator is not kept apart from anyone, by design: see the next section.

## What the admin token can do

The admin token can do everything, across every household: read and export any list and every address,
restore or delete any household, remove any person, end any session, and (if `ADMIN_SIGN_IN_CODES` is
on) get a working sign-in code for any address, which is the same as signing in as that person. Treat
it like a root password.

- It is kept in a file on the operator's computer (`~/.config/provisions/admin-token`, mode 600), and
  as the Worker secret `ADMIN_TOKEN`. It is never taken on a command line or printed.
- To replace it, follow [If the admin token leaks](docs/self-hosting.md#if-the-admin-token-leaks):
  make a new token, set it as the secret, sign everyone out, and compare exports.
- If you host other people's households, see [Hosting for other households](docs/hosting-for-others.md)
  for what you may and may not do with it.

## Invite links

An invite link (see [Invite links](docs/hosting-for-others.md#invite-links)) lets someone who is not
signed in make a household, so the two join routes are public. What protects them: the token is 256
random bits and only its SHA-256 is stored, so reading the database gives no working link; a link
that is unknown, expired, revoked or used up (and a body that cannot be read) gets one identical 404;
an address that is already known gets the same answer as a success; and a link's 10 uses are taken
by one guarded update, so simultaneous requests cannot make more. Someone who holds a link can use
it: that is what a link is.

## The admin web pages

The optional admin pages (see [Admin pages](docs/hosting-for-others.md#admin-pages-optional)) are off
unless an admin host name and the Access settings are all set. They sit on their own host name behind
Cloudflare Access, and the Worker does not rely on Access alone: on every request it verifies the
Access token (signature, issuer, audience, expiry) and checks the address against its own
`ADMIN_EMAILS` list, and every refusal is the same plain 404. They show counts and dates, never what
is on a list. Someone who controls your Cloudflare Access settings and `ADMIN_EMAILS` is out of
scope, like the Cloudflare account itself.

## Looking after your own deployment

Keep the secrets and the admin token out of the repository, shell history and screenshots.
The guide has [a checklist for a leaked token](docs/self-hosting.md#if-the-admin-token-leaks).

A Claude connector key (see [docs/claude-connector.md](docs/claude-connector.md)) lets its holder
add to your list and read it. Treat it like a password: never paste it in an issue, and revoke it
with `node scripts/admin.ts connector-key revoke <address>` if it leaks or when a person leaves.

Deploy the latest version when a fix is published; see
[docs/upgrading.md](docs/upgrading.md).
