# Connecting Claude

You can let Claude put things on your shopping list. Ask it for a recipe, say "add the ingredients
to the list", and the items turn up on your phones with the rest of the list.

This is optional. Nothing changes for you until you make a key (below). It works through a
"custom connector": a web address in your own deployment that Claude's servers call, using a key
that only you have.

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

The list is shared by the household, so a key reads and adds to the whole list, whoever's address it
is made for.

## Setting it up

You need the admin tool working (see [using the admin tool](self-hosting.md#using-the-admin-tool))
and a Claude account where you can add a custom connector. Whether you can, and where, depends on
your Claude plan and app; see Claude's own help pages.

1. Make a key for a member (an address that has signed in; it must also be on `ALLOWED_EMAILS` while that list is set):

   ```sh
   node scripts/admin.ts connector-key create <address>
   ```

   It prints the key once, the connector address (`https://<your-address>/api/mcp`) and the steps
   below. The key is shown only this one time, and the server keeps only a scrambled copy that
   cannot be turned back into it. Copy it somewhere private now, such as a password manager. If you
   lose it, make another (the old one stops working).

   The tool needs your deployment's address: pass `--url https://<your-address>` or set
   `PROVISIONS_URL` once (the same address the app is at, see
   [using the admin tool](self-hosting.md#using-the-admin-tool)).

2. In Claude, open Settings, then Connectors, and add a custom connector.
3. For the address, paste `https://<your-address>/api/mcp`.
4. For the sign-in method, choose "API key" and paste the key. If Claude asks how to send it,
   choose the Authorization header.

The key is accepted with or without the word `Bearer` in front of it, and also as an `X-API-Key`
header. The exact words on Claude's screens may differ from these, and they change over time. What
matters is the address and the key.

Each person adds the connector to their own Claude account, with a key of their own: run
`connector-key create` once for each address. There is one key per address, and making a second one
replaces the first.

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

To see who has a key and when it was last used:

```sh
node scripts/admin.ts connector-key list
```

To stop a key working at once:

```sh
node scripts/admin.ts connector-key revoke <address>
```

Revoking or replacing a key takes effect on that connection's next call. "Last used" is shown as a
day, and is updated at most once an hour.

To change a key (for example because it was pasted somewhere it should not have been), make a new
one for the same address with `connector-key create`: the old key stops working the moment the new
one exists. Then put the new key in Claude's connector settings.

A key works only while its address belongs to a member of a household and, while `ALLOWED_EMAILS` is
set, is on that list (see [people](self-hosting.md#people)). It acts on that member's household
only. If the address is taken off the list the key stops working but is not deleted: it works again
if the address is put back. Removing the member (`member remove`) deletes the key with their
account.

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
most 50 items, and the connector stops adding once 500 lines are open on the list. A request body is at most 256 KB, and a batch of
several calls in one request is refused.

## When it does not work

- **Claude says it cannot connect, or the connector is refused (401).** The key is wrong (pasted
  with a space or a line break, or not a key at all), was revoked or replaced, or its
  address is no longer a member, or is not on `ALLOWED_EMAILS` while that list is set. Run `connector-key list` to see whether the address has a
  key, and make a new one if in doubt.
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

The connector has been tested against the MCP protocol (the standard Claude uses to talk to
connectors) with the official MCP client library, in this repository's tests. It has not been tested
inside Claude's apps. The first person to connect Claude to a deployment is the first to try that.
If it does not work for you, an issue with what you saw (no keys, no list contents) is welcome.

## Notes for the curious

- The connector is one route, `POST /api/mcp`, on the same Worker as the app. It keeps no sessions
  and sends no streams: every call is a plain request with a plain JSON answer.
- Items Claude adds go through exactly the same path as items from a phone, so they are in the same
  history, appear on phones on their next sync, and pass `node scripts/admin.ts check`.
- A key is `pvc_` followed by 43 characters. Only its SHA-256 is stored.
