# Self-hosting

This guide covers setting up your own deployment, running it, and looking after it. The short
version is in the [README](../README.md): `npm install`, then `npm run setup`.

Placeholders are in `<angle brackets>`. Never paste a real secret into a file in this repository, a
commit or an issue.

Developed and tested on macOS. Linux should work the same. On Windows use WSL.

## Using the admin tool

Several commands below use the admin tool, `scripts/admin.ts`. It needs two things:

- The address of your deployment: pass `--url https://<your-address>`, or set `PROVISIONS_URL` once
  (`export PROVISIONS_URL=https://<your-address>`).
- The admin token, which `npm run setup` created in a file on your computer. See
  [the admin token](#the-admin-token) for where it is. You never type it.

`npm run admin -- <command>` is the same as `node scripts/admin.ts <command>`. This guide writes
the second form. The tool's commands are `init`, `import`, `export`, `restore`, `check`, `rekey`,
`end-sessions`, `sign-in-code` and `connector-key` (see [Connecting Claude](claude-connector.md)).

## What you are deploying

- One Cloudflare Worker (a small program that runs on Cloudflare's servers) that serves the app and
  its API.
- One SQLite-backed Durable Object (Cloudflare's way of keeping one piece of data in one place)
  that holds the list. There is one list per deployment.
- One D1 database (Cloudflare's SQL database), used for sign-in (users, sessions, and a count
  of sign-in codes) and for Claude connector keys (scrambled copies, see below).
- Email through Plunk, for the sign-in codes.

Nothing else runs. The Worker's only request to anywhere else is to Plunk, to send a sign-in code.

## What you need first

1. A Cloudflare account, and `npx wrangler login` done on the machine you deploy from (it opens a
   browser). A new account needs a workers.dev subdomain before the first deploy. Setup runs
   Wrangler without a terminal, so it cannot answer Wrangler's question about registering one:
   open "Workers & Pages" in the Cloudflare dashboard once and choose the subdomain there first.
2. A Plunk account and a sending domain that Plunk shows as verified. See
   [the email domain](#the-email-domain).
3. git, Node 24 or newer and npm. `openssl` is needed only for [setup by hand](#setup-by-hand).
4. The addresses of the people who may sign in. The first time the app runs, this list becomes the
   first household's members; after that, a person gets in by being a member or holding an
   invitation (see [people](#people)).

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
| Addresses allowed to sign in | `--emails` | `PROVISIONS_ALLOWED_EMAILS` |
| Sender address | `--email-from` | `PROVISIONS_EMAIL_FROM` |
| Plunk secret API key | none | `PLUNK_API_KEY`, or asked for without echo |

The key is never accepted as a flag, so it does not reach your shell history. Other flags:
`--dry-run` lists the steps and changes nothing, `--non-interactive` never prompts (a missing answer
is an error), `--set-secrets` sets the secrets again on a Worker that already exists, and
`--adopt-existing` confirms a deploy over a Worker this folder has no record of (see below).

Both people's addresses go in the one allow-list question, separated by commas. Setup's question
accepts up to 20 addresses; the Worker itself sets no limit.

The steps, in order:

1. Check that Wrangler is logged in.
2. Find the D1 database `<worker-name>-db`, or create it.
3. Write `.provisions.local.json` (untracked) and generate the Wrangler configuration.
4. Apply the D1 migrations to the remote database.
5. Create the admin token file if there is none (see [the admin token](#the-admin-token)). It never
   replaces an existing file and never prints the token.
6. Build the app.
7. Deploy. The first deploy creates the five secrets (see [the secrets](#the-secrets)) from a file
   in a private folder outside the repository. The file is deleted afterwards, also when the deploy
   fails. Later runs deploy without touching the secrets.
8. Wait for `/api/health`, then run `node scripts/admin.ts init`, which makes the list ready and
   empty.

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
defaults). The addresses, sender and Plunk key are asked only on the first deploy, or with
`--set-secrets`.

## Setup by hand

This is what the script does, and the way to go if the script does not suit you. Replace the
placeholders.

1. Create the database and note its ID:

   ```sh
   npx wrangler d1 create <worker-name>-db
   ```

2. Copy `.provisions.local.example.json` to `.provisions.local.json` and fill it in. The keys are
   `workerName`, `appName`, `d1DatabaseId` (the ID from step 1) and, if you use one, `customDomain`.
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

5. Write the five secrets to a JSON file outside the repository that only you can read. A Worker
   that does not exist yet cannot take `wrangler secret put`, so the first deploy carries them. Use
   JSON, not a `.env` file: Wrangler expands `$` in `.env` values.

   ```json
   {
     "BETTER_AUTH_SECRET": "<64 random hex characters>",
     "ADMIN_TOKEN": "<the contents of the admin token file>",
     "ALLOWED_EMAILS": "<address-one>,<address-two>",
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

7. Set the list up. The address is the one Wrangler printed, or your custom domain:

   ```sh
   node scripts/admin.ts init --url https://<your-address>
   ```

Worker names are per account. If the name is already used by a Worker on your account, a deploy
replaces what that Worker runs, so pick a name that is free. The setup script asks before it does
this; `npx wrangler deploy` by hand does not.

Later deploys are `npm run deploy`, which builds, checks that the build is for your deployment,
applies migrations and deploys. See [upgrading](upgrading.md).

## The email domain

Sign-in codes are sent by Plunk from `EMAIL_FROM`. Plunk will only send from a domain you have
verified with it. You need a domain whose DNS you control, and there is no way round this.

1. Get a domain whose DNS records you can edit, if you do not have one.
2. Add the domain in your Plunk project.
3. Add the DNS records Plunk shows at your DNS provider.
4. Wait until Plunk shows the domain as verified. This can take a while.
5. Copy the project's secret API key (not the public one). This is `PLUNK_API_KEY`.
6. The sender, `EMAIL_FROM`, can be any address on that verified domain.

For Plunk's limits and cost, see its pricing page (useplunk.com).

## The sign-in email does not arrive

Work down this list.

1. **The address is not allowed in.** An address that is not a member of a household and holds no
   invitation, or that is not on `ALLOWED_EMAILS` while that list is set, gets nothing, by design,
   and the app behaves the same as for anyone else, so nobody can learn who is a member. Check the
   spelling against the list you set and run `node scripts/admin.ts members` (see
   [people](#people)).
2. **The limits.** Each address can be sent at most 5 codes in an hour and 10 in 24 hours. Past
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
   `node scripts/admin.ts sign-in-code <address>`.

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
signing in with an emailed code. The secret `ALLOWED_EMAILS` (addresses separated by commas) is an
additional gate while it is set: an address that is not on it is refused, and nothing is deleted.
Addresses match after trimming and lowercasing, nothing more. `a+b@example.com` is a different
address from `a@example.com`. A list that is empty or missing gates nobody.

When the app first runs after an upgrade from a version without households, the current list is
turned into the first household: the people on it who already have accounts become its members (the
first one that has an account is the owner) and the others get invitations that do not expire.

At that one moment (the first request after upgrading, and never again) everything that belongs to an
address that is NOT on the list is deleted: its account, its sessions, its Claude connector key and
any sign-in codes waiting for it. The list's data (the items, the history) is not touched. So make
sure `ALLOWED_EMAILS` is right before you upgrade, and do not edit it in the same step. After that
moment, taking an address off the list only refuses that person; nothing is deleted.

To add a person, invite them, and while `ALLOWED_EMAILS` is set also add their address to it
(`npx wrangler secret put ALLOWED_EMAILS` asks for the full new list and takes effect at once):

```sh
node scripts/admin.ts invite <address>
```

This records the invitation only: no email is sent yet. Tell the person yourself; they ask for a
code on the sign-in screen as usual and join on their first sign-in. `node scripts/admin.ts members`
lists the members and pending invitations and marks anyone the list is blocking, and
`invite cancel <address> --yes` withdraws an invitation.

To remove a person, run `node scripts/admin.ts member remove <address> --yes`. That deletes their
account, sessions and Claude connector key. Taking an address off `ALLOWED_EMAILS` does NOT remove
anyone: while the list is set, a person who is not on it is refused (their sessions end as soon as
any of their phones next makes a request, and each phone shows "Sign in to sync"), and putting the
address back lets them sign in again. Before you delete the list, remove or cancel whoever it was
blocking.

Removing a member:

- ends all of that person's sessions on the server at once;
- deletes that person's Claude connector key;
- does not delete anything that person added to the list, which belongs to the household;
- does not clear the phone's copy. The app keeps the list and any waiting changes on that phone
  until someone signs out in the app or removes it. Only signing out deletes the local copy. If that
  matters, ask them to sign out or remove the app and its data.

To end someone's sessions without removing them, for example after a lost phone:

```sh
node scripts/admin.ts end-sessions <address>
```

They then sign in again with a new code. The address you type is in your shell history.

## The secrets

There are five. They are Worker secrets, set through Wrangler, never in the repository.

| Secret | What it is for | If you change it |
|---|---|---|
| `BETTER_AUTH_SECRET` | Signs the session cookies. At least 32 characters. | Everyone is signed out and signs in again. |
| `ADMIN_TOKEN` | Lets the admin tool in. At least 32 characters. Shorter or missing: the admin routes answer 404. | The admin tool stops working until the token file holds the same value. |
| `ALLOWED_EMAILS` | An additional gate on who may sign in, while it is set. | Takes effect at once. See [people](#people). |
| `PLUNK_API_KEY` | Sends the codes. | A wrong key stops codes being sent. People already signed in stay signed in. |
| `EMAIL_FROM` | The sender of the codes. | A sender Plunk does not accept stops codes being sent. |

To change one:

```sh
npx wrangler secret put <SECRET-NAME>
```

Do not put a secret on a command line. To change the sign-in secret without seeing it:

```sh
openssl rand -hex 32 | npx wrangler secret put BETTER_AUTH_SECRET
```

`npm run setup -- --set-secrets` sets the other four again from your answers and the token file. It
leaves the sign-in secret alone, because changing it signs everyone out.

## Connector keys

Besides the five secrets, a deployment can hold API keys for the Claude connector. They are not
Worker secrets: each is made with the admin tool and kept in the D1 database as a scrambled copy
(a SHA-256 hash), one per member address.

```sh
node scripts/admin.ts connector-key create <address>
node scripts/admin.ts connector-key list
node scripts/admin.ts connector-key revoke <address>
```

A key lets its holder add to the list and read it, and nothing else. Treat it like a password: the
key is shown once, when it is made. Making another for the same address replaces it. See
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

1. Take an export with the old token, so you have the list as it is:
   `node scripts/admin.ts export`
2. Make a new token in a new file, and set it as the secret:

   ```sh
   umask 077
   openssl rand -hex 32 > ~/.config/provisions/admin-token.new
   npx wrangler secret put ADMIN_TOKEN < ~/.config/provisions/admin-token.new
   mv ~/.config/provisions/admin-token.new ~/.config/provisions/admin-token
   ```

3. Sign everyone out, because a token holder can ask for a sign-in code for any listed address:
   set a new `BETTER_AUTH_SECRET` (see [the secrets](#the-secrets)), and run
   `node scripts/admin.ts end-sessions <address>` for every address on the list.
4. Take another export and run `node scripts/admin.ts check`. Compare the export with the first one.
5. Find out how it leaked and fix that.

## Sign-in codes and the daily limit

Each address can be sent at most 5 sign-in codes in an hour and 10 in 24 hours. A code lasts 10
minutes and allows 5 tries. A session lasts 180 days.

The limit counts requests for listed addresses, and anyone can make a request. So someone who knows
a listed address can use up that address's codes for the day, and the real owner then gets no email.
The way round it is a code from the admin tool, which does not use the limit or email:

```sh
node scripts/admin.ts sign-in-code <address>
```

It prints the code and how long it is valid. Give it to the person. The address you type is in your
shell history.

## Backups

When to export: before every upgrade, and before every import or restore. Otherwise once a month is
plenty.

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
with a new code after a restore of a new deployment.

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

Restore replaces what the server holds, stores included. A file with stores is refused, before anything is changed, by a server that is older than the tool (deploy the current version first). It takes an export of the current data
first (it prints the number of rows it wrote, stores among them) and refuses if that export would
not restore. Run `node scripts/admin.ts check` afterwards.

Both `restore` and `import --wipe` replace the data and start a new epoch (a new generation of the
list). A phone notices on its next sync. It throws away its copy of the rows, keeps its waiting
changes, pulls the new list from the start and sends its waiting changes to it. So an unsent change
is applied only if it still makes sense on the new data: edits, ticks and removals aimed at lines
that no longer exist are accepted and do nothing; a tap on a grid tile for an item that no longer
exists is refused by the server ("itemId names no item") and the phone keeps a mark of it; a newly typed item
is created. In effect, some unsent changes are kept and some have no effect. Do these when the phones have synced, and look at the list on the phones afterwards.

Export before every upgrade. See [upgrading](upgrading.md).

## Costs and limits

One household is expected to stay inside Cloudflare's free plan. Cloudflare's free allowances and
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
