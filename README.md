# Provisions

A shared shopping list for a household. Everyone's phone shows the same list, it keeps working
offline, and the things you buy every week become one tap away as the list learns what you buy.

Provisions is for a small household that wants to own its list. You deploy your own copy to your own
Cloudflare account. There is no hosted service and no sign-up page: people get in because someone
invited them. You can also invite other households to use your deployment, by address or with an
invite link (see [Hosting for other households](docs/hosting-for-others.md#invite-links)).

<p align="center">
  <img src="docs/screenshots/list.png" width="230" alt="The shopping list: lines to buy, with checked lines below">
  &nbsp;
  <img src="docs/screenshots/add.png" width="230" alt="The Add screen: the grid of regular items and the search box">
  &nbsp;
  <img src="docs/screenshots/paste.png" width="230" alt="Pasted lines being reviewed before they are added">
</p>

## What it does

- One flat list, shared by the phones of one household. A change on one phone reaches the others.
- Each item belongs to a store: Grocery Store by default, plus Drugstore, Target and any you add.
  When the open items are in more than one store, the list is shown in a section for each.
- Keeps working offline. Changes wait on the phone and are sent when there is a connection.
- Add by tapping. The grid shows what you buy most, in fixed positions. It starts empty and fills as
  you buy, or from an import. Search finds anything bought before.
- Paste a list of ingredients or notes. Each line is split into an item and a note, and you check
  the result before it is added.
- Installs to the home screen on iPhone and Android. It is a web app, not a store app.
- Households and invitations. One deployment can hold several households, and none can see
  another's list. The operator makes a household with the admin tool. After that its members invite
  people, cancel invitations, rename the household and remove people from Settings. Invitations
  go out by email, and a household has at most 10 members. The operator can also make an invite
  link, which lasts 30 days and lets up to 10 people each start a household of their own.
- Sign-in is a six-digit code sent by email to a member's address, or to an address that has been
  invited. There are no passwords.
- Imports a simple CSV you can make from any list, or a Todoist export, so the grid starts out
  knowing what you buy.
- Optionally, lets Claude add items to the list and read it, through a key that each member makes
  for themselves in Settings and can revoke. See [Connecting Claude](docs/claude-connector.md).
  Claude can see which store each item is under and file a new item under one; managing stores stays
  in the app. The connector uses a key, not an OAuth sign-in.
- Optional admin web pages for the operator, behind Cloudflare Access: counts and dates only, never
  what is on a list. See [Admin pages](docs/hosting-for-others.md#admin-pages-optional).
- A privacy page at `/privacy` that says what is kept about people and who handles it. You can set
  a contact address on it. See [Hosting for other households](docs/hosting-for-others.md).

## How it works

One Cloudflare Worker serves the app and its API. Each household's list lives in its own Durable
Object, and sign-in, households, members and invitations live in a D1 database. Emails go through
Plunk. The phone keeps its own copy of the list and syncs when it can, so it works offline. The
operator looks after the deployment with a command line tool (`scripts/admin.ts`) that reads a token
file on their own computer.

## What you need before you start

- A computer to run setup from. It was developed and tested on macOS. Linux should work the same.
  On Windows use WSL.
- git, Node 24 or newer, and npm. (`openssl` is needed only if you set up by hand.)
- A Cloudflare account. The free plan is enough. The app is one Worker (a small program that runs
  on Cloudflare's servers), one SQLite Durable Object (Cloudflare's way of keeping one piece of
  data in one place) and one small D1 database (Cloudflare's SQL database).
  A new account needs a workers.dev subdomain before the first deploy. Setup runs Wrangler
  (Cloudflare's command line tool) without a terminal, so it cannot answer Wrangler's question
  about registering one. Open "Workers & Pages" in the Cloudflare dashboard once and choose the
  subdomain there before you run setup.
- A Plunk account (useplunk.com) and a domain whose DNS you control. Plunk sends the sign-in
  codes, and only from a domain you have verified with it. There is no way round this: without a
  domain you control, nobody can sign in. It is the slowest step. See
  [the email domain](docs/self-hosting.md#the-email-domain).
- A custom domain for the app itself is optional. Without one the app lives at a `workers.dev`
  address. Read [the section on the address](docs/self-hosting.md#the-address-is-permanent) first:
  it cannot be changed later without starting the phones over.

The aim is about 30 minutes once the Plunk domain is verified. DNS changes can add time.

## Quick start

```sh
git clone https://github.com/curtiskline/provisions.git
cd provisions
npm install
npx wrangler login
npm run setup
```

Clone it directly unless you plan to change the code. Upgrading is `git pull`. If you do plan to
change it, fork the repository first and clone your fork. There are no tagged releases: upgrades
follow the main branch.

`npx wrangler login` opens a browser to log in to Cloudflare.

`npm run setup` asks up to six questions: a Worker name, an app name and an optional custom domain,
and, on the first deploy, the addresses of the first household's people, the sender address and the
Plunk key. The addresses go in the one question, separated by commas (up to 10; the first is the
household's owner). Setup checks the answers, and then creates the database, deploys the Worker,
makes the first household and emails each person an invitation. Adding people later is under
[People](docs/self-hosting.md#people). Run `npm run setup -- --dry-run` first to see the steps
without changing anything.

A good run prints one line per step and then where to go:

```text
[1/9] Check the Cloudflare login: done
[2/9] Find or create the D1 database: done
[3/9] Write .provisions.local.json and the Wrangler configuration: done
[4/9] Apply the D1 migrations: done
[5/9] Find or create the admin token file: done
[6/9] Build the app: done
[7/9] Deploy the Worker: done
[8/9] Wait for the deployment: done
[9/9] Make the first household: done

Setup is finished. Next:
  1. Open https://<your-address> on a phone and sign in ...
```

The address of your app is in those last lines. Step 8 can wait up to about three minutes for a new
deployment (or a new custom domain) to answer.

If a step fails, setup prints `Step N (...) failed:` with the reason. Run `npm run setup` again and
it continues from there: what already exists is reported as skipped.

Then, on each phone:

- iPhone: open the address in Safari, tap Share, then Add to Home Screen.
- Android: open it in Chrome, then use the install prompt or the menu and choose Add to Home
  screen.

Sign in with an address you gave for the first household (the code comes by email, and so does the
invitation). Opened from the home screen, the app has no browser bar, and after the first load it
works offline.

If the sign-in email does not arrive, see
[The sign-in email does not arrive](docs/self-hosting.md#the-sign-in-email-does-not-arrive).

## Guides

- [Self-hosting](docs/self-hosting.md): the setup in detail, doing it by hand, the email domain,
  people, secrets and settings, backups, costs and limits.
- [Importing your history](docs/import.md): a simple CSV (with a template) or a Todoist export
- [Connecting Claude](docs/claude-connector.md): let Claude add items to the list.
- [Upgrading](docs/upgrading.md), including the step from the single-household release.
- [Hosting for other households](docs/hosting-for-others.md): inviting people who are not your family,
  invite links, what you can see, limits, and moving to a custom domain.
- [Contributing](CONTRIBUTING.md), including how to run the tests
- [Reporting a security problem](SECURITY.md), and how households are kept apart
- [Testing a new deployment on real phones](docs/go-live-checklist.md)

## What it deliberately does not do

- Run as a hosted service: there is no sign-up page, and you run your own deployment.
- Group items by aisle or category, or learn the order of a shop.
- Send notifications, or sync while the app is closed.
- Show who added an item.
- Track recipes, meal plans, pantry stock, prices or barcodes.
- Use email services other than Plunk, or sign in with a password or a social account.
- Import from other apps directly (arrange your list into the simple CSV instead), or keep syncing
  with another list app afterwards.
- Let a person delete their own account or download their list from the app. The operator does
  both, on request.
- Ship native iOS or Android apps.

## Support

This is published as it is. It was built for one household first, and it works for that household.
Issues are welcome, and so are pull requests that fit the list above. There is no promise of
support, of replies, or of any particular feature.

## Licence

MIT. See [LICENSE](LICENSE).
