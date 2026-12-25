# Testing a new deployment on real phones

The automated browser tests (`npm run test:e2e`) run two simulated phones. This short list covers
what only real phones and a real deployment can show. Do it once after the first deploy, and again
after an upgrade that changes how the phones and the server talk.

Setting up, importing and upgrading are in [self-hosting](self-hosting.md), [import](import.md) and
[upgrading](upgrading.md). Placeholders are in `<angle brackets>`; never paste a real value into
this file, a commit or an issue.

## Before the phones

- [ ] The deployment is set up: `node scripts/admin.ts init --url https://<your-address>` prints
      `Set up: the list is ready and empty.` or `Already set up.`
- [ ] The sign-in screen shows in a desktop browser at the address.
- [ ] If you imported a history: `node scripts/admin.ts check` reports no violations, and the
      starting list matches the source on screen.
- [ ] You have an export: `node scripts/admin.ts export`.

## On each phone

- [ ] Open the address, ask for a code, and sign in. Note how long the email took, and whether the
      phone offered to fill the code in.
- [ ] Add the app to the home screen and open it from there.
- [ ] Add an item on one phone and see it appear on the other.

## Offline

- [ ] With a connection, open the app on both phones.
- [ ] Switch both to airplane mode. On each, add, tick and edit a few things.
- [ ] Reconnect. Both phones show the same, correct list.

## An upgrade with changes waiting

- [ ] With one offline change waiting on each phone, run `npm run deploy` again. Every
      build carries its own build stamp, so a redeploy of the same code is a new version to the
      phones; there is no need to edit `package.json`.
- [ ] Both installed apps update, and both deliver their waiting change.

## After a day of use

- [ ] Check the Durable Object's usage in the Cloudflare dashboard against the free plan.
- [ ] Take another export and confirm `node scripts/admin.ts check` is clean.
