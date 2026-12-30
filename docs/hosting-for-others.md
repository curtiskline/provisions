# Hosting for other households

One deployment can hold several unrelated households. You invite them; they use your deployment.
This page is for you, the person who runs it. It adds to [Self-hosting](self-hosting.md), which has
the details of every command.

Once other people's lists are in your deployment, you hold other people's email addresses and
shopping history. Keep them as carefully as you would keep a friend's house keys.

## Before you invite anyone

1. **Use the Workers Paid plan.** Cloudflare's free plan has daily limits, and every household in
   your deployment shares them. One busy day for one household can use up what is left for the
   others, and then everyone's sync fails until the limit resets. The paid plan has far higher
   limits. See Cloudflare's pages "Workers pricing", "Durable Objects pricing", "D1 pricing" and
   "Workers limits" for the current allowances. This guide does not quote them, because they change.
2. **Set a contact address.** People can read a privacy page at `/privacy` on your site, before they
   sign in. It names the person to write to. Put your address in `.provisions.local.json`:

   ```json
   { "contactEmail": "you@example.com" }
   ```

   Replace the example address with a real one that you read: the example is not a working address,
   and people who write to it get no answer. Then run `npm run deploy`. Without it the page tells
   people to ask whoever invited them. Use an address you are happy for strangers to see.
3. **Read the privacy page as your users will.** Open `https://<your-address>/privacy` in a browser
   where you are not signed in. Every sentence is a promise you now make. If something there is not
   true of how you run the service, change how you run it.
4. **Leave `ADMIN_SIGN_IN_CODES` unset.** It lets the admin tool hand you a working sign-in code for
   any address, which means you could sign in as anyone. Day to day you do not need it. If a person
   is stuck, the way out of the 3-codes-a-day limit is `invite cancel` and `invite` (see the table
   below). Turn the setting on only to rescue someone who has no other way in, and turn it off again.

## Making a household

```sh
node scripts/admin.ts household create "<name>" <address> [<address>...]
```

The first address becomes the household's owner when they join. Up to 10 addresses at once. The
tool prints the household's id and, for each address, whether the invitation email went out.

What the owner sees: an email that says they are invited to the shopping list `<name>`, with a link
to your site and the words "sign in with this email address; you will get a 6-digit code". They open
the site, ask for a code, type it, and are in, with an empty list. The invitation lasts 7 days.

When the tool says an address was "NOT emailed" (for example your `APP_URL` is not set, or email is
switched off), nothing was sent. The invitation still exists. Tell that person yourself: they open
your site and sign in with that exact address. The reason is printed next to the address.

Choose household names that are plain words. The Worker refuses to email a name that looks like a
link.

## Invite links

An invite link lets someone start their own household without you knowing their address first. You
make a link and send it to the people you mean to invite. Whoever opens it enters an email address
and a household name, signs in with the usual emailed code, and is the owner of the new household.

Make one in either of two ways:

- On the admin pages (see [Admin pages](#admin-pages-optional)), open "Invite links" and choose
  "Make an invite link".
- With the command-line tool:

  ```sh
  node scripts/admin.ts link create
  ```

  It prints the link, the date it stops working and how many households it can start. `link list`
  shows your links (id, when made, when it expires, uses such as `3 of 10`, and status) and never a
  link. `link revoke <id> --yes` stops a link from being used.

The numbers are fixed: a link lasts 30 days and can start up to 10 households. There is no setting
for either. When a link runs out, make another. The link is shown once, when you make it. Only a
scrambled copy is kept, so it cannot be shown again; if you lose it, make a new one. A link needs
`APP_URL` to be set (see [Self-hosting](self-hosting.md#the-secrets)), because the Worker writes the
link from it and never from the address of a request. Without it, nothing is made and the tool and
the page say so.

**What the person sees.** The link opens a page headed "Start your household" with two boxes, their
email address and a household name. They ask for a code, which is emailed to that address, type it,
and are in, with an empty list, as the owner. The name can be changed later in Settings. A link that
is unknown, expired, revoked or used up shows "This invite link no longer works." and says nothing
about which of those it is.

**How a use is counted.** A use is counted when someone submits their address and a household is
made for it, which is before they sign in. If they never sign in, the use stays counted and the
household stays in your list, empty. Someone who already has an account, or already holds a waiting
invitation, is not given a household: the page answers as if it had worked, they just sign in as
usual, and no use is counted. The same goes for an address that is not on `ALLOWED_EMAILS`, when
that is set.

**The invitation it makes.** The household is made with a waiting invitation for the address that
was entered, and it lasts 7 days. No email is sent by the page; the person asks for their own code
next. If they typed their address wrongly, nobody can sign in to that household and the use is
spent. To correct it, cancel the invitation and invite the right address, from that household's
page on the admin pages or with the tool (the household has no members yet, so `invite` works):

```sh
node scripts/admin.ts invite cancel <wrong-address> --yes --household <id>
node scripts/admin.ts invite <right-address> --household <id>
```

**Revoking.** A revoked link stops working for anyone new. Households already made from it stay, and
people who have already entered their address can still finish signing in.

**Limits you should know about.** Anyone who holds the link can use it, and it is only a link: it
can be forwarded or copied into another chat. Share it only with people you mean to invite, and
revoke it when you are done. A link cannot be guessed (it is 256 random bits), but anyone who is
handed one can use it.

## What members do themselves

After the owner joins, the household looks after itself in the app's Settings.

Any member can:

- invite people (up to 10 members in a household, up to 10 invitations waiting at once, and 10
  invitations a day from one household);
- cancel an invitation that has not been used (any of the household's, not only their own).

Only the owner can:

- rename the household;
- remove a member. The owner must have signed in within the last 24 hours, or the app asks for a
  fresh code first. An owner cannot be removed from Settings; you can do that with the admin tool.

Each member also makes their own Claude connector key in Settings (Connect Claude), if they want
one. You can only list and revoke keys (`node scripts/admin.ts connector-key list` and
`connector-key revoke <address>`; with more than one household, add `--household <id>`). You cannot
make one or read one: only a scrambled copy is stored.

Once a household has members, the admin tool's `invite` command refuses to add people to it: that
is the household's own decision. It still works for a household that has no members, such as one you
made that nobody has joined yet.

If a household's owner is locked out or gone, the household and its list are still there. Remove
the owner with `node scripts/admin.ts member remove <address> --yes`: if other members remain, the
one who joined first becomes the owner. If nobody is left, `invite <address>` brings in a new first
person, and because the household then has no owner, that person becomes its owner when they join.
To start over in a new household instead, `household create` makes one, and
`node scripts/admin.ts restore <export-file> --household <id>` puts an export's list into it.

## Removing a person, or a household

To remove one person: ask the owner to do it in Settings, or run
`node scripts/admin.ts member remove <address> --yes`. It deletes their account, their sign-in
records and their connector key at once. What they added to the list stays with the household. Their
phone keeps its copy of the list until they sign out or clear the site's data, which is why the
privacy page says so.

To delete a whole household:

```sh
node scripts/admin.ts export --household <id>
node scripts/admin.ts household delete --household <id> --yes
```

**This is permanent.** The list, its history, every member's account, their sign-in records, connector
keys and invitations go, and the admin tool cannot bring them back. Cloudflare's own recovery copies of the databases expire within 30 days. Export first, and give the owner the export
if they ask for a copy (the privacy page tells people they can). Delete the export file when it is no
longer needed.

## Putting a household back to an earlier time

If a household deleted half its list by mistake, you can restore just that household to how it was.
See [Put one household back to an earlier time](self-hosting.md#put-one-household-back-to-an-earlier-time).
It touches one household only.

## What you can see, and what you must not do with it

You can, because you hold the admin token:

- list every household and every member's and invited person's email address (`households`,
  `members`);
- export any household's whole list and history (`export --household <id>`);
- remove people and delete households;
- end anyone's sessions.

Do these only when someone has asked you for help, or when it is needed to keep the service
running. In particular:

- Do not read a household's list out of curiosity.
- Do not paste addresses, lists or exports into an issue, a chat or an AI tool you have not been
  given leave to use. The addresses you type into the admin tool also stay in your shell history.
- Do not keep exports longer than you need them. Delete them.
- Do not sign in as someone else. That is what `ADMIN_SIGN_IN_CODES` would allow, which is why it
  stays off.
- Treat the admin token like a root password. See [SECURITY.md](../SECURITY.md) for what it can do and
  how to replace it.

## Admin pages (optional)

Besides the command-line tool, you can switch on a few web pages for yourself: an overview of the
deployment, a list of households, and a page for each household. They are optional and off until you
set them up. A single-household deployment does not need them.

**What they are.** Pages at `/admin/` on a host name of their own, for you only. They show you how
much the deployment is used and who is in it, and they offer six everyday actions, plus a page for
[invite links](#invite-links).

**What they are not.** They are not a second way into anyone's list, and not a replacement for the
admin tool. None of their actions reads or changes what is on a list.

### What the pages show

- For the deployment: totals (households, people, people active in the last 7 and 30 days,
  invitations waiting, and sign-in codes sent in the last 24 hours) and the service settings
  (the version, the app's address, whether email sending is on, whether the allow list is set, and
  whether the helper setting `ADMIN_SIGN_IN_CODES` is on).
- For each household: counts (items added ever, known items, stores, imported purchases, changes,
  and size on disk) and dates.
- For each member: their email address, role, the day they joined, the day they were last active,
  how many devices they are signed in on, and whether they have a Claude connector key, with the day
  it was made and the day it was last used.

The pages never show item names, notes or store names. They never show IP addresses or browser
descriptions. "Last active" is taken from the sign-in record, so it can trail the truth by up to a
day. The privacy page tells people what the pages show, in the same terms.

### What you can do from them

Each action asks you to confirm first:

- make a household, and invite its first people;
- invite someone to a household that nobody has joined yet;
- cancel a waiting invitation;
- remove a member;
- sign a member out everywhere;
- revoke a member's Claude connector key.

The "Invite links" page makes and revokes invite links, with the same confirmation.

The pages limit how many invitations you can ask for from them in a day (`MAX_PAGE_INVITES_PER_DAY`
in `shared/limits.ts`). Everything else stays with the command-line tool, on purpose: deleting a
household, export, import, restore, starting a new epoch, and the helper that hands you a sign-in
code.

### How they are kept shut

- They are off unless an admin host name and all three Access settings below are set and valid. With
  any one missing, every `/admin` path answers 404.
- They live on their own host name, under `/admin/`. On that host the Worker answers nothing but
  `/admin`. On every other host, including your app's, `/admin` is a 404.
- Cloudflare Access sits in front of the admin host and does the sign-in. The Worker does not trust
  that alone. On every request it checks the Access token itself (its signature against your team's
  keys, its issuer, its audience and its expiry), and then checks the signed-in address against its
  own short list, `ADMIN_EMAILS`. A mistake in the Access policy alone does not open the pages.
- Every refusal is the same plain 404 that says nothing.
- The pages carry no script, a strict content policy, and are never cached. A form is accepted only
  from the admin host itself.

### Setting them up

1. **Pick an admin host name.** It must be in the same Cloudflare zone as your custom domain, and
   different from it, for example `admin.example.com` next to `app.example.com`. The pages need
   `customDomain` to be set already.
2. **Create the Access application.** In Cloudflare Zero Trust, create an Access application of the
   self-hosted kind for the whole admin host name, with no path. It must cover the whole host, not
   just `/admin`: the app's own files are answered by Cloudflare before the Worker sees the request,
   on every host name, so only an application on the whole host keeps them from a stranger.
   - Choose how you sign in (the sign-in methods, or "identity providers", you already have).
   - Add an Allow policy that includes only your own address (or addresses). Nobody else.
   - Choose a short session length. A day is a good default.
   - Copy the application's audience tag (the "AUD" tag). Note your team domain too, which has the
     form `https://<team>.cloudflareaccess.com`.
3. **Set the three secrets.** Each is asked for on a prompt, so it does not land in your shell
   history:

   ```sh
   npx wrangler secret put ACCESS_TEAM_DOMAIN --name <worker-name>
   npx wrangler secret put ACCESS_AUD --name <worker-name>
   npx wrangler secret put ADMIN_EMAILS --name <worker-name>
   ```

   `ACCESS_TEAM_DOMAIN` is `https://<team>.cloudflareaccess.com` and nothing more: no path, no port.
   `ACCESS_AUD` is the audience tag. `ADMIN_EMAILS` is a comma-separated list, for example
   `you@example.com`. Each address must be the one Access reports for your sign-in. For a GitHub
   sign-in that is the GitHub account's primary address, which may not be the one you expect. Case
   does not matter.
4. **Add `adminDomain` and deploy.** In `.provisions.local.json`:

   ```json
   {
     "customDomain": "app.example.com",
     "adminDomain": "admin.example.com"
   }
   ```

   Then run `npm run deploy` (see [Upgrading](upgrading.md#3-deploy)). It sets the plain variable
   `ADMIN_HOST` and lists the admin host name as a custom domain of the Worker. The file is refused
   if `adminDomain` is not a bare host name (no `https://`, no path), has no `customDomain` beside it,
   or is the same as `customDomain`.
5. **Check it.** Wait a minute for the deploy to reach every location, then:
   - [ ] In a browser where you are signed out, the admin host shows Cloudflare's sign-in at any
         path, including `/`.
   - [ ] `https://<your-address>/admin/` on the app's own host name is a 404.
   - [ ] After you sign in, `https://<admin-host>/admin/` shows the overview.
   - [ ] The member app and the command-line tool work as before.

A visit to the bare admin host name (no path) shows the member app's shell, which cannot work there,
because the app's files are answered before the Worker. If that bothers you, add a redirect from the
host's `/` to `/admin/` in Cloudflare. It is a nicety and nothing needs it.

### If the pages show 404 after sign-in

Every refusal looks the same to the browser, but the Worker's log says why. Each refusal on the admin
host writes one line, `{ "event": "admin_page_refused", "reason": "..." }`, to the Worker's log
(`npx wrangler tail`, or the Logs view in the Cloudflare dashboard). The reason is a short word or
code. It never holds an address, the token or a claim. Common causes:

- **`not_listed`**: the token is good, but the address in it is not in `ADMIN_EMAILS`. Compare it
  with the address your sign-in method gives Access (for GitHub, the primary address).
- **`ERR_JWT_CLAIM_VALIDATION_FAILED`**: the token's audience or issuer is not what the Worker
  expects. Check that `ACCESS_AUD` is the tag of THIS Access application, and that
  `ACCESS_TEAM_DOMAIN` is your team's own domain.
- **`no_token`**: the request reached the Worker without an Access token. The Access application
  does not cover this host name (or covers only a path), or the request did not come through Access.
- **`ERR_JWT_EXPIRED`** and other codes beginning `ERR_`: the token is out of date or could not be
  checked. Sign in again; if it stays, check `ACCESS_TEAM_DOMAIN` (a team that does not exist has no
  keys to check against).
- **No log line at all**: the Worker is not treating the request as an admin page request. Either
  one of the four settings is missing or invalid (a `ACCESS_TEAM_DOMAIN` with a path or a typo in its
  `cloudflareaccess.com` part, an `ACCESS_AUD` that is empty, an `ADMIN_EMAILS` with no valid
  address, an `ADMIN_HOST` that was not deployed), or the host name in the address bar is not the
  `adminDomain` you deployed. Probes of `/admin` on other hosts are not logged.

### Turning them off again

Remove `adminDomain` from `.provisions.local.json` and run `npm run deploy`. `ADMIN_HOST` is no longer set, so every `/admin` path answers 404, and the
host name is no longer listed as a route of the Worker (check in the Cloudflare dashboard that the
custom domain is gone if you want the name back for something else). Then delete the Access
application in Zero Trust, and, if you like, the three secrets (`npx wrangler secret delete
<SECRET-NAME>`). You can also leave the secrets in place: without `ADMIN_HOST` they do nothing.

## When a limit is reached

| Limit | What people see | What you do |
|---|---|---|
| Cloudflare Workers, D1 or Durable Objects allowance (on the paid plan) | Syncing fails or is slow. Changes made on a phone wait on the phone and are sent when it works again. Nothing is lost on the phone. | Look at usage in the Cloudflare dashboard. Check Cloudflare's "Workers pricing", "Durable Objects pricing", "D1 pricing" and "Workers limits" pages. Raise your limits or spend, or ask the busiest household to ease off. |
| The email provider's quota, or an outage at Plunk | Sign-in codes and invitation emails do not arrive. The sign-in screen says, as always, "If this address was invited, a code is on its way"; nothing tells the person it failed. People already signed in stay signed in. | Check your Plunk account's quota and status (see [The sign-in email does not arrive](self-hosting.md#the-sign-in-email-does-not-arrive)). Tell people to wait. As a last resort for one stuck person, turn on `ADMIN_SIGN_IN_CODES`, use `sign-in-code <address>`, and turn it off again. |
| Invitations: 10 members in a household, 10 invitations waiting at once, 10 invitations a day from one household, 100 invitations a day across the whole deployment (the constants are in `shared/household-rules.ts`) | The invitation is refused. A household that is full cannot add people until someone leaves or an invitation ends. | Wait until tomorrow, cancel an invitation that is no longer needed, or remove a member. An invitation lasts 7 days. |
| Sign-in codes: 5 an hour and 10 in 24 hours for a member; 3 in 24 hours for an invited person who has not signed in yet (`worker/code-limit.ts`) | The code does not arrive, and the screen looks the same as before. | Wait. For an invited person who used up their 3: `invite cancel <address> --yes` and then `invite <address>` (or `household create`) gives a fresh allowance. It never does this for a member. |
| An invite link: 30 days, 10 households | The page says "This invite link no longer works." | Make a new link (see [Invite links](#invite-links)). |
| Too many tries on one network address | "Too many tries. Wait a minute and try again." | Wait a minute. |

## Moving to a custom domain

A custom domain (for example `lists.example.com`) is easier to remember than a `workers.dev` address.
When you add one, people already use the old address, and their installed apps must keep working
until they move. Keep both addresses on for a while.

1. In `.provisions.local.json`, set both:

   ```json
   {
     "customDomain": "lists.example.com",
     "keepWorkersDev": true
   }
   ```

   `keepWorkersDev` is a JSON `true` (not the string `"true"`). It needs `customDomain`: without one
   the file is refused, because the `workers.dev` address is already on. Without `keepWorkersDev`, a
   custom domain turns the `workers.dev` address off at the next deploy.
2. Run `npm run deploy`. Both addresses now serve the same app and the same households.
3. Open the new address yourself and sign in before you tell anyone. A new domain's DNS and
   certificate can take a few minutes to start working.
4. Set `APP_URL` to the new address, so new invitations link to it:

   ```sh
   echo "https://<your-address>" | npx wrangler secret put APP_URL --name <worker-name>
   ```

   Running `npm run setup -- --set-secrets` later sets `APP_URL` again, from `customDomain` in
   `.provisions.local.json`, so keep that line in the file.
5. Tell people. Each person must **sign in again on the new address**, and **reinstall the app from
   it** (open the new address, then Add to Home Screen). Each address is a separate website to the
   phone, so it keeps a separate sign-in and a separate copy of the list. The new copy fills from the
   server in a moment.
6. If someone uses a Claude connector, its address in Claude is the old one (`https://<old
   address>/api/mcp`). A connector key does not belong to an address, so the same key works on both.
   Change the address in Claude to the new one before you turn the old one off.
7. Wait until people have moved. **Anything a phone had not sent yet stays on the old address**: the
   app keeps its waiting changes in the browser's storage for that address only, and sends them only
   when the app is opened online. So a phone that was offline must open the OLD app once more,
   online, to send them. Then the new address will show them.
8. Then remove `keepWorkersDev` (or set it to `false`), and deploy again. The old address stops
   working. An app still installed from it will show a connection problem. Anyone who never opened
   the old app online again loses the changes that were still waiting on that phone once the old
   address stops.

What needs no change for two addresses: sign-in works on each address by itself, the cross-site guard
compares each request with the address it arrived on, and the sign-in cookie belongs to one address.
`npm run setup` keeps `keepWorkersDev` and `contactEmail` in the file when you run it again.

## Costs

Your main cost is Cloudflare's Workers Paid plan, which is a monthly fee that includes
allowances well above what a few households use; anything beyond those is billed by use. Plunk
sends the emails, and has a free allowance and paid tiers; each sign-in and each invitation is one
email. Check each provider's current pricing page before you invite people, and look at the
Cloudflare dashboard after the first busy week to see where you are.
