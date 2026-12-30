# Self-hosting

This guide covers setting up your own deployment, running it, and looking after it. The short
version is in the [README](../README.md): `npm install`, then `npm run setup`.

Placeholders are in `<angle brackets>`. Never paste a real secret into a file in this repository, a
commit or an issue.

Other guides: [Hosting for other households](hosting-for-others.md) (inviting people who are not your
family, what you can see, limits, moving to a custom domain), [Connecting Claude](claude-connector.md),
[Upgrading](upgrading.md) and [Security](../SECURITY.md) (how households are kept apart).

Developed and tested on macOS. Linux should work the same. On Windows use WSL.

## Using the admin tool

Several commands below use the admin tool, `scripts/admin.ts`. It needs two things:

- The address of your deployment: pass `--url https://<your-address>`, or set `PROVISIONS_URL` once
  (`export PROVISIONS_URL=https://<your-address>`).
- The admin token, which `npm run setup` created in a file on your computer. See
  [the admin token](#the-admin-token) for where it is. You never type it.

`npm run admin -- <command>` is the same as `node scripts/admin.ts <command>`. This guide writes
the second form. The tool's commands are:

- on one household's list: `init`, `import`, `export`, `restore`, `check` and `rekey`;
- on people: `members`, `invite`, `invite cancel`, `member remove` and `connector-key` (list and
  revoke only; see [Connecting Claude](claude-connector.md)), all of them on one household;
- on households: `households`, `household create`, `household delete`, `household restore-to` and
  `household new-epoch`;
- on the whole deployment: `end-sessions`, `sign-in-code` and `link` (`link create`, `link list` and
  `link revoke`: [invite links](hosting-for-others.md#invite-links)).

A command that works on one household takes `--household <id>`. The ids are listed by
`node scripts/admin.ts households`. Leave it out and the tool uses the deployment's only household;
when there are several it stops and lists the ids, so a command never guesses. `end-sessions`,
`sign-in-code`, `households` and `household create` work on the whole deployment and refuse
`--household`. `node scripts/admin.ts` with no command prints every command and what it does.

## What you are deploying

- One Cloudflare Worker (a small program that runs on Cloudflare's servers) that serves the app and
  its API.
- One SQLite-backed Durable Object per household (Cloudflare's way of keeping one piece of data in
  one place) that holds that household's list. A deployment can hold several households, and none
  can see another's list.
- One D1 database (Cloudflare's SQL database), used for sign-in (users, sessions, and a count
  of sign-in codes), for households, their members and invitations, and for Claude connector keys
  (scrambled copies, see below).
- Email through Plunk, for the sign-in codes and the invitations.

Nothing else runs. The Worker's only request to anywhere else is to Plunk, to send an email. If you
mean to host people outside your own family, read [Hosting for other households](hosting-for-others.md)
as well. A deployment can also have optional admin web pages for the operator; a household that hosts
only itself rarely needs them (see [Admin pages](hosting-for-others.md#admin-pages-optional)).

## What you need first

1. A Cloudflare account, and `npx wrangler login` done on the machine you deploy from (it opens a
   browser). A new account needs a workers.dev subdomain before the first deploy. Setup runs
   Wrangler without a terminal, so it cannot answer Wrangler's question about registering one:
   open "Workers & Pages" in the Cloudflare dashboard once and choose the subdomain there first.
2. A Plunk account and a sending domain that Plunk shows as verified. See
   [the email domain](#the-email-domain).
3. git, Node 24 or newer and npm. `openssl` is needed only for [setup by hand](#setup-by-hand).
4. The addresses of the first household's people (up to 10 at setup; more can be invited later). Setup
   makes the household from them as its last step and emails each an invitation. After that, a
   person gets in by being a member or holding an invitation (see [people](#people)).

## Setup with the script

```sh
npm install
npx wrangler login
npm run setup
```

The script asks for, or reads from flags and the environment:

| Answer | Flag | Environment |
|---|---|---|
| Worker name | `--worker-name` | `PROVISIONS_WORKER_NAME` |
| App name (shown on the phone) | `--app-name` | `PROVISIONS_APP_NAME` |
| Custom domain, or `none` | `--domain` | `PROVISIONS_DOMAIN` |
| Addresses of the first household's people | `--emails` | `PROVISIONS_ALLOWED_EMAILS` |
| Name of the first household (default `Home`) | `--household-name` | `PROVISIONS_HOUSEHOLD_NAME` |
| Sender address | `--email-from` | `PROVISIONS_EMAIL_FROM` |
| Plunk secret API key | none | `PLUNK_API_KEY`, or asked for without echo |

The key is never accepted as a flag, so it does not reach your shell history. Other flags:
`--dry-run` lists the steps and changes nothing, `--non-interactive` never prompts (a missing answer
is an error), `--set-secrets` sets the secrets again on a Worker that already exists, and
`--adopt-existing` confirms a deploy over a Worker this folder has no record of (see below).

The people's addresses go in the one question, separated by commas. Setup accepts up to 10, which
is what `household create` takes. There is no allow-list: a fresh deployment is never given
`ALLOWED_EMAILS`.

The steps, in order:

1. Check that Wrangler is logged in.
2. Find the D1 database `<worker-name>-db`, or create it.
3. Write `.provisions.local.json` (untracked) and generate the Wrangler configuration.
4. Apply the D1 migrations to the remote database.
5. Create the admin token file if there is none (see [the admin token](#the-admin-token)). It never
   replaces an existing file and never prints the token.
6. Build the app.
7. Deploy. The first deploy creates the four secrets (see [the secrets](#the-secrets)) from a file
   in a private folder outside the repository. The file is deleted afterwards, also when the deploy
   fails. Later runs deploy without touching the secrets. Right after the deploy, setup tells the
   Worker its address as the secret `APP_URL` (the way invitation emails know where to point; the
   address comes from the deploy output, so it cannot be set earlier). A re-run on an existing
   Worker looks at the secret names and sets `APP_URL` only when it is missing (an earlier run may
   have stopped first); it never overwrites one that is there, so a deployment on its own domain
   keeps its value (`--set-secrets` sets it again). Setup never sets `ADMIN_SIGN_IN_CODES` or
   `EMAIL_SENDING`.
8. Wait for `/api/health`.
9. Make the first household, last. Setup asks the deployment for its households
   (`node scripts/admin.ts households`) and, only when there are none, runs
   `node scripts/admin.ts household create "<name>" <addresses...>`, which emails each person an
   invitation. A deployment that already has a household is left alone. If any invitation was not
   emailed, the last lines of setup say so (instead of "finished") and how to send it again.

Every answer is checked before step 2, so a mistyped address stops the run with nothing created. If
a step fails, the message names it. Run `npm run setup` again and it carries on: what exists is
reported as skipped.

Which database it uses, when you run it again:

- If `.provisions.local.json` holds a real `d1DatabaseId`, that database is the one. Setup checks
  that it is in the Cloudflare account Wrangler is logged in to, whatever its name, and never
  creates another. If it is not there (wrong account, or the file belongs to another deployment),
  setup stops before changing anything. Fix the login or remove the file.
- With no such ID, it looks for `<worker-name>-db` and creates it only if the Worker does not
  exist yet.
- If the Worker already exists but there is no ID and no database of that name (a fresh clone on a
  second computer, say), setup stops rather than create an empty second database, which would
  sign everyone out and reset the sign-in limits. Find the ID with `npx wrangler d1 list`, put it
  in `.provisions.local.json` as `d1DatabaseId`, and run setup again.

A Worker that is already there, when this folder did not deploy it:

- If a Worker of the name you gave exists on the account and `.provisions.local.json` does not
  record it, setup says so and asks you to type the Worker name again before it deploys over it.
  With `--non-interactive` it stops unless you pass `--adopt-existing`. If that Worker is not your
  Provisions deployment, choose another name: a deploy replaces what the Worker runs.
- If `.provisions.local.json` is set up for one Worker name and you give another, setup stops with
  "this folder is set up for Worker ...". One folder is one deployment. For a second deployment
  use a separate clone.

On a re-run only the Worker name, app name and domain are asked (with the saved answers as
defaults). The addresses are asked only for a new Worker; the sender and Plunk key only on the first
deploy or with `--set-secrets` (which also sets `APP_URL` again). `--emails` with `--set-secrets`
changes nothing about who may sign in: setup prints that, and an old deployment's `ALLOWED_EMAILS`
is changed by hand with `npx wrangler secret put ALLOWED_EMAILS`.

## Setup by hand

This is what the script does, and the way to go if the script does not suit you. Replace the
placeholders.

1. Create the database and note its ID:

   ```sh
   npx wrangler d1 create <worker-name>-db
   ```

2. Copy `.provisions.local.example.json` to `.provisions.local.json` and fill it in. The keys are
   `workerName`, `appName`, `d1DatabaseId` (the ID from step 1) and, if you use one, `customDomain`
   (the others are in [the local file](#the-local-file)).
   If you have no custom domain, delete the `customDomain` line from the copy. Leaving it turns the
   workers.dev address off and tries to use a domain you do not own. Then generate the
   configuration:

   ```sh
   npm run config
   ```

3. Apply the migrations:

   ```sh
   npx wrangler d1 migrations apply DB --remote --config wrangler.jsonc
   ```

4. Create the admin token in the owner-only file the admin tool reads:

   ```sh
   umask 077
   mkdir -p ~/.config/provisions
   openssl rand -hex 32 > ~/.config/provisions/admin-token
   ```

5. Write the four secrets to a JSON file outside the repository that only you can read. A Worker
   that does not exist yet cannot take `wrangler secret put`, so the first deploy carries them. Use
   JSON, not a `.env` file: Wrangler expands `$` in `.env` values.

   ```json
   {
     "BETTER_AUTH_SECRET": "<64 random hex characters>",
     "ADMIN_TOKEN": "<the contents of the admin token file>",
     "PLUNK_API_KEY": "<your Plunk secret key>",
     "EMAIL_FROM": "<an address on your verified sending domain>"
   }
   ```

   Write it in an editor, not with a command that puts the values in your shell history.

6. Build, deploy with the file, and delete it:

   ```sh
   npm run build
   npx wrangler deploy --secrets-file <path-to-the-secrets-file>
   rm <path-to-the-secrets-file>
   ```

7. Tell the Worker its own address (the one Wrangler printed, or your custom domain, with no path),
   so invitation emails can link to it, then make the first household. Both take the address
   again on the command line:

   ```sh
   echo "https://<your-address>" | npx wrangler secret put APP_URL --name <worker-name>
   node scripts/admin.ts household create --url https://<your-address> -- "Home" <address-one> <address-two>
   ```

Worker names are per account. If the name is already used by a Worker on your account, a deploy
replaces what that Worker runs, so pick a name that is free. The setup script asks before it does
this; `npx wrangler deploy` by hand does not.

Later deploys are `npm run deploy`, which builds, checks that the build is for your deployment,
applies migrations and deploys. See [upgrading](upgrading.md).

## The email domain

Sign-in codes and invitations are sent by Plunk from `EMAIL_FROM`. Plunk will only send from a domain you have
verified with it. You need a domain whose DNS you control, and there is no way round this.

1. Get a domain whose DNS records you can edit, if you do not have one.
2. Add the domain in your Plunk project.
3. Add the DNS records Plunk shows at your DNS provider.
4. Wait until Plunk shows the domain as verified. This can take a while.
5. Copy the project's secret API key (not the public one). This is `PLUNK_API_KEY`.
6. The sender, `EMAIL_FROM`, can be any address on that verified domain. Emails show the app's name
   (`APP_NAME`, "Provisions" unless you changed it) as the sender's name, with `EMAIL_FROM` as the address.

For Plunk's limits and cost, see its pricing page (useplunk.com).

## The sign-in email does not arrive

Work down this list.

1. **The address is not allowed in.** An address that is not a member of a household and holds no
   invitation (or, on a deployment that still has `ALLOWED_EMAILS`, is not on that list) gets
   nothing, by design, and the app behaves the same as for anyone else, so nobody can learn who is
   a member. The sign-in screen says only "If this address was invited, a code is on its way." Check
   the spelling and run `node scripts/admin.ts members` (see [people](#people)).
2. **The limits.** A member can be sent at most 5 codes in an hour and 10 in 24 hours; an address
   that is only invited (not yet a member) at most 3 in 24 hours. Past
   that, nothing is sent, and nothing is logged. See
   [sign-in codes and the daily limit](#sign-in-codes-and-the-daily-limit). Look in the spam folder.
3. **Plunk.** Check that the domain still shows as verified in Plunk, that `PLUNK_API_KEY` is the
   secret key, and that `EMAIL_FROM` is on the verified domain.
4. **The logs.** Run `npx wrangler tail <worker-name>` and ask for a code. A failed send writes a
   line with the event `email.send_failed` and `error` set to `not_configured` (a secret is
   missing or the sender is not usable), `http_error` (Plunk refused it; `status` is Plunk's
   answer) or `network_error`. A failure earlier in the process writes `email.request_failed`
   with a `stage` and an error class. The lines never carry the address or the code.
5. **Meanwhile**, get in with a code from the admin tool, which uses no email:
   `node scripts/admin.ts sign-in-code <address>`. This works only when the deployment has the
   setting `ADMIN_SIGN_IN_CODES` set to exactly `on`; otherwise the tool says codes from the tool
   are switched off. See [the settings](#the-secrets).

## The address is permanent

A phone keeps the list, the queued changes, the sign-in cookie and the installed app per address (scheme and
host). Change the address and every phone starts again from nothing, and
anything not yet sent is lost.

Decide before the first deploy:

- No custom domain: the app lives at `https://<worker-name>.<your-subdomain>.workers.dev`. Renaming
  the Worker changes this address.
- A custom domain: put `customDomain` in `.provisions.local.json` (setup asks for it). The domain's
  DNS must be on your Cloudflare account, and Cloudflare creates the record and certificate. It can
  take a few minutes to start answering.

## People

A person gets in by being a **member** of a household or by holding an **invitation** to one, and
signing in with an emailed code. Addresses match after trimming and lowercasing, nothing more.
`a+b@example.com` is a different address from `a@example.com`. Each household has a name that is
shown in the invitation email. A deployment can have many households; nobody sees another's list.
A person belongs to one household at a time. An invitation to an address that is already a member,
or already invited, does nothing: it is listed as waiting but cannot be used.

To make a household, with the people to invite (up to 10), and to email each of them:

```sh
node scripts/admin.ts household create "<name>" <address> [<address>...]
```

It prints the household's id and, for each address, whether the invitation email was sent. The
first address becomes the owner when they join. If an email could not be sent (see below), it says
why, and you tell that person yourself: they open the site and sign in with the address.

To let people start households of their own without knowing their addresses first, make an invite
link with `node scripts/admin.ts link create`; see
[Invite links](hosting-for-others.md#invite-links). It needs `APP_URL`, like invitation emails.

A household's own members invite people from Settings in the app (Household, then "Invite someone"),
and its owner can also remove people and rename the household there. The operator's `invite` is for
getting the first person into a household that has no members yet (for example after the owner's
invitation expired); for a household with members it refuses and sends nothing.

Members' invitations are limited: each household 10 a day, 10 waiting at once and 10 people in all,
and the whole deployment 100 a day. The deployment's daily limit counts only invitations members
made, so households inviting heavily can never stop the operator: `invite` and `household create`
are not limited by it and do not count toward it. A member's invitation is also not emailed when
more than 2 invitations members made for the same address (any household) were created in the last
24 hours; the invitation itself is still made, and the app says the same words either way.

```sh
node scripts/admin.ts invite <address> [--household <id>]
```

The person gets an email that says who invited them, the household's name, the site's address,
that they sign in with a code (there is no password) and that it lasts 7 days. They ask for a code
on the sign-in screen as usual and join on their first sign-in. The wording is fixed and nothing in
it comes from the person typing it except the household's name, which the Worker refuses to email
if it looks like a link or contains control characters. `node scripts/admin.ts members` lists the
members and pending invitations, and `invite cancel <address> --yes` withdraws an invitation.

The email is sent only when `APP_URL` is set to the site's own address (see below) and
`EMAIL_SENDING` is not `off`; otherwise the tool says "NOT sent" and why, and you tell the person
yourself.

To remove a person, run `node scripts/admin.ts member remove <address> --yes` (with `--household
<id>` when the deployment has more than one household). That deletes their
account, sessions and Claude connector key. It does not delete anything that person added to the
list, which belongs to the household.

Removing a member:

- ends all of that person's sessions on the server at once;
- deletes that person's Claude connector key;
- does not clear the phone's copy. The app keeps the list and any waiting changes on that phone
  until someone signs out in the app or removes it. Only signing out deletes the local copy. If that
  matters, ask them to sign out or remove the app and its data.

An invited person who has not signed in yet can be sent only 3 codes a day (a stranger who knows the
address, or the person themselves using Safari and then the Home Screen app, can use them up). The
fix is the operator's: `invite cancel <address> --yes` and then `invite <address> [--household <id>]`
(or `household create`) forgets that address's code requests and gives a fresh allowance, but only in
a household with no members yet; an invitation a member made from Settings never does it, so that
person waits until the next day. It never does this for a member. The other way out is `ADMIN_SIGN_IN_CODES=on` and `sign-in-code <address>`.

An address that the old `ALLOWED_EMAILS` (if the deployment still has one) does not name is not
emailed: `invite` and `household create` say "not on ALLOWED_EMAILS" for it, because no code would
ever arrive.

`household create` refuses when its first address (the owner) already belongs to a household or has
an invitation (nothing is made), and when the deployment still holds a list from before households
that has not been upgraded: set `ALLOWED_EMAILS` to its members and make any request (for
example `node scripts/admin.ts households`; that is the upgrade step), and use `household create`
for others afterwards. WARNING: the upgrade step deletes the accounts, sessions and sign-in codes of
every address NOT on that list, so the list must name every current member.

To end someone's sessions without removing them, for example after a lost phone:

```sh
node scripts/admin.ts end-sessions <address>
```

They then sign in again with a new code. The address you type is in your shell history.

### Deleting a household

EXPORT FIRST. Deleting a household removes its list, history, members' accounts, sessions, connector
keys, invitations and waiting sign-in codes, and it cannot be undone:

```sh
node scripts/admin.ts export --household <id>
node scripts/admin.ts household delete --household <id> --yes
```

`--household` is always required, even when there is only one household. Without `--yes` the tool
shows what would be deleted and deletes nothing. If a delete does not finish, run the same command
again: it carries on.

### A deployment that has `ALLOWED_EMAILS`

A deployment set up before households keeps working untouched. While the secret `ALLOWED_EMAILS` is
set it is still an additional gate: an address that is not on it is refused, and putting it back
lets that person in again. The first time the app ran after upgrading, the list became the first
household (people who already had accounts became members, the first of them the owner; the others
got invitations that do not expire), and everything belonging to an address not on the list was
deleted at that one moment. New deployments never have this secret. Once `members` shows the right
people you can remove it (`npx wrangler secret delete ALLOWED_EMAILS`); remove or cancel anyone it
was blocking first (`members` marks them `NOT ON ALLOWED_EMAILS`). While it is set, to add a person
also add their address to it (`npx wrangler secret put ALLOWED_EMAILS` asks for the full new list
and takes effect within about 30 seconds). The whole upgrade, in order, is in
[upgrading](upgrading.md#upgrading-to-the-households-release).

## The secrets

A deployment is set up through four required secrets, a few optional ones, and two plain variables.
Secrets are set with Wrangler and are never in the repository. The plain variables are not secret:
they come from `.provisions.local.json` when you deploy (see [the local file](#the-local-file)).

Required secrets. A deploy fails when one is missing. `npm run setup` creates them:

| Secret | What it is for | If you change it |
|---|---|---|
| `BETTER_AUTH_SECRET` | Signs the session cookies and scrambles the stored sign-in codes. At least 32 characters. | Everyone is signed out and signs in again. |
| `ADMIN_TOKEN` | Lets the admin tool in. At least 32 characters. Shorter or missing: the admin routes answer 404. | The admin tool stops working until the token file holds the same value. |
| `PLUNK_API_KEY` | Sends the emails (sign-in codes and invitations). | A wrong key stops emails being sent. People already signed in stay signed in. |
| `EMAIL_FROM` | The sender of those emails. | A sender Plunk does not accept stops emails being sent. |

Optional secrets. Unset is a normal state for each:

| Secret | What it is for | Notes |
|---|---|---|
| `APP_URL` | The site's own address, `https://host` with no path. Used only to write the link in an invitation email (never taken from a request). Setup sets it after the first deploy. | Missing or not a plain `https://host`: invitations are recorded but not emailed, and the tool says so. Set it before you invite anyone. |
| `EMAIL_SENDING` | The exact value `off` stops every email the Worker would send, invitations and sign-in codes alike. | Anything else, or unset, sends. For testing only. Setup never sets it. |
| `ADMIN_SIGN_IN_CODES` | The exact value `on` lets the admin tool's `sign-in-code` command work. | Anything else: the route answers as if it did not exist and the tool says codes are switched off. Setup never sets it. Leave it off if you host other people. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ADMIN_EMAILS` | Only for the optional admin web pages: the Cloudflare Access team domain, the application's audience tag, and the operator's address list. With `adminDomain` all must be set, or `/admin` answers 404. | See [Admin pages](hosting-for-others.md#admin-pages-optional). |
| `ALLOWED_EMAILS` | Old deployments only: addresses separated by commas, an extra gate on who may sign in. A new deployment never has it. | Read once to make the first household when a deployment is upgraded, then still a gate while it is set. See [a deployment that has `ALLOWED_EMAILS`](#a-deployment-that-has-allowed_emails). |

Plain variables. They are not secrets and are set by the generated Wrangler configuration, so
`wrangler secret put` is the wrong way to change them:

| Variable | What it is for | Default |
|---|---|---|
| `APP_NAME` | The name shown on the phone, in emails, on the privacy page and to Claude. From `appName`. | `Provisions` |
| `CONTACT_EMAIL` | The address the privacy page (`/privacy`) gives people to write to. From `contactEmail`. | Unset: the page says to ask the person who invited you. |

A change to a secret, or a deploy, can take up to about 30 seconds to reach every Cloudflare
location. Wait before you test it, and expect the old value for a moment.

To change a secret:

```sh
npx wrangler secret put <SECRET-NAME>
```

To remove an optional one: `npx wrangler secret delete <SECRET-NAME>`.

Do not put a secret on a command line. To change the sign-in secret without seeing it:

```sh
openssl rand -hex 32 | npx wrangler secret put BETTER_AUTH_SECRET
```

`npm run setup -- --set-secrets` sets the other required secrets and `APP_URL` again from your answers and the token file. It
leaves the sign-in secret alone, because changing it signs everyone out.

Locally, `npm run dev` and the browser tests use a LOCAL form of the generated Wrangler config
(`node scripts/config-to-wrangler.ts --local`) that also lists the settings, so a `.dev.vars` file
can carry them (Wrangler loads only the names the config lists). `npm run build` and `npm run
deploy` make the normal form, which lists exactly the four secrets, and `npm run deploy` refuses a
build made from the local form. Deploy only with `npm run deploy` (it rebuilds the deployed form and
checks the target): a bare `wrangler deploy` after `npm run dev` or a browser-test run would try to
ship the local form, which fails on a deployment that lacks the optional secrets.

### The local file

`.provisions.local.json` is untracked. `npm run setup` writes it, and you can edit it. Then run
`npm run deploy`. A key it does not know is refused. A deploy needs `d1DatabaseId`; the rest is
optional.

| Key | What it does |
|---|---|
| `workerName` | The Worker's name. |
| `appName` | Becomes `APP_NAME`, and the name on the phone's home screen. |
| `d1DatabaseId` | The D1 database. Setup fills it in. |
| `customDomain` | A custom domain for the app (see [the address is permanent](#the-address-is-permanent)). |
| `contactEmail` | Becomes `CONTACT_EMAIL`. One plain email address. |
| `adminDomain` | A host name for the operator's optional admin pages (see [Admin pages](hosting-for-others.md#admin-pages-optional)). Becomes `ADMIN_HOST`. Needs `customDomain` and must differ from it. |
| `keepWorkersDev` | A JSON `true` (not the text `"true"`) keeps the `workers.dev` address on next to `customDomain`, for [a move between the two](hosting-for-others.md#moving-to-a-custom-domain). Refused without `customDomain`. |

## Connector keys

Besides the secrets, a deployment can hold API keys for the Claude connector. They are not
Worker secrets: each member makes their own in the app (Settings, Connect Claude) and it is kept in
the D1 database as a scrambled copy (a SHA-256 hash), one per member. The operator cannot make a
key (there is no `connector-key create` any more, so you cannot get a working key for someone else's
list); you can list and revoke:

```sh
node scripts/admin.ts connector-key list [--household <id>]
node scripts/admin.ts connector-key revoke <address> [--household <id>]
```

A key lets its holder add to the list and read it, and nothing else. Treat it like a password: the
key is shown once, when it is made. Making another replaces it. Keys made before the upgrade keep
working (see [upgrading](upgrading.md#upgrading-to-the-households-release)). See
[Connecting Claude](claude-connector.md) for how to use one and what Claude can see.

## The admin token

The admin tool (`scripts/admin.ts`) reads the token from `$XDG_CONFIG_HOME/provisions/admin-token`,
or `~/.config/provisions/admin-token` if that is not set. The file must be mode 600 in a folder only
you can write, with the token alone on one line. `PROVISIONS_ADMIN_TOKEN` also works, but an
environment variable is visible to every process you start, so the file is better. The token is
never accepted on a command line and is never printed.

The tool needs to know the address: `--url https://<your-address>` or `PROVISIONS_URL`.

Anyone who has the token can read the whole list, replace it and sign in as any member or invited person.
Keep it as private as a password.

### If the admin token leaks

1. Take an export of every household with the old token, so you have the lists as they are:
   `node scripts/admin.ts export --household <id>` (the ids are in `node scripts/admin.ts
   households`).
2. Make a new token in a new file, and set it as the secret:

   ```sh
   umask 077
   openssl rand -hex 32 > ~/.config/provisions/admin-token.new
   npx wrangler secret put ADMIN_TOKEN < ~/.config/provisions/admin-token.new
   mv ~/.config/provisions/admin-token.new ~/.config/provisions/admin-token
   ```

3. Sign everyone out, because a token holder can ask for a sign-in code for any listed address:
   set a new `BETTER_AUTH_SECRET` (see [the secrets](#the-secrets)), and run
   `node scripts/admin.ts end-sessions <address>` for every member of every household
   (`node scripts/admin.ts members --household <id>` lists them).
4. Take another export of each household and run `node scripts/admin.ts check --household <id>`.
   Compare each export with the first one.
5. Find out how it leaked and fix that.

## Sign-in codes and the daily limit

A member can be sent at most 5 sign-in codes in an hour and 10 in 24 hours. An address that is only
invited (not yet a member) can be sent at most 3 in 24 hours, so a guessed invited address cannot
be used to send many emails. A code lasts 10 minutes and allows 5 tries. A session lasts 180 days.

The limit counts requests for known addresses, and anyone can make a request. So someone who knows
an address can use up its codes for the day, and the real owner then gets no email. The way round
it, when the deployment has `ADMIN_SIGN_IN_CODES=on`, is a code from the admin tool, which does not
use the limit or email:

```sh
node scripts/admin.ts sign-in-code <address>
```

It prints the code and how long it is valid. Give it to the person. The address you type is in your
shell history.

## Backups

When to export: before every upgrade, and before every import or restore. Otherwise once a month is
plenty. An export is of one household. With several, export each: `node scripts/admin.ts export
--household <id>`. Leave `--household` out and the tool uses the only household, or stops and lists
the ids. The same goes for `import`, `restore`, `check` and `rekey`.

Export the list:

```sh
node scripts/admin.ts export
```

The file goes to `$XDG_DATA_HOME/provisions`, or `~/.local/share/provisions`, in a folder only you
can read, under a timestamped name. The tool never overwrites a file, never writes inside the
repository, and refuses cloud-synced folders such as iCloud Drive, Dropbox, OneDrive and Google
Drive. The file is your whole shopping history, so keep it somewhere private. Use `--out <file>` for
another place. It holds the list, its history and the household's stores (the ones it added, and the
built-in ones it renamed or removed), and which store each item is in. Sign-in data (users, sessions) is not in it and is not needed: people sign in again
with a new code after a restore of a new deployment. To put a list into a new deployment, make its
household first (`household create`), then restore into it with `--household <id>`. The people are
the ones you invite.

A file from an older version: an export made before stores existed (file format version 1) still
restores, as a household with no stores of its own, so its items read as being in the default store.
If a file was written under older matching rules, the tool re-keys its items as it reads the file,
and says how many. A file whose format version is older than the tool reads is refused ("can no
longer be restored"), and so is one that is newer ("update the tool"). The other way does not work:
a file written now (format version 2) cannot be restored by an older copy of the tool, which refuses
it as newer. Likewise an older copy of the tool cannot export from or restore to a server on the new
version. Use the tool from the same version as the server (see
[upgrading past the stores release](upgrading.md#upgrading-past-the-stores-release)).

Restore an export:

```sh
node scripts/admin.ts restore <export-file>
```

Restore replaces what that household holds, stores included. A file with stores is refused, before anything is changed, by a server that is older than the tool (deploy the current version first). It takes an export of the current data
first (it prints the number of rows it wrote, stores among them) and refuses if that export would
not restore. Run `node scripts/admin.ts check` afterwards.

Both `restore` and `import --wipe` replace the data and start a new epoch (a new generation of the
list). A phone notices on its next sync. It throws away its copy of the rows, keeps its waiting
changes, pulls the new list from the start and sends its waiting changes to it. So an unsent change
is applied only if it still makes sense on the new data: edits, ticks and removals aimed at lines
that no longer exist are accepted and do nothing; a tap on a grid tile for an item that no longer
exists is refused by the server ("itemId names no item") and the phone keeps a mark of it; a newly typed item
is created. In effect, some unsent changes are kept and some have no effect. Do these when the phones have synced, and look at the list on the phones afterwards.

### Put one household back to an earlier time

Cloudflare keeps 30 days of history for every household's list. If a household deleted half its
list an hour ago, you can put just that household back to how it was at a given time:

```sh
node scripts/admin.ts household restore-to 2026-12-24T14:00:00-07:00 --household <id>
```

Without `--yes` it only shows what would happen (the household, the time in UTC, how long ago that
is) and exits with 2. Export that household first (`export --household <id>`), then run it again
with `--yes`. The time must have an offset or `Z`: the tool will not guess a time zone. Use it
instead of `restore` from an export file when the problem is recent (inside the 30 days) and you do
not have a file from before it went wrong; use `restore` when the moment you want is older, or when
you are moving a list to a new deployment. It is not available in local development. It has been
run on a real deployment (a staging copy): a restore to a time, the phones catching up afterwards,
the printed undo command and the undo all worked.

- It acts on ONE household's list and history and nothing else. Accounts, members, invitations,
  sessions and connector keys are not touched, and no other household is.
- Everything that household changed after that time is gone from the server.
- The tool prints an UNDO line, the exact command that puts back what the restore removed, BEFORE
  it checks the list. Keep it. The line carries `--yes`, so it runs at once when you paste it. The server also writes a log line as soon as the
  restore is scheduled (`"action":"household-restore-to"`, `"outcome":"scheduled"`, with the
  household, the `target` and the `undo` bookmark), and another at the end. If the tool never
  printed an undo line (the connection dropped, say), look for those lines in the Worker's logs
  (`wrangler tail`, or the dashboard's logs).
- Then it runs the usual integrity check for that household as its own request and prints the
  summary. If that request fails, the restore is done: run `check --household <id>` again. The
  check looks at the stored rows, not at what people see: after a restore, look at the list in the
  app as well as at the check.
- Do not run the command again after an unclear failure until you have looked at the list (and run
  `check --household <id>`): a second run would take its undo point from the list as it is then.
  What a second schedule does to one that is still waiting has not been confirmed: look at the
  list before relying on it.
- `--bookmark <bookmark>` restores to a saved point instead of a time; that is how the undo line
  works. A bookmark is 59 characters (four groups of hex digits joined by dashes). A bookmark belongs
  to the household it was printed for: Cloudflare refuses another household's bookmark, the tool says
  so, and nothing is changed.
- A time before the household's restore history starts is refused, and nothing is changed. A new
  household's history can start a few minutes after it is made (a time a minute after a household was
  made was refused, and one two minutes later worked), so for a household made minutes ago choose a
  later time. A time more than 30 days back, or in the future, is refused as well. Behaviour at
  exactly 30 days has not been confirmed.
- When Cloudflare refuses a call, the Worker's log line carries Cloudflare's own message (cut to 300
  characters) in a `message` field.

When the tool reports success, the household has been given a new epoch, so every phone is told the
list is a new history. On its next sync a phone throws away its copy, keeps the changes it had not
sent yet, pulls the restored list from the start and sends those changes on top of it. A change a
phone made after the restore time and had already sent is gone from the phone too. A change it had
not sent is applied only if it still makes sense on the restored list (see the paragraph above on
unsent changes). Do it when people are not in the middle of shopping, and tell them.

If the tool says a step failed, phones have NOT been told yet: until a household has a new epoch a
phone that synced after the restore point still holds the old list and cursor. The message names
the next commands: `check --household <id>` to look at the list, then

```sh
node scripts/admin.ts household new-epoch --household <id> --yes
```

which only gives the household a new epoch (the list is not changed): every phone of that household
then fetches the list afresh and keeps its unsent changes. It is refused while the household is
empty, mid-import or has an unfinished wipe. If the failed step was the restart, the restore may
still be waiting for the object's next start; the UNDO command is expected to replace a waiting
restore, but that has not been confirmed, so look at the list afterwards.

The accounts, members, invitations and connector keys live in a different database (D1).
Cloudflare's D1 Time Travel can restore that database separately, but doing so also brings back
members who were removed, invitations that were cancelled and connector keys that were revoked. After
a D1 restore, end every session (`end-sessions <address>` for each person), remove again the members
who should not be there (`member remove <address> --yes`), cancel again the invitations that should
not exist (`invite cancel <address> --yes`) and revoke again the keys (`connector-key revoke
<address>`; `connector-key list` shows which exist). `members` lists who is in the household now.

Export before every upgrade. See [upgrading](upgrading.md).

## Costs and limits

One household is expected to stay inside Cloudflare's free plan. Several households share the
allowances, so read [Hosting for other households](hosting-for-others.md) first. Cloudflare's free allowances and
Plunk's change over time, so check their pricing pages rather than trusting this file: Cloudflare's
Workers and Durable Objects pricing, and useplunk.com's pricing. What this app does that costs
anything:

- The phones send requests to sync while the app is open, and nothing while it is closed. A request
  with nothing to send or receive is not logged.
- Each sign-in sends one email. Phones stay signed in for 180 days.
- Each Claude connector call reads the household's rows from the Durable Object, like a sync. One
  call adds at most 50 items, and the connector stops adding at 500 open lines.
- The whole list lives in one Durable Object, which Cloudflare bills by requests and duration.
  After a day of use, check the object's usage in the Cloudflare dashboard.

Limits in the app: a request body is at most 256 KB, an operation at most 16 KB, and at most 100
operations go in one request. A phone with more waiting sends it in several requests.

## Removing it all

To delete a deployment and its data. Take an export first if you may want the list back.

```sh
npx wrangler delete --name <worker-name>
npx wrangler d1 delete <database-name>
```

Wrangler asks you to confirm each. Afterwards check in the Cloudflare dashboard that the Worker, its
Durable Object storage and the D1 database are gone. Then remove the admin token file
(`$XDG_CONFIG_HOME/provisions/admin-token`, or `~/.config/provisions/admin-token`) and
`.provisions.local.json` from your checkout. Remove the sending domain in Plunk and the app from
each phone if you want them gone.

## Logs

Wrangler logs are on (`observability`). The Worker writes one line per sync that carried something,
one per admin action, and one `connector.call` line per Claude connector tool call (the tool and
counts). A sync line holds fixed words, counts, the sync position, and the first 8
characters of the phone's and operation's IDs.

The logs never contain item names, notes, email addresses, sign-in codes, sessions, the secrets or
the admin token. Errors are logged by name, without the message.

## A wrong clock

Each phone decides when a ticked item disappears: a ticked item is hidden after the first 04:00 on
that phone's own clock after it was ticked, using the time the ticking phone recorded. A phone whose
clock is badly wrong can therefore show a ticked item for too long, or hide it early, and can stamp
its ticks with a time that makes them hide early or late on the other phone. The server pulls a
timestamp that is more than five minutes in the future back, so a clock set far ahead does not win
over later changes. Fix the phone's clock (set it to automatic).

## When something is wrong

- A phone shows a "Not set up" chip, and a panel that says "This list is not set up yet" and asks
  whoever runs the copy to run `node scripts/admin.ts init`. The deployment was never set up. Run
  `node scripts/admin.ts init --url https://<your-address>`; it prints `Already set up.` if it
  was. Things people add meanwhile are kept on the phone and sent once the list is set up. "Being
  set up" in the chip means an import is under way.
- A phone that has synced before shows "Server problem" and the server holds no list: do not run
  `init`. The server has lost its data or the deployment points at the wrong place, and `init`
  would start a new, empty list that makes every phone drop its synced copy. Check what was
  deployed, and bring the list back with `restore` from your latest export (see
  [backups](#backups)).
- `node scripts/admin.ts check` reports problems in the stored data. `rekey` fixes keys after a
  change in the matching rules (see [upgrading](upgrading.md)).
- Setup stops with "could not tell whether the Worker already exists": Cloudflare did not answer
  the question (a network problem, or the login ran out). Setup refuses to guess, because guessing
  wrong would deploy a new sign-in secret and sign everyone out. Check the connection and run
  `npm run setup` again.
- Sign-in emails do not arrive: see
  [the sign-in email does not arrive](#the-sign-in-email-does-not-arrive).
- `npx wrangler tail <worker-name>` shows the live log lines.
