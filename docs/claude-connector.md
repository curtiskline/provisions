# Connecting Claude

You can let Claude put things on your shopping list. Ask it for a recipe, say "add the ingredients
to the list", and the items turn up on your phones with the rest of the list.

This is optional. Nothing changes for you until you make a key (below). It works through a
"custom connector": a web address in your own deployment that Claude's servers call, using a key
that only you have. Each member makes their own key, in the app, in Settings, then Connect Claude.
The key is the only way in: there is no "sign in with your account" step for the connector (OAuth
sign-in for it is not built), so Claude is given the key instead.

Placeholders are in `<angle brackets>`. Never paste a real key into a file in this repository, a
commit or an issue.

## What it does, and what it does not

Claude can:

- **Add items** to the list. It puts quantities in the note ("flour", note "2 cups") the way pasting
  does. An item that is already on the list is not added a second time, unless you give a note
  the line does not have yet: then the note is added to its line.
- **Read the list**: what is still to buy, urgent items first.
- **See and use stores.** Each item belongs to a store (Grocery Store, Drugstore, Target, and any
  the household added). When Claude reads the list it sees the store each line is under and the
  household's stores, default first. When it adds an item, it can name a store. That is used only
  for an item the household has never had; an item it already has stays at its own store, and Claude
  is told so. A store name that does not exist is not created: a new item goes to the default store, a
  known item stays where it is, and Claude is told either way.
- **Look up items the household already uses**, so it can reuse "Cherry tomatoes" instead of adding
  "cherry tomato" next to it. Adding already matches an existing item by name (case, singular or
  plural), so this is only for names that differ.

Claude cannot create, rename or remove a store, or move an item from one store to another (do
that in the app). It cannot remove an item, check one off, change one, or see anything but the
names, notes, urgent marks and stores of the open lines and the names of items the household has
used before. It cannot see who added what (the app does not record that either). An item it adds looks like any other, and you remove or
check it off on your phone as usual.

## What Claude and Anthropic can see

When Claude uses the connector, what it asks for and what comes back is part of your conversation
with Claude. That means:

- When it reads the list or looks up an item, the list's contents (item names and notes) are sent to
  Claude and become part of that conversation. What Anthropic does with a conversation is covered by
  Anthropic's terms and your Claude settings, not by this project.
- The calls come from Anthropic's servers to your Worker, over the internet, each carrying your key.
  Your phones are not involved.
- Your Worker's logs show that a call happened and how many items it held. They never hold item
  names, notes, addresses or keys.

If you would rather Claude never saw your list, do not make a key.

The list is shared by the household, so a key reads and adds to the whole list, whoever made it.

## Setting it up

You need to be signed in to the app, and a Claude account where you can add a custom connector.
Whether you can, and where, depends on your Claude plan and app; see Claude's own help pages.

1. In the app, open Settings, then Connect Claude, and tap "Create key". If you have not signed in
   within the last 24 hours, the app asks for a code it emails to you first, signs you in again in
   place and carries on; your list and anything not yet sent are left as they are. The key is shown
   once, with a Copy button and the connector address (`https://<your-address>/api/mcp`). It cannot
   be shown again, and the server keeps only a scrambled copy that cannot be turned back into it.
   Copy it somewhere private now, such as a password manager. If you lose it, make another (the
   old one stops working). You can make at most five keys a day.
2. In Claude, open Settings, then Connectors, and add a custom connector.
3. For the address, paste the connector address from the app.
4. For the sign-in method, choose "API key" and paste the key. If Claude asks how to send it,
   choose the Authorization header.

The key is accepted with or without the word `Bearer` in front of it, and also as an `X-API-Key`
header. The exact words on Claude's screens may differ from these, and they change over time. What
matters is the address and the key.

Each person adds the connector to their own Claude account, with a key of their own, made by them
in Settings. There is one key per member, and making a second one replaces the first.

## Trying it

Start a conversation and ask, for example:

- "Add the ingredients for that recipe to my shopping list."
- "What is on the shopping list right now?"
- "Do we already have an item for tomatoes? If so, add two tins."
- "Add milk, eggs and 500 g of butter to the list."
- "Add plasters to the list, under the drugstore."

An exchange might go like this:

> **You:** Add plasters and a toothbrush to the list, under the drugstore.
>
> **Claude:** Added 2 items: plasters, toothbrush, both under Drugstore.
>
> **You:** Also add soap, from Target.
>
> **Claude:** Soap was already on your list under Drugstore, so I left it there. I cannot move it
> to Target; you can do that in the app.

Open the app on a phone. The new lines arrive within a few seconds.

## Taking a key away

In Settings, Connect Claude shows whether you have a key, when it was made and when it was last
used (a day, updated at most once an hour). "Revoke" stops it working at once. "Replace key" makes
a new key and the old one stops working the moment the new one exists (do this if the key may have
been pasted somewhere it should not have been); then put the new key in Claude's connector settings.
Revoking or replacing takes effect on that connection's next call. Revoking needs no recent
sign-in; making or replacing a key does.

The person who runs the deployment can see who has a key and when it was last used, and can revoke
one, but cannot make one or see one:

```sh
node scripts/admin.ts connector-key list [--household <id>]
node scripts/admin.ts connector-key revoke <address> [--household <id>]
```

A key works only while its owner is a member of a household and, while `ALLOWED_EMAILS` is set, is
on that list (see [people](self-hosting.md#people)). It acts on that member's household only (the
one they belong to when the call is made). If the address is taken off the list the key stops
working but is not deleted: it works again if the address is put back. Removing the member (a
household owner removing them in Settings, or `member remove`) deletes their key with their account,
and deleting a household deletes the keys of its members. Someone who is later invited back, to this
household or another, starts with no key.

If a key may have leaked, revoke it. It can add to your list and read it, and nothing more. It
cannot sign in to the app and it cannot reach the admin routes.

## Trying it without Claude

To check that the address answers, from a terminal (placeholders only; keep the real key out of
files and shell history where you can):

```sh
curl -sS -X POST https://<your-address>/api/mcp \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A JSON answer listing `add_items`, `get_list` and `find_items` means it works. A 401 means the key
is wrong, revoked or replaced.

## Costs and limits

Each call reads the household's rows from the Durable Object, so it counts toward the same
Cloudflare allowances as the app (a call reads more rows than a phone's sync does). One call adds at
most 50 items, a lookup takes at most 25 names at once, and the connector stops adding once 500
lines are open on the list. A request body is at most 256 KB, and a batch of
several calls in one request is refused.

## When it does not work

- **Claude says it cannot connect, or the connector is refused (401).** The key is wrong (pasted
  with a space or a line break, or not a key at all), was revoked or replaced, or its
  owner is no longer a member, or is not on `ALLOWED_EMAILS` while that list is set. Settings, Connect
  Claude (or `connector-key list`, for the operator) shows whether there is a key; make a new one in
  Settings if in doubt.
- **"This list is not set up yet."** The deployment has no list yet. Run
  `node scripts/admin.ts init --url https://<your-address>` (see
  [when something is wrong](self-hosting.md#when-something-is-wrong)).
- **Claude cannot find the connector's tools.** Check that the address ends in `/api/mcp` and starts
  with `https://`.
- **An item came out under a different name.** If the household already has an item that matches
  (kiwi and kiwis match, for example), Claude's item goes on that item, under the household's own
  spelling.
- **See what is happening.** `npx wrangler tail <worker-name>` shows one line per call, with the
  tool and counts.

## How well it has been tested

The connector is tested against the MCP protocol (the standard Claude uses to talk to connectors)
with the official MCP client library, in this repository's tests. It has also been used from Claude
as a custom connector, added with a key as described above, and it works. Connecting uses a key
sent in a header, as this page describes; OAuth sign-in for the connector is not built.
If it does not work for you, an issue with what you saw (no keys, no list contents) is welcome.

## Notes for the curious

- The connector is one route, `POST /api/mcp`, on the same Worker as the app. It keeps no sessions
  and sends no streams: every call is a plain request with a plain JSON answer.
- Items Claude adds go through exactly the same path as items from a phone, so they are in the same
  history, appear on phones on their next sync, and pass `node scripts/admin.ts check`.
- A key is `pvc_` followed by 43 characters. Only its SHA-256 is stored.
