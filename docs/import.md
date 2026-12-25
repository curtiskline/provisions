# Importing from Todoist

The import reads your Todoist history so that the grid of regular items starts out knowing what you
buy. It is optional. A deployment with no import starts with an empty grid that fills as you use
it.

The file is personal data: every item you have bought and when. Keep it outside this repository, out
of cloud-synced folders, and out of issues and pull requests. The admin tool refuses to read it from
inside the repository.

## Get the file out of Todoist

The importer was written for, and tested with, the layout (`taskId,taskName,...,completedDate`)
that Todoist's "Export to Google Sheets" extension produced, with completed tasks included.
Include completed tasks, because the history is what the import is for. Then download the sheet
from Google Sheets as CSV (File, Download, Comma-separated values).

Todoist's ordinary "Export as CSV" template does not include completed tasks or these column
names, so it will not work.

Todoist may change the layout. Open the first line of your file and compare it with the table
below. If a required column is missing, the import stops with a message such as
`missing required column: taskId, completedDate` (it names every column that is missing). An empty
file stops with `the file is empty`. The tool does not convert other layouts.

Stop adding to the list in Todoist before you take the file you will import, so nothing is missing.

## The columns the importer reads

It reads the first row as column names, in any order, and ignores columns it does not know. These
five must be there:

| Column | Used for |
|---|---|
| `taskName` | The text of the line, such as `milk` or `2 avocados`. |
| `completed` | `true` when the task was ticked off. |
| `completedDate` | When it was ticked off. See [the timestamp format](#the-timestamp-format). |
| `createdDate` | When it was added. Same format. |
| `taskId` | Todoist's own ID. Required for rows that are not ticked (see below). |


## What it does with a row

- The text goes through the same splitting as typing on the Add screen: `2 avocados` becomes the
  item `avocados` with the note `2`.
- Spellings that mean the same item are combined: `Avocado`, `avocados` and `2 avocados` become one
  item. The most-used spelling is the name.
- A ticked row with a completed date becomes one purchase of that item on that day, in the time
  zone you choose.
- A row that is not ticked becomes a line on the list that is still to buy. Its note is the
  quantity, if any. It needs a `taskId`.

Every row that is not used is skipped and counted. The reasons, in the order they are checked:

1. The name is longer than 120 characters.
2. The name gives no usable match key (it is empty, or only symbols), or it holds a control
   character.
3. The `completed` column is neither `true` nor `false` (in any case).
4. A ticked row has no `completedDate`.
5. A ticked row's `completedDate` cannot be read (see the timestamp format).
6. A row that is not ticked has no `taskId`.
7. A row that is not ticked repeats a `taskId` already seen.

The dry run prints a count for each reason. For reasons 1 and 2 it also lists the first 30
characters of each skipped name, so you can look at them.

## The timestamp format

A date is read only in the form `YYYY-MM-DDTHH:MM:SS`, optionally followed by a fraction of a
second, and then the letter `Z`, meaning UTC: for example `2025-01-04T17:30:00Z` or
`2025-01-04T17:30:00.123456Z`. Anything else (a date with no time, a local time with no `Z`, a
different layout) cannot be read. For `completedDate` that skips the row. An unreadable `createdDate`
is not an error: it is treated as the earliest possible time.

Every ID is made from the file's own content, so sending a batch again after an interruption
changes nothing.

## The dry run

Start with a dry run. It reads the file and prints what it would do, and sends nothing. It does not
even need a token or an address.

```sh
node scripts/admin.ts import <path-to-csv> --timezone <zone> --dry-run
```

It prints, in this order:

1. The counts. Rows read, how many were completed and how many open, the time zone, the number of
   items and purchase days after combining, and the number of rows skipped, by reason.
2. The merge report. Which spellings were combined into one item, and which names were skipped
   because they were too long or had no usable name. This shows names, so it goes to your terminal
   only. `--report <file>` also writes it to a file outside the repository.
3. A replay of your history as if you had used the app. It goes through your shopping trips in
   date order and, for each item bought, asks whether the item would already have been on the grid
   (the first 30 tiles), or would have been found by searching because you had bought it before.
   The shares are what fraction of items could be added by a tap, by a search, or only by typing
   the whole name. The first trips are left out of the count, because a grid with no history is
   empty (20 by default; `--warm-up <trips>` changes it).

A high share by tap or search means the grid will be useful from the first week. A low one means
the history is small or very varied, and the grid will take longer to learn you. Neither is a reason
not to import.

The dry run warns if the server would refuse the import, and exits with a failure.

## Time zones

A purchase belongs to a day, and the day depends on the time zone: a task ticked at 22:30 in the
evening is the next day in UTC. Pass the zone you shop in as an IANA name:

```sh
node scripts/admin.ts import <path-to-csv> --timezone <zone>
```

Examples of a zone are `America/New_York` or `Europe/Paris`. With no `--timezone` the tool uses the
machine's own zone and prints which one. An unknown name is refused.

## The real import

Point the tool at your deployment and run it. The token is read from the token file (see
[self-hosting](self-hosting.md#the-admin-token)).

```sh
export PROVISIONS_URL=https://<your-address>
node scripts/admin.ts import <path-to-csv> --timezone <zone>
node scripts/admin.ts check
```

`check` reads every stored row and reports anything wrong. It should say `no violations`.

Compare the starting list with Todoist on screen.

## Importing later onto an empty list

A deployment that has been set up (`init`, which `npm run setup` runs) and holds no rows takes an
import without `--wipe`. That is the usual way: set up first, sign in, see that it works, then
import. The import adds to the empty list.

If the list already holds rows, the import is refused, and says so.

## `--wipe`

`--wipe` replaces everything on the server with the file. Use it to start over, or to import onto a
list you have been trying out.

```sh
node scripts/admin.ts import <path-to-csv> --timezone <zone> --wipe
```

Before it deletes anything the tool takes an export of the current data and stops if that export
would not restore. The wipe discards changes that phones have made but not yet sent, so do it when
the phones have synced.

If an import or a wipe is interrupted, run the same command again. It carries on.

## Afterwards

Take an export (`node scripts/admin.ts export`) so you have a copy of the imported list. See
[backups](self-hosting.md#backups).
