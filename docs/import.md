# Importing your history

The import loads a list of what you have bought, and what is still to buy, so that the grid of
regular items starts out knowing what you buy. It is optional, and it is one-time and command line
only: there is no import screen in the app, and nothing stays connected to the file or to the app it
came from. A deployment with no import starts with an empty grid that simply fills as you shop.

An import goes into ONE household's list. See [Which household](#which-household).

Two layouts are read, and the first row of the file says which one it is:

- the [simple layout](#the-simple-layout): three columns that you can make in any spreadsheet, for a
  list from any app that can export something;
- the [Todoist layout](#importing-from-todoist): the file Todoist's export produces.

The file is personal data: every item you have bought and when. Keep it outside this repository, out
of cloud-synced folders, and out of issues and pull requests. The admin tool refuses to read it from
inside the repository.

## The simple layout

This is for a list kept anywhere: another list app, a notes app, a spreadsheet. Most can export or
copy out something. Arrange it into three columns in a spreadsheet and save it as CSV. Start from
the [template](import-template.csv), which holds made-up groceries that show every case.

The first row is column names, in any order, in any capitals and with or without spaces around
them. Columns it does not know are ignored. A file that has an `item` column is read as a simple
file, whatever other columns it holds.

The file must be comma-separated and saved as UTF-8. Where a spreadsheet program offers several
kinds of CSV, pick the one that says UTF-8 and comma-delimited. A semicolon- or tab-separated file,
or one saved as UTF-16 or in an older text encoding, is refused with a message that says so.

Cells are read as plain text. A leading apostrophe, quotation marks or a formula such as
`=SUM(A1)` become part of the item, so clean those up in the spreadsheet first.

| Column | Required | Meaning |
|---|---|---|
| `item` | yes | The item text, such as `milk` or `2 avocados`. |
| `note` | no (the column may be left out) | A quantity or detail for a line still to buy, such as `1 kg bag`. |
| `bought` | no (the column may be left out) | The day it was bought, as `YYYY-MM-DD`. Leave it blank for something still to buy now. |

If the spreadsheet turns your dates into something else on export (`3/9/2026`, or a date with a
time), format the column as text, or give it the custom date format `yyyy-mm-dd`, and check the first
few rows of the saved CSV in a plain text editor before you import.

### What it does with a row

- The item text goes through the same splitting as typing on the Add screen: `2 avocados` is the
  item `avocados`, whatever else the row holds. The item never depends on the note or the date.
- Spellings that mean the same item are combined: `Avocado`, `avocados` and `2 avocados` become one
  item, named by its most-used spelling. A tie goes to the most recent: a line still to buy counts
  as more recent than any purchase date, then the later purchase date, then the later row in the
  file.
- A row with a `bought` date is one purchase of that item on that day. The date is used as written:
  there is no time zone. Several rows for one item on one day are one purchase. The row's note is
  ignored.
- A row without a `bought` date is a line still to buy. Its note is the `note` column if it has
  one, otherwise the quantity split off the item (`2 avocados` gives the note `2`). With both, the
  quantity comes first: `2, ripe`. These lines appear on the list in the order of the file.
- There is one line to buy for each different item and note. A repeat is skipped.
- A row whose `item` is blank is ignored, like an empty line.

Every other row that is not used is skipped and counted. The reasons, in the order they are
checked:

1. The item is longer than 120 characters.
2. The item gives no usable match key (it is empty after cleaning, or only symbols), or it holds a
   control character.
3. `bought` is not a real date written `YYYY-MM-DD`. `2026-02-30`, `3/9/2026`, `2026-3-9` and a date
   with a time are all unreadable.
4. `bought` is a real date but one the server would refuse: before 2000-01-01, or later than
   tomorrow.
5. A line still to buy has a final note over 500 characters.
6. A line still to buy repeats an item and note already seen.

The dry run prints a count for each reason. For reasons 1 and 2 it also lists the first 30
characters of each skipped item, and for reasons 3 and 4 it lists each row with the cell's value
(up to 30 rows, then how many more), so you can find them. Rows are numbered as your spreadsheet
numbers them: the header is row 1. Every date must look like `2026-03-09`.

### Try the dry run first

The tool will not read household data from inside this repository, so it refuses
`docs/import-template.csv` where it lies. Copy the template to a folder outside the repository, fill
it in there, and run the dry run on the copy:

```sh
cp docs/import-template.csv <folder-outside-the-repository>/my-list.csv
node scripts/admin.ts import <folder-outside-the-repository>/my-list.csv --dry-run
```

It sends nothing and needs no token or address; [the dry run](#the-dry-run) below says what it
prints. Check the `Columns used` line before the real run: if your date column has another name
(`date`, `purchased`), it is listed under `Ignored`, and the tool warns that no `bought` column was
found, because every row would then go on the live list as something still to buy. Fix what it
reports, run it again, and only then do the real import.

### Without a history

No history is fine. Leave out the `bought` column, or leave it blank, and you import only a list to
buy. With no file at all the grid starts empty and fills as you shop.

## Importing from Todoist

The Todoist layout is read when the header has all five columns below. Time zones apply to this
layout only.

### Get the file out of Todoist

The importer was written for, and tested with, the layout (`taskId,taskName,...,completedDate`)
that Todoist's "Export to Google Sheets" extension produced, with completed tasks included.
Include completed tasks, because the history is what the import is for. Then download the sheet
from Google Sheets as CSV (File, Download, Comma-separated values).

Todoist's ordinary "Export as CSV" template does not include completed tasks or these column
names, so it will not work.

Todoist may change the layout. Open the first line of your file and compare it with the table
below. If a required column is missing, the import stops with a message such as
`missing required column: taskId, completedDate` (it names every column that is missing). An empty
file stops with `the file is empty`. A file whose header matches neither layout, or mixes the two,
stops with a message that names the columns of both. The tool does not convert other layouts: for
any other source, use the simple layout.

Stop adding to the list in Todoist before you take the file you will import, so nothing is missing.

### The columns the importer reads

It reads the first row as column names, in any order, and ignores columns it does not know. These
five must be there, with exactly these names:

| Column | Used for |
|---|---|
| `taskName` | The text of the line, such as `milk` or `2 avocados`. |
| `completed` | `true` when the task was ticked off. |
| `completedDate` | When it was ticked off. See [the timestamp format](#the-timestamp-format). |
| `createdDate` | When it was added. Same format. |
| `taskId` | Todoist's own ID. Required for rows that are not ticked (see below). |


### What it does with a row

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

### The timestamp format

A date is read only in the form `YYYY-MM-DDTHH:MM:SS`, optionally followed by a fraction of a
second, and then the letter `Z`, meaning UTC: for example `2025-01-04T17:30:00Z` or
`2025-01-04T17:30:00.123456Z`. Anything else (a date with no time, a local time with no `Z`, a
different layout) cannot be read. For `completedDate` that skips the row. An unreadable `createdDate`
is not an error: it is treated as the earliest possible time.

Every ID is made from the file's own content, so sending a batch again after an interruption
changes nothing.

## The dry run

Start with a dry run. It reads the file and prints what it would do, and sends nothing. It does not
even need a token or an address. The file must be outside the repository.

```sh
node scripts/admin.ts import <path-to-csv> --dry-run
```

For a Todoist file add `--timezone <zone>`. (The simple layout's copy-and-run steps are above, in
"Try the dry run first".) For a simple file `--timezone` is accepted but has no
effect, and the tool says so in one line.

It prints, in this order:

1. The counts, starting with which layout was read (for a simple file, then which columns it used
   and ignored). Rows read, how many were purchases and how many
   still to buy (for Todoist: completed and open, and the time zone), the number of items and
   purchase days after combining, and the number of rows skipped, by reason.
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

## Time zones (Todoist files)

A purchase belongs to a day, and the day depends on the time zone: a task ticked at 22:30 in the
evening is the next day in UTC. Pass the zone you shop in as an IANA name:

```sh
node scripts/admin.ts import <path-to-csv> --timezone <zone>
```

Examples of a zone are `America/New_York` or `Europe/Paris`. With no `--timezone` the tool uses the
machine's own zone and prints which one. An unknown name is refused.

## The real import

Point the tool at your deployment and run it (add `--timezone <zone>` for a Todoist file, and
`--household <id>` if the deployment has more than one household, see
[which household](#which-household)). The token is read from the token file (see
[self-hosting](self-hosting.md#the-admin-token)).

```sh
export PROVISIONS_URL=https://<your-address>
node scripts/admin.ts import <path-to-csv>
node scripts/admin.ts check
```

`check` reads every stored row and reports anything wrong. It should say `no violations`.

Compare the starting list with the source of the file on screen.

## Importing later onto an empty list

A household that has been made ready (`npm run setup` and `household create` do this) and holds no
rows takes an import without `--wipe`. That is the usual way: set up first, sign in, see that it
works, then import. The import adds to the empty list.

If the list already holds rows, the import is refused, and says so.

## Which household

Every household has its own list, and an import fills one of them.

- A deployment with one household: the import goes to it. You say nothing.
- A deployment with several: the tool stops before it sends anything, and lists the households'
  ids. Run it again with `--household <id>`. The ids are in `node scripts/admin.ts households`.
- A deployment with no household yet: the tool says to make one first
  (`node scripts/admin.ts household create "<name>" <address>`). The household's people are the
  ones you invite; the import does not make anyone a member.

```sh
node scripts/admin.ts import <path-to-csv> --household <id>
node scripts/admin.ts check --household <id>
```

The dry run sends nothing and ignores `--household`. The tool picks the household once, at the
start, and every request of that run goes to it, so one run cannot fill two lists. The imported
items start in the household's default store (the file has no stores); move them in the app if you
want them elsewhere. `--wipe` replaces that household's list only.

## `--wipe`

`--wipe` replaces everything in the household's list with the file (the other households are not
touched). Use it to start over, or to import onto a
list you have been trying out.

```sh
node scripts/admin.ts import <path-to-csv> --wipe
```

Before it deletes anything the tool takes an export of the current data and stops if that export
would not restore. The wipe removes the household's stores too (a CSV carries none), and the export
is how to get them back with `restore`. The wipe discards changes that phones have made but not yet sent, so do it when
the phones have synced.

If an import or a wipe is interrupted, run the same command again. It carries on. If you changed
the file since the interrupted run, run it with `--wipe` instead: lines whose note changed and rows
you removed would otherwise stay on the list.

## Afterwards

Take an export (`node scripts/admin.ts export`, with `--household <id>` when there are several
households) so you have a copy of the imported list. See [backups](self-hosting.md#backups).
