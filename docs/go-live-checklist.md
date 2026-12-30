# Testing a new deployment on real phones

The automated browser tests (`npm run test:e2e`) run two simulated phones. This short list covers
what only real phones and a real deployment can show. Do it once after the first deploy, and again
after an upgrade that changes how the phones and the server talk.

Setting up, importing and upgrading are in [self-hosting](self-hosting.md), [import](import.md) and
[upgrading](upgrading.md). If you will host other people's households, also do
[the extra checks below](#if-you-host-other-households). Placeholders are in `<angle brackets>`;
never paste a real value into this file, a commit or an issue.

Commands that work on one household take `--household <id>` when the deployment has more than one
(the ids are in `node scripts/admin.ts households`). The examples leave it out.

## Before the phones

- [ ] The deployment is set up: `node scripts/admin.ts households --url https://<your-address>`
      lists the household that setup made, and `node scripts/admin.ts members` lists the people
      invited to it. (A deployment with no household says so. `init --url https://<your-address>`
      prints `Already set up.` for a household that is ready.)
- [ ] The sign-in screen shows in a desktop browser at the address.
- [ ] `https://<your-address>/privacy` opens in a browser where you are not signed in.
- [ ] If you imported a history: `node scripts/admin.ts check` reports no violations, and the
      starting list matches the source on screen.
- [ ] You have an export: `node scripts/admin.ts export`.

## On each phone

- [ ] The invitation email arrived (or `members` says it was not sent: check that `APP_URL` is set,
      see [self-hosting](self-hosting.md#the-secrets)). If you use invite links instead, make one
      with `node scripts/admin.ts link create`, open it on the phone, and check the sign-in code
      arrives (see [invite links](hosting-for-others.md#invite-links)).
- [ ] Open the address, ask for a code, and sign in with the invited address. Note how long the
      email took, and whether the phone offered to fill the code in.
- [ ] Add the app to the home screen and open it from there.
- [ ] Add an item on one phone and see it appear on the other.
- [ ] In Settings, Household, invite one more address. The person gets an email, signs in, and
      appears under Household. Cancel or remove them afterwards if they are a test.

## Offline

- [ ] With a connection, open the app on both phones.
- [ ] Switch both to airplane mode. On each, add, tick and edit a few things.
- [ ] Reconnect. Both phones show the same, correct list.

## An upgrade with changes waiting

- [ ] With one offline change waiting on each phone, run `npm run deploy` again. Every
      build carries its own build stamp, so a redeploy of the same code is a new version to the
      phones; there is no need to edit `package.json`.
- [ ] Both installed apps update, and both deliver their waiting change.

## Claude (only if you use it)

- [ ] In Settings, Connect Claude, make a key, add it as a custom connector in Claude, and ask it
      to add an item. The item shows up on the phones. See [Connecting Claude](claude-connector.md).
- [ ] Revoke the test key if you do not mean to keep it.

## After a day of use

- [ ] Check the Durable Object's usage in the Cloudflare dashboard against the free plan.
- [ ] Take another export and confirm `node scripts/admin.ts check` is clean.

## If you host other households

[Hosting for other households](hosting-for-others.md) is the guide. Before you invite anyone outside
your own family, check that you have done its list:

- [ ] The Workers Paid plan is on, and you have read the privacy page as a stranger would.
- [ ] `contactEmail` is set and deployed, so the privacy page names a person to write to.
- [ ] `ADMIN_SIGN_IN_CODES` is not set.
- [ ] You made a test household with `household create`, and its owner got the email and signed in.
- [ ] You have exports of each household, and you know how to delete one.
- [ ] If you use the [admin pages](hosting-for-others.md#admin-pages-optional): the admin host name
      shows Cloudflare's sign-in to a signed-out browser at any path (including `/`), `/admin/` on
      the app's own address is a 404, `/admin/` shows the overview after you sign in, and the Access
      policy lists only your own address.
