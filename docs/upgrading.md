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

## An existing deployment and invitations

Nothing is required: a deployment from before invitation emails keeps working as it is, including
its `ALLOWED_EMAILS`. Invitation emails need the Worker to know its own address. Until `APP_URL` is
set, `invite` records the invitation and says the email was NOT sent, and you tell the person
yourself. Set it once, to the address people use (`https://host`, no path):

```sh
echo "https://<your-address>" | npx wrangler secret put APP_URL --name <worker-name>
```

`npm run setup` on an existing deployment sets it too when it is missing (it never overwrites one).
The optional settings `EMAIL_SENDING` and `ADMIN_SIGN_IN_CODES` are described in
[self-hosting](self-hosting.md#the-secrets).

## Upgrading to the households release

The rest of this section is filled in by the households release notes; what follows is about
Claude connector keys, which now belong to a member instead of an address.

**Connector keys.** Each key now belongs to the member who made it, and members make their own in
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
stop working until a household exists (made with the admin tool).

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

## Connector keys

The Claude connector (see [Connecting Claude](claude-connector.md)) adds one D1 migration, a table
for its keys. `npm run deploy` applies it with the others, so there is nothing else to do. A
deployment that never makes a key never uses the table.
