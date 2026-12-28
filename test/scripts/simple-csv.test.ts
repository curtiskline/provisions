import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { replay } from "../../scripts/import/replay.ts";
import { formatCounts, formatMergeReport, planImport } from "../../scripts/import/tasks-csv.ts";
import { formatStamp } from "../../shared/clock.ts";
import { ID_PATTERN, validateRows } from "../../shared/export-format.ts";
import { MAX_NAME_LENGTH, MAX_NOTE_LENGTH } from "../../shared/normalize.ts";

const SAMPLE = readFileSync(new URL("../fixtures/sample-history.csv", import.meta.url), "utf8");
const TEMPLATE = readFileSync(new URL("../../docs/import-template.csv", import.meta.url), "utf8");
const SIMPLE_BASE = Date.UTC(2026, 0, 1);

async function plan(csv: string, timeZone?: string) {
  const result = await planImport(csv, timeZone === undefined ? {} : { timeZone });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
const failure = async (csv: string) => {
  const result = await planImport(csv, { timeZone: "UTC" });
  if (result.ok) throw new Error("expected an error");
  return result.error;
};
const names = (p: Awaited<ReturnType<typeof plan>>) => p.items.map((i) => i.name).sort();
const keyOf = (p: Awaited<ReturnType<typeof plan>>, id: string) =>
  p.items.find((i) => i.id === id)?.key;

describe("which layout a file is", () => {
  test("item and none of the Todoist columns is the simple layout", async () => {
    const p = await plan("item\nmilk\n");
    expect(p.report.layout).toBe("simple");
    expect(p.ops).toHaveLength(1);
  });

  test("headers are matched ignoring case and surrounding spaces, in any order, with unknown columns ignored", async () => {
    const p = await plan(
      "Extra, BOUGHT ,  Item ,NOTE\nzzz,2026-03-01,milk,ignored for a purchase\n",
    );
    expect(p.report.layout).toBe("simple");
    expect(p.purchases).toEqual([expect.objectContaining({ date: "2026-03-01" })]);
    expect(names(p)).toEqual(["milk"]);
  });

  test("the note and bought columns may be absent", async () => {
    const onlyItem = await plan("item\nmilk\neggs\n");
    expect(onlyItem.ops.map((o) => o.note)).toEqual(["", ""]);
    const noNote = await plan("item,bought\nmilk,2026-03-01\neggs,\n");
    expect(noNote.purchases).toHaveLength(1);
    expect(noNote.ops).toHaveLength(1);
    const noBought = await plan("item,note\nmilk,2 litres\n");
    expect(noBought.ops[0]?.note).toBe("2 litres");
  });

  test("the Todoist layout is still read as Todoist", async () => {
    const p = await plan(SAMPLE, "UTC");
    expect(p.report.layout).toBe("todoist");
    expect(p.report.timeZone).toBe("UTC");
  });

  test("all five Todoist columns win, even beside a column called item or Item", async () => {
    const plain = await plan(SAMPLE, "UTC");
    const withItem = await plan(
      SAMPLE.trimEnd()
        .split("\n")
        .map((line, n) => (n === 0 ? `${line},Item` : `${line},zzz`))
        .join("\n"),
      "UTC",
    );
    expect(withItem.report.layout).toBe("todoist");
    expect(withItem).toEqual(plain);
  });

  test("an item column with stray Todoist names is simple, and the strays are ignored", async () => {
    const p = await plan("item,note,bought,completed,taskId\nmilk,,2026-03-01,true,T1\neggs,,,,\n");
    expect(p.report.layout).toBe("simple");
    expect(p.purchases).toHaveLength(1);
    expect(p.ops).toHaveLength(1);
    expect(p.report.columns?.ignored).toEqual(["completed", "taskId"]);
  });

  test("a one-cell header with a semicolon or a tab names the separator", async () => {
    expect(await failure("item;note;bought\nmilk;;\n")).toMatch(/semicolon-separated.*commas/);
    expect(await failure("item\tnote\tbought\nmilk\t\t\n")).toMatch(/tab-separated.*commas/);
    expect(await failure("name;date\nmilk;x\n")).toContain("semicolon-separated");
    // A one-cell header that is just a name stays a plain simple file.
    expect((await plan("item\nmilk\n")).report.layout).toBe("simple");
  });

  test("a file that is neither is an error naming both and pointing at the docs", async () => {
    const error = await failure("name,date\nmilk,2026-03-01\n");
    expect(error).toContain("matches neither layout");
    expect(error).toContain("item, note, bought");
    expect(error).toContain("docs/import.md");
  });

  test("a Todoist file with a column missing still gets the missing-column message", async () => {
    expect(await failure(SAMPLE.replace("completedDate", "finished"))).toBe(
      "missing required column: completedDate",
    );
  });

  test("an empty file and a header with no rows", async () => {
    expect(await failure("")).toBe("the file is empty");
    const p = await plan("item,note,bought\n");
    expect(p.items).toEqual([]);
    expect(p.report.rowsRead).toBe(0);
  });

  test("a time zone changes nothing for a simple file, even an unknown one", async () => {
    const csv = "item,bought\nmilk,2026-03-09\n";
    expect(await plan(csv, "America/Los_Angeles")).toEqual(await plan(csv, "Pacific/Auckland"));
    expect((await plan(csv, "Nowhere/Land")).purchases[0]?.date).toBe("2026-03-09");
    expect((await plan(csv)).report.timeZone).toBeNull();
  });
});

describe("a simple row", () => {
  test("a name over the cap and a name with no key or a control character are skipped in the same buckets as Todoist", async () => {
    const long = "x".repeat(MAX_NAME_LENGTH + 1);
    const p = await plan(`item\n${long}\n!!!\noat\u001b[2Jmilk\nmilk\n`);
    expect(p.report.skipped.tooLong).toEqual([expect.objectContaining({ row: 1 })]);
    expect(p.report.skipped.noKey.map((s) => s.row)).toEqual([2, 3]);
    expect(names(p)).toEqual(["milk"]);
    expect(formatMergeReport(p.report).join("\n")).toContain("row 4: no usable name");
  });

  test("a blank item is dropped like a blank line and counted nowhere", async () => {
    const p = await plan("item,note,bought\n,2 litres,2026-03-01\n   ,,\nmilk,,\n");
    expect(p.report.rowsRead).toBe(1);
    expect(p.report.skipped.noKey).toEqual([]);
    expect(names(p)).toEqual(["milk"]);
  });

  test("the item text goes through parseEntry whatever else the row holds", async () => {
    const p = await plan("item,note,bought\n2 avocados,,2026-03-01\n2 avocados,big,\n");
    expect(names(p)).toEqual(["avocados"]);
    expect(p.purchases).toHaveLength(1);
    expect(p.ops[0]?.note).toBe("2, big");
  });

  test("a quantity prefix is split off whichever row comes first (two passes)", async () => {
    const a = await plan("item,bought\n2 avocados,2026-01-02\navocado,2026-01-09\n");
    const b = await plan("item,bought\navocado,2026-01-09\n2 avocados,2026-01-02\n");
    expect(names(a)).toEqual(["avocado"]);
    expect(b.items.map((i) => i.id)).toEqual(a.items.map((i) => i.id));
  });

  describe("bought", () => {
    test("a purchase is on the day as written, with no time zone, and its note is ignored", async () => {
      const p = await plan("item,note,bought\nmilk,whole,2026-03-09\n", "Pacific/Auckland");
      expect(p.purchases).toEqual([expect.objectContaining({ date: "2026-03-09" })]);
      expect(p.ops).toEqual([]);
      expect(p.report).toMatchObject({ completedRows: 1, openRows: 0, purchases: 1 });
    });

    test.each([
      "2026-02-30",
      "2026-13-01",
      "3/9/2026",
      "2026-3-9",
      "2026-03-09T10:00:00Z",
      "2026-03-09 10:00",
      "0026-03-09",
      "yesterday",
    ])("%s is unreadable: the row is skipped and counted", async (bought) => {
      const p = await plan(`item,bought\nmilk,${bought}\neggs,2026-03-09\n`);
      expect(p.report.skipped.unreadableDate).toBe(1);
      expect(p.purchases).toHaveLength(1);
      expect(names(p)).toEqual(["eggs"]);
    });

    test("an unreadable date is checked after the name, so a bad name counts as a name", async () => {
      const p = await plan("item,bought\n!!!,nonsense\n");
      expect(p.report.skipped.noKey).toHaveLength(1);
      expect(p.report.skipped.unreadableDate).toBe(0);
    });

    test("several rows for one item on one day are one purchase; other days and items are separate", async () => {
      const p = await plan(
        "item,bought\nmilk,2026-03-01\nMilk,2026-03-01\n2 milk,2026-03-01\nmilk,2026-03-08\neggs,2026-03-01\n",
      );
      expect(p.purchases).toHaveLength(3);
      expect(p.report.completedRows).toBe(5);
    });

    test("a purchase's when is midnight UTC of its date, which orders the spelling tie-break", async () => {
      const p = await plan("item,bought\nchips,2026-01-02\nChips,2026-02-02\n");
      expect(p.items[0]?.name).toBe("Chips");
      const reversed = await plan("item,bought\nChips,2026-02-02\nchips,2026-01-02\n");
      expect(reversed.items[0]?.name).toBe("Chips");
    });
  });

  describe("lines still to buy", () => {
    const noteOf = async (csv: string) => (await plan(csv)).ops.map((o) => o.note);

    test("the note is the column when there is no quantity in the item", async () => {
      expect(await noteOf("item,note\nmilk,2 litres\n")).toEqual(["2 litres"]);
    });

    test("the note is the split-off quantity when the column is empty", async () => {
      expect(await noteOf("item,note\n2 lemons,\n1 cup rice,  \n")).toEqual(["2", "1 cup"]);
    });

    test("both: the quantity comes first", async () => {
      expect(await noteOf("item,note\n2 lemons,ripe\n")).toEqual(["2, ripe"]);
    });

    test("the column note is cleaned of control characters and trimmed", async () => {
      expect(await noteOf('item,note\nmilk,"  skim\u0007now "\n')).toEqual(["skim now"]);
    });

    test("a final note over the cap skips the row and counts it, and the item is not made", async () => {
      const big = "n".repeat(MAX_NOTE_LENGTH + 1);
      const p = await plan(`item,note\nmilk,${big}\neggs,${"n".repeat(MAX_NOTE_LENGTH)}\n`);
      expect(p.report.skipped.noteTooLong).toBe(1);
      expect(names(p)).toEqual(["eggs"]);
      expect(p.ops).toHaveLength(1);
      // The quantity counts toward the cap too: "2, " plus a note that alone fits.
      const edge = await plan(`item,note\n2 milk,${"n".repeat(MAX_NOTE_LENGTH - 2)}\n`);
      expect(edge.report.skipped.noteTooLong).toBe(1);
    });

    test("one line per distinct item and note; a repeat is skipped and counted", async () => {
      const p = await plan(
        "item,note\nmilk,\nmilk,\nMilk,\n2 milk,\nmilk,skim\nmilk,skim\n2 milk,\n",
      );
      // Distinct pairs: (milk, ""), (milk, "2"), (milk, "skim"); four rows repeat one.
      expect(p.ops.map((o) => o.note).sort()).toEqual(["", "2", "skim"]);
      expect(p.report.skipped.duplicateOpen).toBe(4);
      expect(p.report.openRows).toBe(7);
    });

    test("the same pair gets the same IDs on every plan, whatever the row order, and IDs are in the app's alphabet", async () => {
      const rows = ["milk,", "eggs,a dozen", "2 lemons,ripe", "milk,", "bread,", "milk,skim"];
      const csv = (list: string[]) => `item,note\n${list.join("\n")}\n`;
      const a = await plan(csv(rows));
      const b = await plan(csv(rows));
      const shuffled = await plan(csv([...rows].reverse()));
      expect(b).toEqual(a);
      const sig = (p: typeof a) =>
        p.ops.map((o) => [o.id, o.addId, keyOf(p, o.itemId), o.note].join("|")).sort();
      expect(sig(shuffled)).toEqual(sig(a));
      expect(shuffled.items.map((i) => i.id)).toEqual(a.items.map((i) => i.id));
      for (const op of a.ops) {
        expect(op.id).toMatch(/^o_[0-9a-f]{24}$/);
        expect(op.addId).toMatch(/^a_[0-9a-f]{24}$/);
        expect(ID_PATTERN.test(op.itemId)).toBe(true);
      }
      expect(new Set(a.ops.map((o) => o.id)).size).toBe(a.ops.length);
    });

    test("IDs cannot collide with the Todoist path's, which hash add:<taskId>", async () => {
      const simple = await plan("item,note\nmilk,\n");
      const todoist = await plan(
        "taskId,taskName,completed,createdDate,completedDate\nT1,milk,false,2026-01-01T00:00:00Z,\n",
        "UTC",
      );
      expect(simple.ops[0]?.id).not.toBe(todoist.ops[0]?.id);
      expect(simple.ops[0]?.addId).not.toBe(todoist.ops[0]?.addId);
    });

    test("open lines are timed in file order from a fixed base in the past, so the list keeps the file's order", async () => {
      const p = await plan("item\nzucchini\napples\nmilk\n");
      const byKey = (key: string) => p.ops.find((o) => keyOf(p, o.itemId) === key);
      expect(byKey("zucchiny")?.deviceTime).toBe(SIMPLE_BASE);
      expect(byKey("apple")?.deviceTime).toBe(SIMPLE_BASE + 1);
      expect(byKey("milk")?.deviceTime).toBe(SIMPLE_BASE + 2);
      expect(p.ops.map((o) => keyOf(p, o.itemId))).toEqual(["zucchiny", "apple", "milk"]);
      for (const o of p.ops) {
        expect(o.stamp).toBe(formatStamp(o.deviceTime, 0, "import"));
        expect(o.deviceTime).toBeLessThan(Date.now());
      }
    });

    test("the plan does not depend on the clock", async () => {
      const csv = "item\nmilk\neggs\n";
      expect(await plan(csv)).toEqual(await plan(csv));
    });
  });
});

describe("items combine across purchase rows and open rows", () => {
  test("spellings of one item share one item row, named by the most used spelling", async () => {
    const p = await plan(
      "item,note,bought\nAvocado,,2026-01-02\navocados,,2026-02-02\navocados,,2026-03-02\n2 avocados,,\nlimes,,\n",
    );
    expect(p.items).toHaveLength(2);
    expect(names(p)).toEqual(["avocados", "limes"]);
    const avocado = p.items.find((i) => i.key === "avocado");
    expect(p.purchases.every((x) => x.itemId === avocado?.id)).toBe(true);
    expect(p.ops.find((o) => o.itemId === avocado?.id)?.note).toBe("2");
    expect(p.report.items.find((i) => i.key === "avocado")?.spellings).toEqual([
      { text: "avocados", count: 3 },
      { text: "Avocado", count: 1 },
    ]);
  });

  test("a skipped row does not vote or make an item", async () => {
    const p = await plan("item,note,bought\nkiwi,,not a date\nkiwi,,2026-01-01\nkiwi,xx,\n");
    expect(p.report.items[0]?.uses).toBe(2);
  });
});

describe("dates the server would refuse", () => {
  const NOW = Date.parse("2026-12-24T10:00:00Z");
  const planAt = async (csv: string, now?: number) => {
    const result = await planImport(csv, now === undefined ? {} : { now });
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };

  test("before 2000 is skipped and counted, with or without a clock", async () => {
    const csv = "item,bought\nmilk,1999-12-31\neggs,2000-01-01\n";
    for (const now of [undefined, NOW]) {
      const p = await planAt(csv, now);
      expect(p.report.skipped.dateOutOfRange).toBe(1);
      expect(names(p)).toEqual(["eggs"]);
    }
  });

  test("after tomorrow is skipped when a clock is given, and tomorrow is kept", async () => {
    const csv = "item,bought\nmilk,2026-12-26\neggs,2026-12-25\nham,2026-12-24\n";
    const p = await planAt(csv, NOW);
    expect(p.report.skipped.dateOutOfRange).toBe(1);
    expect(p.purchases.map((x) => x.date).sort()).toEqual(["2026-12-24", "2026-12-25"]);
    // No clock: only the lower bound applies.
    expect((await planAt(csv)).report.skipped.dateOutOfRange).toBe(0);
  });

  test("the planned rows then pass the server's own check, so the dry run no longer warns", async () => {
    const p = await planAt("item,bought\nmilk,2099-01-01\neggs,2026-12-24\n", NOW);
    const checked = validateRows(
      {
        items: p.items,
        pointers: [],
        adds: [],
        purchases: p.purchases,
        stores: [],
        ops: p.ops,
      } as never,
      "plan",
      NOW,
    );
    expect(checked.ok).toBe(true);
  });

  test("the Todoist path is unchanged: no clock is read and no bucket is filled", async () => {
    const p = await plan(SAMPLE, "UTC");
    expect(p.report.skipped.dateOutOfRange).toBe(0);
    expect(p.report.badDates).toEqual([]);
  });
});

describe("the list of skipped dates", () => {
  const NOW = Date.parse("2026-12-24T10:00:00Z");
  const lines = async (csv: string) => {
    const result = await planImport(csv, { now: NOW });
    if (!result.ok) throw new Error(result.error);
    return formatMergeReport(result.value.report);
  };

  test("names each row as the spreadsheet numbers it, with the cell cut to 20 characters and cleaned", async () => {
    const out = (
      await lines(
        `item,bought\nmilk,2026-03-01\neggs,3/9/2026\nham,"12\u0007345678901234567890123"\nrye,1999-01-01\n!!!,bad\n`,
      )
    ).join("\n");
    expect(out).toContain(
      "Skipped dates (3), rows as numbered in the spreadsheet (the header is row 1):",
    );
    expect(out).toContain('row 3: unreadable, "3/9/2026"');
    expect(out).toContain('row 4: unreadable, "12345678901234567890"');
    expect(out).toContain('row 5: out of range, "1999-01-01"');
    expect(out).toContain("Dates must look like 2026-03-09.");
    // The skipped-names list uses the same numbering: the "!!!" row is row 6 in the spreadsheet.
    expect(out).toContain("row 6: no usable name");
    expect(out).not.toContain("row 5: unreadable");
  });

  test("lists at most 30 rows and says how many more", async () => {
    const rows = Array.from({ length: 35 }, (_, n) => `item${n},oops${n}`);
    const out = await lines(`item,bought\n${rows.join("\n")}\n`);
    expect(out.filter((l) => l.startsWith("  row ") && l.includes("unreadable"))).toHaveLength(30);
    expect(out).toContain("  ... and 5 more");
    expect(out).toContain(
      "Skipped dates (35), rows as numbered in the spreadsheet (the header is row 1):",
    );
  });

  test("a Todoist report has no date list", async () => {
    const result = await planImport(SAMPLE, { timeZone: "UTC" });
    if (!result.ok) throw new Error(result.error);
    expect(formatMergeReport(result.value.report).join("\n")).not.toContain("Skipped dates");
  });
});

describe("which columns were used", () => {
  test("names the used and the ignored columns, cleaned and cut to 30 characters", async () => {
    const long = "s".repeat(40);
    const p = await plan(`Item, Note ,date,sh\u0007op,${long}\nmilk,,,,\n`);
    expect(formatCounts(p.report)).toContain(
      `Columns used: item, note. Ignored: date, shop, ${"s".repeat(30)}.`,
    );
    expect(formatCounts(p.report)).toContain(
      'No "bought" column: every row is a line still to buy.',
    );
  });

  test("with a bought column there is no warning, and no Ignored part when nothing is ignored", async () => {
    const lines = formatCounts((await plan("item,bought\nmilk,2026-03-01\n")).report);
    expect(lines).toContain("Columns used: item, bought.");
    expect(lines.join("\n")).not.toContain('No "bought"');
  });

  test("the Todoist counts have no columns line", async () => {
    expect(formatCounts((await plan(SAMPLE, "UTC")).report).join("\n")).not.toContain("Columns");
  });
});

describe("encoding", () => {
  test("a NUL means UTF-16, and a replacement character means not UTF-8; both layouts", async () => {
    for (const text of ["item\nmilk\n", SAMPLE]) {
      expect(await failure(`${text}\u0000`)).toContain("UTF-16");
      expect(await failure(`${text}caf\ufffd`)).toContain("not UTF-8");
    }
    expect(await failure("i\u0000t\u0000e\u0000m\u0000\n")).toContain("save it as CSV UTF-8");
  });

  test("the Todoist fixture holds neither", () => {
    for (const text of [SAMPLE, TEMPLATE]) {
      expect(text.includes("\u0000") || text.includes("\ufffd")).toBe(false);
    }
  });
});

describe("the spelling tie-break for lines still to buy", () => {
  test("an open row is the most recent whatever the purchase dates (before or after 2026-01-01)", async () => {
    for (const date of ["2025-06-01", "2026-06-01"]) {
      const a = await plan(`item,bought\nchips,${date}\nChips,\n`);
      expect(a.items[0]?.name).toBe("Chips");
      const b = await plan(`item,bought\nChips,\nchips,${date}\n`);
      expect(b.items[0]?.name).toBe("Chips");
    }
  });

  test("a later purchase still beats an earlier one", async () => {
    expect((await plan("item,bought\nChips,2026-01-02\nchips,2026-02-02\n")).items[0]?.name).toBe(
      "chips",
    );
  });
});

describe("notes", () => {
  const notes = async (csv: string) => (await plan(csv)).ops.map((o) => o.note);

  test("runs of whitespace, tabs and line breaks become one space, so no note holds a line break", async () => {
    expect(await notes('item,note\nmilk,"1  kg\n\tbag"\n')).toEqual(["1 kg bag"]);
    const p = await plan('item,note\nmilk,1 kg\nmilk,"1   kg"\n');
    expect(p.ops).toHaveLength(1);
    expect(p.report.skipped.duplicateOpen).toBe(1);
  });

  test("a note equal to the split-off quantity is used once", async () => {
    expect(await notes("item,note\n3 avocados,3\n")).toEqual(["3"]);
    expect(await notes("item,note\n3 avocados, 3 \n")).toEqual(["3"]);
    expect(await notes("item,note\n3 avocados,4\n")).toEqual(["3, 4"]);
    const same = await plan("item,note\n3 avocados,3\n3 avocados,\n");
    expect(same.ops).toHaveLength(1);
  });
});

describe("nothing to import", () => {
  test("rows read with no item left is visible in the report, a header-only file is not", async () => {
    const p = await plan("item,bought\n!!!,\nmilk,nonsense\n");
    expect(p.items).toEqual([]);
    expect(p.report.rowsRead).toBeGreaterThan(0);
    expect((await plan("item,bought\n")).report.rowsRead).toBe(0);
  });
});

describe("report sections", () => {
  test("a simple report has no empty Skipped dates or Skipped names section; Todoist keeps its names section", async () => {
    const clean = formatMergeReport((await plan("item,bought\nmilk,2026-03-01\n")).report).join(
      "\n",
    );
    expect(clean).not.toContain("Skipped dates");
    expect(clean).not.toContain("Skipped names");
    expect(clean).not.toContain("Dates must look like");
    const todoist = formatMergeReport((await plan(SAMPLE, "UTC")).report).join("\n");
    expect(todoist).toContain("Skipped names (");
  });
});

describe("the report", () => {
  test("counts say which layout was read and leave out the Todoist-only reasons", async () => {
    const p = await plan("item,note,bought\nmilk,,2026-03-01\neggs,,\neggs,,\n");
    const lines = formatCounts(p.report);
    expect(lines[0]).toContain("Layout: simple");
    expect(lines[2]).toBe("Rows read: 3 (bought 1, still to buy 2)");
    expect(lines.join("\n")).toContain("repeated open line 1");
    expect(lines.join("\n")).toContain(`note over ${MAX_NOTE_LENGTH} characters 0`);
    expect(lines.join("\n")).not.toMatch(/flag|completed|time zone|task/);
  });

  test("the Todoist counts keep their exact wording", async () => {
    const lines = formatCounts((await plan(SAMPLE, "UTC")).report);
    expect(lines[0]).toMatch(/^Rows read: \d+ \(completed \d+, open 4\); time zone UTC$/);
    expect(lines[2]).toMatch(
      /^Skipped: no completed date 1, unreadable date \d+, unreadable flag \d+, open without id \d+, repeated open task \d+, name over 120 characters 1, no usable name \d+$/,
    );
    expect(lines.join("\n")).not.toContain("Layout");
  });
});

describe("the plan is what the server will accept", () => {
  test("every row passes validateRows, as the tool checks a plan before it sends anything", async () => {
    const p = await plan(TEMPLATE);
    const checked = validateRows(
      {
        items: p.items,
        pointers: [],
        adds: [],
        purchases: p.purchases,
        stores: [],
        ops: p.ops,
      } as never,
      "plan",
      Date.parse("2026-12-24T00:00:00Z"),
    );
    expect(checked.ok, checked.ok ? "" : checked.error).toBe(true);
  });

  test("without a clock a future date is left to that check (the dry run warns)", async () => {
    const p = await plan("item,bought\nmilk,2099-01-01\n");
    expect(p.purchases).toHaveLength(1);
    const checked = validateRows(
      {
        items: p.items,
        pointers: [],
        adds: [],
        purchases: p.purchases,
        stores: [],
        ops: p.ops,
      } as never,
      "plan",
      Date.parse("2026-12-24T00:00:00Z"),
    );
    expect(checked.ok).toBe(false);
  });

  test("the replay and warm-up preview work on a simple plan", async () => {
    const lines = ["item,bought"];
    for (let week = 0; week < 6; week++) {
      const day = String(week + 1).padStart(2, "0");
      lines.push(`milk,2026-02-${day}`, `eggs,2026-02-${day}`);
    }
    lines.push("saffron,2026-03-01");
    const p = await plan(`${lines.join("\n")}\n`);
    const result = replay(p, { warmUpTrips: 2 });
    expect(result.trips).toBe(7);
    expect(result.countedTrips).toBe(5);
    expect(result.onGrid).toBe(8);
    expect(result.isNew).toBe(1);
  });
});

describe("the template", () => {
  test("plans to exactly the items, purchases and open lines it documents", async () => {
    const p = await plan(TEMPLATE);
    expect(p.report).toMatchObject({
      layout: "simple",
      timeZone: null,
      rowsRead: 10,
      completedRows: 6,
      openRows: 4,
      purchases: 6,
      openLines: 4,
    });
    expect(Object.values(p.report.skipped).flat()).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(names(p)).toEqual(["avocados", "bananas", "lemons", "milk", "olive oil", "rice"]);
    const bought = p.purchases.map((x) => `${keyOf(p, x.itemId)} ${x.date}`).sort();
    expect(bought).toEqual([
      "avocado 2026-01-05",
      "avocado 2026-02-02",
      "banana 2026-01-19",
      "milk 2026-01-05",
      "milk 2026-01-19",
      "milk 2026-02-02",
    ]);
    // In the file's order: a note, none, a quantity with a note, a quantity alone.
    expect(p.ops.map((o) => [keyOf(p, o.itemId), o.note])).toEqual([
      ["rice", "1 kg bag"],
      ["olive oil", ""],
      ["lemon", "2, ripe"],
      ["avocado", "3"],
    ]);
    expect(p.report.items.find((i) => i.key === "avocado")?.spellings).toEqual([
      { text: "avocados", count: 2 },
      { text: "Avocado", count: 1 },
    ]);
  });
});
