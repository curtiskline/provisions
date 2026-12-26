# Security

## Reporting a problem

Please report a security problem privately, through GitHub's private vulnerability reporting on this
repository: open the repository's Security tab and choose "Report a vulnerability". Do not open a
public issue for it, and do not put the details in a pull request.

Say what you found, how to reproduce it, and what you think it allows. It was built for one
household and is published as it is, so there is no promised reply time. A report will be read and a
real problem fixed as time allows.

## What is in scope

- The Worker and its API: sign-in, sessions, the allow-list, the sync routes, the admin routes and
  the connector route and its keys.
- The admin tool and the setup script, for example a way to make them print or store a secret, or
  write household data inside the repository.
- The app, for example a way to read or change another household's list, to get past sign-in, or to
  run script in the page (the Content Security Policy is part of this).
- The personal-data guard letting a secret through that it claims to catch.

## What is not in scope

- Someone who already has your admin token, your Cloudflare account, your Plunk key or one of the
  listed email accounts. Those give access by design. See "If the admin token leaks" in
  [docs/self-hosting.md](docs/self-hosting.md).
- Using up an address's sign-in codes for the day by requesting them. This is known and documented,
  with the admin tool's `sign-in-code` as the way round.
- Problems in Cloudflare, Plunk or other services themselves, or in a deployment someone has changed.
- A phone with a wrong clock, a lost phone that is still signed in (end its sessions with the admin
  tool), or the content of a screenshot someone shared.
- Findings from automated scanners with no demonstrated effect.

## Looking after your own deployment

Keep the five secrets and the admin token out of the repository, shell history and screenshots.
The guide has [a checklist for a leaked token](docs/self-hosting.md#if-the-admin-token-leaks).

A Claude connector key (see [docs/claude-connector.md](docs/claude-connector.md)) lets its holder
add to your list and read it. Treat it like a password: never paste it in an issue, and revoke it
with `node scripts/admin.ts connector-key revoke <address>` if it leaks or when a person leaves.

Deploy the latest version when a fix is published; see
[docs/upgrading.md](docs/upgrading.md).
