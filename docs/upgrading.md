# Upgrading

An upgrade is a new version of the code deployed over your running deployment. The list on the
server is kept. Do these in order, and take your time over the first one.

## 1. Export with the version that is running

Before you change anything, take an export, while the old code is still what runs and reads the
data:

```sh
node scripts/admin.ts export --url https://<your-address>
```

The tool prints where the file went. Keep it until the upgrade is finished and checked. If you
cannot reach the deployment, stop and find out why before upgrading.

## 2. Get the new code

```sh
git pull
npm install
```

There are no tagged releases: upgrades follow the main branch. Read the commit messages (`git log`)
for anything that says the matching rules changed (step 5), or that needs a manual step.

## 3. Deploy

```sh
npm run deploy
```

This builds the app, checks that the build is for your deployment (it refuses a missing
`.provisions.local.json`, a placeholder database ID, or a leftover browser-test build), applies any
new D1 migrations to the remote database, and deploys the Worker. The secrets are not touched. The
address does not change.

A good run ends with Wrangler printing the address and a version ID for the new deployment. If it
fails part-way, run `npm run deploy` again: migrations only add, and applying them twice does
nothing.

A deploy, or a change to a secret, can take up to about 30 seconds to reach every Cloudflare
location. For a moment the old and the new code can both be answering. Wait a minute before you run
admin commands against a fresh deploy, and expect a request in that moment to meet either version.

If it refuses, it says why. `npm run setup` fixes a missing or incomplete local configuration.

## 4. Look at it

Open the address in a desktop browser. The sign-in screen should show. Then:

```sh
node scripts/admin.ts check --url https://<your-address>
```

It should report no violations.

## 5. If the matching rules changed

Items are matched by a key made from their name under a set of rules, which have a version (now
version 2). When a change to the code alters the rules, the stored keys are out of date until they are made
again. If the commit messages say so, or `check` says item keys are out of date with the matching
rules, run straight away, before anyone uses the app:

```sh
node scripts/admin.ts rekey --url https://<your-address>
node scripts/admin.ts check --url https://<your-address>
```

`rekey` rewrites the keys. If two items would end up with the same key it changes nothing, lists
them, and you combine them in the app and run it again. If an item has a name that gives no key, it
lists it, and you rename it in the app.

The order is export, deploy, `rekey`, `check`.

## How the phones update

Each phone keeps the version of the app it has until it finds a new one. A new version is installed
in the background and then waits. It is applied automatically when the app is next launched, and
also when the server says an update is required. Tapping "Update" (in the "A new version is ready."
bar) or "Update now" (in Settings) applies it at once. An automatic update never happens while
someone is typing in a field. Changes a phone has queued are kept and sent to the new version.

If the server needs a newer app than the phone has and none is waiting, the phone shows the chip
"Update needed" and the message "Update needed: close and reopen the app." Close the app fully and
open it again. It checks for a new version every five minutes meanwhile.

A different screen, "Update the app", appears when the list on the phone was saved by a newer
version of the app than the one running. Update the app, then try again. Nothing is deleted.

## Upgrading past the stores release

The release that added stores (a store for each item: Grocery Store, Drugstore, Target and any the
household adds) changes how the household's data is stored. Export first, as in step 1; that
advice stands for every upgrade, because it protects against other mistakes too. Once the new
version has run, the data is at a newer layout. A build from before the stores release cannot open
it: it answers "server problem" and leaves the data alone. The data is not damaged and not lost; it
is only unreadable to that old build.

An export from before the stores release restores fine with the new tool. It comes back with no
stores of its own, and every item reads as being in the default store.

Use the admin tool from the same version as the server:

- The old tool cannot export from, or restore to, a server on the new version, and it cannot read a
  backup made by the new version (file format version 2): it refuses that file as newer.
- The new tool restores to a server that is still on the old version only if the file has no stores.
  If the file has stores, it stops before it changes anything and says the server is older than the
  tool. Deploy the current version first, then run it again.

## Upgrading to the households release

Before this release a deployment held one household, and the secret `ALLOWED_EMAILS` said who could
sign in. Now a deployment can hold several households, and people get in by being invited. This
section is for a deployment that was running the single-household release. A deployment made with
the current `npm run setup` has none of this to do.

### Before you deploy

1. **Check that `ALLOWED_EMAILS` names everyone who uses the app.** The first request after the
   deploy turns it into the first household, and everything that belongs to an address NOT on it is
   deleted: the account, its sessions, its waiting sign-in codes and its Claude connector key. It
   cannot be undone. Wrangler cannot show you a secret's value, so if you are not sure, set it again
   with the whole list, separated by commas (`npx wrangler secret put ALLOWED_EMAILS`). Addresses
   match after trimming and lowercasing, nothing more. The order matters a little: the first listed
   address that already has an account becomes the household's owner.
2. **Make sure the secret is set.** With no `ALLOWED_EMAILS`, or an empty one, no household is made
   from it, and the list the deployment already holds has no household to belong to.
3. **Export first, as in step 1 above**, with the version that is running. Also note the D1
   bookmark, so you can go back to how the sign-in database is now: `npx wrangler d1 time-travel
   info <database-name>` prints it (the name is `<worker-name>-db` unless you chose another). A D1
   restore brings back everything as it was at that moment, including people the first request
   removed, and it forgets everything after it, so use it only as a last resort (see
   [backups](self-hosting.md#backups)).

### Deploy

Do steps 2 and 3 above (`git pull`, `npm install`, `npm run deploy`). The new migrations only add
tables (households, members, invitations, and keys that belong to a member), and the old code
works with them, so a deploy that stops half way is safe to run again.

### What the first request does

The migrations only add empty tables. The first request that needs to know who belongs to a
household does the rest, once: a sign-in or a signed-in phone, a Claude request with a key from before the
upgrade, or the first household command of the admin tool (`households`, `members`, `export`,
`check` and the rest all ask first). In one step it:

- makes the first household, with the id `household` (the same name the one list had before, so the
  list itself is untouched) and the name "Household". Its owner can rename it in Settings, then
  Household;
- makes each listed address that already has an account a member. The first of them, in the order of
  the list, is the owner;
- gives each listed address with no account an invitation that never expires. If nobody listed has
  an account, the first listed address is invited as the owner. These people sign in with an emailed
  code as usual, and join on their first sign-in. No email is sent for these invitations, so tell
  these people to sign in;
- deletes the accounts, sessions, sign-in codes and connector keys of every address that is not on
  the list;
- copies the connector keys of the members across (see below).

It happens once in a deployment's life, even if the household is deleted later.

What people notice: everyone who is on the list stays signed in, and a phone keeps its list and
anything it had not sent yet (the household keeps its id, and the phone's own database upgrades
itself the first time the new version loads). A phone that has the app open shows "A new version is
ready." (see [how the phones update](#how-the-phones-update)). The app then works as before, with
"Household" and "Connect Claude" in Settings.

Then look at the result:

```sh
node scripts/admin.ts members --url https://<your-address>
```

### `ALLOWED_EMAILS` afterwards

The list is read once to make the household. After that, adding someone is by invitation: a member
uses Settings, then Household, then "Invite someone" (or you use `invite` for a household with no
members).

The secret does still do one thing while it is set: it is an extra gate on top of membership. An
address that is not on it is refused at sign-in, and a signed-in person who is not on it is signed
out, even a member, and an invited address gets no code. Nothing is deleted. So while it is set, a
person invited after the upgrade cannot sign in until their address is also on the list (or the
list is gone). Putting an address back on the list lets that person in again.

You can delete it once `members` shows the people you expect (never before the first request has
run, or no household is made from it). Run `members` first. If it ends with

```text
WARNING: 1 of these are not on ALLOWED_EMAILS. They are blocked only while that list is set: remove
them (member remove) or cancel them (invite cancel) before you delete the list, or they will be able
to sign in.
```

then the lines marked `NOT ON ALLOWED_EMAILS` are people the list is blocking now. Usually they are
the people you invited after the upgrade, and deleting the list is what lets them in. If you do not
want one of them in, remove them (`member remove <address> --yes`) or cancel their invitation
(`invite cancel <address> --yes`) first. Then:

```sh
npx wrangler secret delete ALLOWED_EMAILS
```

The change can take up to about 30 seconds to reach everywhere. Nobody is signed out by it.

### Set `APP_URL` before inviting anyone

Invitation emails need the Worker to know its own address. Until `APP_URL` is set, an invitation is
recorded but no email goes out, and the admin tool says so (members' invitations from Settings
simply send nothing). Set it once, to the address people use (`https://host`, no path):

```sh
echo "https://<your-address>" | npx wrangler secret put APP_URL --name <worker-name>
```

`npm run setup` on an existing deployment sets it too when it is missing (it never overwrites one).
The optional settings `EMAIL_SENDING`, `ADMIN_SIGN_IN_CODES` and `CONTACT_EMAIL` are described in
[self-hosting](self-hosting.md#the-secrets). Also read [Hosting for other
households](hosting-for-others.md) before you invite people outside your family.

### Connector keys

Each key now belongs to the member who made it, and members make their own in
the app (Settings, Connect Claude). `node scripts/admin.ts connector-key create` is gone: the
operator can list the keys of a household (`connector-key list`) and revoke one
(`connector-key revoke <address>`), never make one. Existing keys keep working after the upgrade,
with the same key text: the migration copies the key of every address that belongs to a member into
a new table, and a key for an address with no account, or an account that is not a member of a
household, is not carried over (that person makes a new one in Settings). The old table is left in
place and is dropped in a later release. Until then every removal and revocation deletes from both.

**Make no key commands during this deploy.** Run no `connector-key` command (and have nobody make
or revoke a key) from the moment you run `npm run deploy` until it has finished. The migration
runs before the new code is live, and a key created or revoked by the old code in those minutes
would not be copied. In particular, a key you REVOKE with the old tool in the minutes between the
migration being applied and the new code being deployed comes back to life when the new code
starts, because the copy the migration made still holds it. So run no key commands in that window;
if one was run, revoke the key again afterwards with the new tool (`connector-key revoke
<address>`).

A deployment upgraded from one household, which has no household or member yet when the migration
runs, gets its keys carried over when its first household is made from `ALLOWED_EMAILS`; the keys
of addresses not on the list are deleted then. That step is started by the first request from
someone who is signed in or signing in, or by a request with a key from before the upgrade. A
request with an unknown key never starts it. A key for an address that has never signed in (it has
no account yet) is not carried over, and that person makes a new key in Settings once they have
signed in. A deployment with an empty `ALLOWED_EMAILS` gets no first household, so its old keys
stop working until one exists (see point 2 of "Before you deploy").

## Upgrading to 0.10.0 (admin pages)

Version 0.10.0 adds optional admin web pages for the operator (see
[Admin pages](hosting-for-others.md#admin-pages-optional)). There is no migration and nothing to do:
the pages are off unless you set `adminDomain` and the three Access secrets, and with them off every
`/admin` path answers 404 as before. The text of the privacy page changed (it now says what the
admin pages show), and its "Last changed" date is 29 December 2026. If you host other people, read
it again as they will.

## Upgrading to 0.11.1 (admin page buttons)

Version 0.11.1 fixes the admin pages: in 0.10.0 to 0.11.0 every button on them (invite, remove,
create a household, make or revoke an invite link) answered "Not found", because the pages were
sent with a header that made browsers leave the page's address out of the form they posted, and
the Worker refuses an admin form that does not come from the admin pages. Reading the pages
worked, and the command-line tool was not affected. There is no migration and nothing to set:
deploy, then reload any admin page you have open.

## Upgrading to 0.11.0 (invite links)

Version 0.11.0 adds invite links (see [Invite links](hosting-for-others.md#invite-links)). It has
one new migration, `0005`, which adds a table for the links and is applied by `npm run deploy`.
There is nothing to do for an existing deployment: links are off until you make one, from the admin
pages or with `node scripts/admin.ts link create`, and a link needs `APP_URL` to be set. The text of
the privacy page did not change.

## Rolling back

After the stores release has run, do not go back to a version from before it. That old version
cannot open the data, so the app would show "server problem" and the old tool cannot export from
it or restore to it either. Restoring an old export is not needed and not a way back. If you did
this by mistake, deploy the current version again: the data is intact and the app opens as before.

For a rollback to a version that is not from before the stores release, or from a release that
changed nothing about the stored data:

1. Check out the old version: `git checkout <old-commit-or-tag>`, then `npm install`.
2. `npm run deploy`.
3. If the data changed shape and that version cannot read it, restore the export from step 1 with
   the tool from that same version: `node scripts/admin.ts restore <export-file> --url https://<your-address>`.
   A restore discards changes the phones have made since and not yet sent, so do it when they have
   synced, and tell the household. See [backups](self-hosting.md#backups).

D1 migrations only add. They are not undone by a rollback, and the old code works with them.

Rolling back past the households release does not bring back what the first request deleted (the
accounts, sessions and keys of addresses that were not on `ALLOWED_EMAILS`). A phone whose app has
already upgraded its own database to the households release shows the "Update the app" screen when
an older build opens it (see [how the phones update](#how-the-phones-update)); nothing is deleted.

## Connector keys

The Claude connector (see [Connecting Claude](claude-connector.md)) keeps its keys in D1 tables that
the migrations add. `npm run deploy` applies them with the others, so there is nothing else to do.
A deployment where nobody makes a key never uses them.
