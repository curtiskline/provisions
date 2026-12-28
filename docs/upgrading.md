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
household adds) changes how the household's data is stored. Take the export in step 1 BEFORE you
deploy it. Once the new version has run, the household's data is at a newer layout, and an older
build refuses to open it: it answers "server problem" and leaves the data alone. So rolling back the
code is not a way back. The export you took before deploying is what keeps your list safe: the new
tool restores it. An export from before the stores release restores fine with the new tool; it comes
back with no stores of its own, and every item reads as being in the default store.

The other direction does not work. A backup made by the new version is a newer file format
(version 2), and the old tool refuses it as newer, so it cannot be restored with the old tool.

## Rolling back

Keep this simple: redeploy the old code, and restore the export if the data changed shape.

1. Check out the old version: `git checkout <old-commit-or-tag>`, then `npm install`.
2. `npm run deploy`.
3. If the new version changed the stored data and the old version cannot read it, restore the export
   from step 1 (not after the stores release: see above, the old build will not open that data, and the
   old tool will not read a newer export): `node scripts/admin.ts restore <export-file> --url https://<your-address>`. A restore
   discards changes the phones have made since and not yet sent, so do it when they have synced, and
   tell the household. See [backups](self-hosting.md#backups).

D1 migrations only add. They are not undone by a rollback, and the old code works with them.

## Connector keys

The Claude connector (see [Connecting Claude](claude-connector.md)) adds one D1 migration, a table
for its keys. `npm run deploy` applies it with the others, so there is nothing else to do. A
deployment that never makes a key never uses the table.
