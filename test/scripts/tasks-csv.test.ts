import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  formatMergeReport,
  localDateIn,
  parseCsv,
  parseTimestamp,
  planImport,
  readTasks,
} from "../../scripts/import/tasks-csv.ts";
import { ID_PATTERN } from "../../shared/export-format.ts";
import { MAX_NAME_LENGTH } from "../../shared/normalize.ts";

const SAMPLE = readFileSync(new URL("../fixtures/sample-history.csv", import.meta.url), "utf8");
const HEADER =
  "taskId,taskName,sectionId,parentTaskId,completed,due,priority,description,parentTask,section,assignee,createdDate,labels,completedDate";

/** One synthetic row in the source layout. */
function row(
  taskId: string,
  name: string,
  completed: boolean,
  completedDate: string,
  createdDate = "2026-01-01T08:00:00.000000Z",
): string {
  const quoted = /[",\n]/.test(name) ? `"${name.replaceAll('"', '""')}"` : name;
  return `${taskId},${quoted},sec,,${completed},,4,,,Groceries,,${createdDate},,${completedDate}`;
}
const file = (...rows: string[]) => [HEADER, ...rows].join("\n");

async function plan(csv: string, timeZone = "UTC") {
  const result = await planImport(csv, { timeZone });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

describe("the CSV parser", () => {
  test("quoted fields keep commas, doubled quotes and line breaks", () => {
    expect(parseCsv('a,"b, c","say ""hi""","line1\nline2"\n')).toEqual([
      ["a", "b, c", 'say "hi"', "line1\nline2"],
    ]);
  });

  test("CRLF line ends, a trailing blank line and a missing final newline", () => {
    expect(parseCsv("a,b\r\nc,d\r\n\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(parseCsv("a,b\nc,d")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  test("a leading byte-order mark is dropped", () => {
    expect(parseCsv("\uFEFFtaskName,taskId\nx,1\n")[0]).toEqual(["taskName", "taskId"]);
  });

  test("empty fields and a short row are kept as they are", () => {
    expect(parseCsv("a,,c\nd\n")).toEqual([["a", "", "c"], ["d"]]);
  });

  test("a quoted field that is never closed is an error, not silent truncation", () => {
    expect(() => parseCsv('a,"b\nc,d')).toThrow(/quoted/);
  });

  test("a short row reads missing columns as empty", () => {
    const result = readTasks(`${HEADER}\nT1,milk\n`);
    expect(result).toEqual({
      ok: true,
      value: [
        {
          row: 1,
          taskId: "T1",
          taskName: "milk",
          completed: "",
          createdDate: "",
          completedDate: "",
        },
      ],
    });
  });

  test("columns are found by name, in any order, and others are ignored", () => {
    const csv =
      "extra,completedDate,taskName,completed,taskId,createdDate\nzzz,2026-01-02T10:00:00Z,milk,true,T1,2026-01-01T10:00:00Z\n";
    const result = readTasks(csv);
    expect(result.ok && result.value[0]).toMatchObject({
      taskId: "T1",
      taskName: "milk",
      completedDate: "2026-01-02T10:00:00Z",
    });
  });
});

describe("timestamps and zones", () => {
  test("a UTC timestamp with microseconds parses to milliseconds", () => {
    expect(parseTimestamp("2026-03-09T17:42:11.123456Z")).toBe(
      Date.UTC(2026, 2, 9, 17, 42, 11, 123),
    );
    expect(parseTimestamp("2026-03-09T17:42:11Z")).toBe(Date.UTC(2026, 2, 9, 17, 42, 11));
    expect(parseTimestamp("not a date")).toBeNull();
  });

  test("an unknown zone is an error", () => {
    expect(localDateIn("Mars/Olympus").ok).toBe(false);
    expect(localDateIn("America/Denver").ok).toBe(true);
  });
});

describe("planning an import", () => {
  test("a missing required header rejects the file and names it", async () => {
    const csv = SAMPLE.replace("completedDate", "finished");
    const result = await planImport(csv);
    expect(result).toEqual({ ok: false, error: "missing required column: completedDate" });
  });

  test("an unknown time zone rejects the plan", async () => {
    expect((await planImport(SAMPLE, { timeZone: "Nowhere/Land" })).ok).toBe(false);
  });

  test("the sample fixture combines Avocado, avocados and 2 avocados into one item under its most-used spelling", async () => {
    const { items, report } = await plan(SAMPLE, "America/Denver");
    const avocado = report.items.find((item) => item.key === "avocado");
    expect(avocado?.name).toBe("avocados");
    expect(avocado?.spellings.map((s) => s.text).sort()).toEqual([
      "Avocado",
      "avocado",
      "avocados",
    ]);
    expect(items.filter((item) => item.key === "avocado")).toHaveLength(1);
    expect(items).toHaveLength(22);
    expect(new Set(items.map((item) => item.key)).size).toBe(22);
  });

  test("a quantity prefix is split off, whichever row comes first", async () => {
    const csv = file(
      row("T1", "2 avocados", true, "2026-01-02T10:00:00.000Z"),
      row("T2", "avocado", true, "2026-01-09T10:00:00.000Z"),
    );
    const { items } = await plan(csv);
    // One use each: the tie goes to the more recent spelling.
    expect(items.map((item) => item.name)).toEqual(["avocado"]);
    const reversed = await plan(
      file(
        row("T2", "avocado", true, "2026-01-09T10:00:00.000Z"),
        row("T1", "2 avocados", true, "2026-01-02T10:00:00.000Z"),
      ),
    );
    expect(reversed.items.map((item) => item.id)).toEqual(items.map((item) => item.id));
  });

  test("ties between spellings go to the most recent", async () => {
    const csv = file(
      row("T1", "Chips", true, "2026-01-02T10:00:00Z"),
      row("T2", "chips", true, "2026-02-02T10:00:00Z"),
    );
    expect((await plan(csv)).items[0]?.name).toBe("chips");
  });

  test("tasks still open become open add operations with the quantity as the note", async () => {
    const { ops, items } = await plan(SAMPLE, "America/Denver");
    expect(ops).toHaveLength(4);
    const names = ops.map((op) => items.find((item) => item.id === op.itemId)?.key).sort();
    expect(names).toEqual(["flour", "hummus", "oat cracker", "toilet paper"]);
    const flour = ops.find((op) => items.find((i) => i.id === op.itemId)?.key === "flour");
    expect(flour?.note).toBe("2 cups");
    expect(ops.every((op) => op.type === "add" && op.name === undefined && !op.urgent)).toBe(true);
  });

  test("two completions of one item on the same local day are one purchase", async () => {
    const { purchases, items } = await plan(SAMPLE, "America/Denver");
    const milk = items.find((item) => item.key === "milk")?.id;
    // 15:00 and 22:30 UTC on 2026-04-04 are both that day in Denver.
    expect(purchases.filter((p) => p.itemId === milk && p.date === "2026-04-04")).toHaveLength(1);
    const csv = file(
      row("T1", "milk", true, "2026-04-04T15:00:00Z"),
      row("T2", "milk", true, "2026-04-04T22:30:00Z"),
    );
    expect((await plan(csv)).purchases).toHaveLength(1);
  });

  test("a completion at 01:00 UTC lands on the previous local date in a western zone", async () => {
    const csv = file(row("T1", "chips", true, "2026-03-09T01:00:00.000000Z"));
    expect((await plan(csv, "America/Los_Angeles")).purchases[0]?.date).toBe("2026-03-08");
    expect((await plan(csv, "UTC")).purchases[0]?.date).toBe("2026-03-09");
    expect((await plan(csv, "Pacific/Auckland")).purchases[0]?.date).toBe("2026-03-09");
  });

  test("a name over the cap is skipped and listed, with its row number and length only in the report", async () => {
    const { report, items } = await plan(SAMPLE, "UTC");
    expect(report.skipped.tooLong).toHaveLength(1);
    expect(report.skipped.tooLong[0]?.length).toBeGreaterThan(MAX_NAME_LENGTH);
    expect(items.some((item) => item.name.length > MAX_NAME_LENGTH)).toBe(false);
    expect(formatMergeReport(report).join("\n")).toContain(`row ${report.skipped.tooLong[0]?.row}`);
  });

  test("a completed row with an empty completed date is skipped and counted", async () => {
    const { report, items } = await plan(SAMPLE, "UTC");
    expect(report.skipped.noCompletedDate).toBe(1);
    expect(items.some((item) => item.key === "olive oil")).toBe(false);
  });

  test("rows with no usable name, an unreadable flag or an unreadable date are skipped and counted", async () => {
    const csv = file(
      row("T1", "   ", true, "2026-01-02T10:00:00Z"),
      row("T2", "milk", true, "yesterday"),
      "T3,eggs,sec,,maybe,,4,,,,,2026-01-01T08:00:00Z,,",
      row("T4", "eggs", false, ""),
      row("T4", "eggs", false, ""),
      "T5,butter,sec,,false,,4,,,,,2026-01-01T08:00:00Z,,",
      ",bread,sec,,false,,4,,,,,2026-01-01T08:00:00Z,,",
    );
    const { report, ops } = await plan(csv);
    expect(report.skipped).toMatchObject({
      noKey: [expect.objectContaining({ row: 1 })],
      unreadableDate: 1,
      unreadableFlag: 1,
      duplicateOpen: 1,
      openWithoutId: 1,
    });
    expect(ops).toHaveLength(2);
  });

  test("importing the same file twice yields identical IDs, rows and operations", async () => {
    const a = await plan(SAMPLE, "America/Denver");
    const b = await plan(SAMPLE, "America/Denver");
    expect(b).toEqual(a);
    expect(a.items.every((item) => /^i_[0-9a-f]{24}$/.test(item.id))).toBe(true);
    expect(a.purchases.every((p) => /^p_[0-9a-f]{24}$/.test(p.id))).toBe(true);
    expect(
      a.ops.every((op) => /^o_[0-9a-f]{24}$/.test(op.id) && /^a_[0-9a-f]{24}$/.test(op.addId)),
    ).toBe(true);
  });

  test("the plan does not depend on the order of the rows", async () => {
    const lines = SAMPLE.trimEnd().split("\n");
    const body = lines.slice(1).reverse();
    const reversed = await plan([lines[0], ...body].join("\n"), "America/Denver");
    const original = await plan(SAMPLE, "America/Denver");
    expect(reversed.items).toEqual(original.items);
    expect(reversed.purchases).toEqual(original.purchases);
    expect(reversed.ops).toEqual(original.ops);
  });

  test("a byte-order mark and CRLF line ends make no difference", async () => {
    const converted = `\uFEFF${SAMPLE.replaceAll("\n", "\r\n")}`;
    expect(await plan(converted, "UTC")).toEqual(await plan(SAMPLE, "UTC"));
  });
});

describe("rows the server would refuse never leave the planner", () => {
  test("a name with a control character is skipped as unusable and listed, never planned", async () => {
    const result = await plan(
      file(
        row("T1", "milk", true, "2026-01-02T10:00:00.000000Z"),
        row("T2", "oat\u001b[2Jmilk", true, "2026-01-02T10:00:00.000000Z"),
        row("T3", "bell\u0007", false, ""),
        row("T4", "next\u0085line", true, "2026-01-02T10:00:00.000000Z"),
      ),
    );
    expect(result.items.map((i) => i.name)).toEqual(["milk"]);
    expect(result.ops).toEqual([]);
    expect(result.report.skipped.noKey.map((s) => s.row)).toEqual([2, 3, 4]);
    // The report shows the preview (this terminal only); the output path makes it harmless.
    expect(formatMergeReport(result.report).join("\n")).toContain("no usable name");
  });

  test("every ID, operation ID and stamp the planner makes is in the app's alphabet", async () => {
    const result = await plan(SAMPLE);
    const ids = [
      ...result.items.map((i) => i.id),
      ...result.purchases.map((p) => p.id),
      ...result.ops.flatMap((o) => [o.id, o.addId, o.deviceId, o.itemId]),
    ];
    expect(ids.length).toBeGreaterThan(20);
    for (const id of ids) expect(ID_PATTERN.test(id), id).toBe(true);
    expect(result.ops.length).toBeGreaterThan(0);
  });
});
