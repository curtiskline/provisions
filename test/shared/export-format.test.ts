import { describe, expect, test } from "vitest";
import { clampStamp, formatStamp, parseStamp } from "../../shared/clock.ts";
import {
  buildExportFile,
  type CheckContext,
  EXPORT_VERSION,
  type ExportFile,
  ID_PATTERN,
  type ImportRows,
  isRealDate,
  latestPurchaseDate,
  MAX_BATCH_KEYS,
  MAX_BATCH_ROWS,
  MAX_EXTRA_KEYS_PER_ITEM,
  parseExportFile,
  parseExportText,
  parseImportBatch,
  splitIntoBatches,
  stableStringify,
  validateRows,
} from "../../shared/export-format.ts";
import { MAX_CLOCK_AHEAD_MS, MAX_REQUEST_BYTES } from "../../shared/limits.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import {
  MAX_NAME_LENGTH,
  MAX_NOTE_LENGTH,
  matchKey,
  NORMALIZE_VERSION,
} from "../../shared/normalize.ts";
import { randomId } from "../../src/data/device.ts";
import { matchKeyV1 } from "./normalize-v1.ts";

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const stamp = formatStamp(1_700_000_000_000, 0, "device-a");
const clamp: CheckContext = { now: NOW, stamps: "clamp" };
const reject: CheckContext = { now: NOW, stamps: "reject" };

const item = (id: string, name = "milk"): ItemRow => ({
  id,
  name,
  nameStamp: stamp,
  key: matchKey(name),
  extraKeys: [],
  dontSuggest: false,
  dontSuggestStamp: "",
});

const add = (id: string, itemId: string): AddRow => ({
  id,
  itemId,
  note: "2",
  urgent: true,
  stamp,
  deviceTime: 1_700_000_000_000,
  checks: [{ id: "chk-1", stamp, deviceTime: 1_700_000_000_000, date: "2026-01-02" }],
  cancelled: ["chk-0"],
  removedStamp: null,
  noteStamp: stamp,
  urgentStamp: stamp,
});

const file = () =>
  buildExportFile({
    exportedAt: "2026-12-24T10:00:00.000Z",
    epoch: "epoch-1",
    state: "ready",
    sequenceStart: 7,
    sequenceEnd: 7,
    rows: {
      items: [item("i1"), item("i2", "eggs")],
      pointers: [{ id: "i3", target: "i1" }],
      adds: [add("a1", "i1")],
      purchases: [{ id: "p1", itemId: "i1", date: "2026-01-02" }],
    },
  });

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const parseFile = (value: unknown) => parseExportFile(value, NOW);

describe("the export file", () => {
  test("a file survives a trip through JSON and validation unchanged", () => {
    const original = file();
    const parsed = parseExportText(JSON.stringify(original), NOW);
    expect(parsed).toEqual({ ok: true, value: { ...original, rekeyed: 0 } });
  });

  test("an unknown format version is rejected, and the message says which way it is wrong", () => {
    const newer = parseFile({ ...file(), version: EXPORT_VERSION + 1 });
    expect(newer.ok).toBe(false);
    expect(newer.ok ? "" : newer.error).toMatch(/version 2 is newer than this tool reads.*update/);
    const older = parseFile({ ...file(), version: EXPORT_VERSION - 1 });
    expect(older.ok ? "" : older.error).toMatch(/version 0 is older than this tool reads/);
    expect(parseFile({ ...file(), version: "1" })).toEqual({ ok: false, error: "version" });
    expect(parseFile({ ...file(), format: "something-else" }).ok).toBe(false);
  });

  test("the file records the match-key rules it was written under", () => {
    expect(file().normalizeVersion).toBe(NORMALIZE_VERSION);
    expect(JSON.parse(JSON.stringify(file())).normalizeVersion).toBe(NORMALIZE_VERSION);
  });

  test("a file without normalizeVersion is read as version 1 and brought up to date", () => {
    const old = clone(file()) as unknown as Record<string, unknown>;
    old.normalizeVersion = undefined;
    const parsed = parseFile(JSON.parse(JSON.stringify(old)));
    expect(parsed.ok).toBe(true);
    // Nothing in this file keys differently under the new rules, so nothing was re-keyed.
    expect(parsed.ok && parsed.value.rekeyed).toBe(0);
    expect(parsed.ok && parsed.value.normalizeVersion).toBe(NORMALIZE_VERSION);
  });

  test("a file written under newer matching rules is refused, naming both numbers", () => {
    const result = parseFile({ ...file(), normalizeVersion: NORMALIZE_VERSION + 1 });
    expect(result.ok).toBe(false);
    const error = result.ok ? "" : result.error;
    expect(error).toContain("newer matching rules");
    expect(error).toContain(`file ${NORMALIZE_VERSION + 1}`);
    expect(error).toContain(`this tool ${NORMALIZE_VERSION}`);
  });

  test("a rules version that is not a whole number of at least 1 is refused", () => {
    for (const bad of [0, -1, 1.5, "1", null]) {
      expect(parseFile({ ...file(), normalizeVersion: bad })).toEqual({
        ok: false,
        error: "normalizeVersion",
      });
    }
  });

  test("text that is not JSON, and a file whose sequences differ, are rejected", () => {
    expect(parseExportText("not json", NOW)).toEqual({
      ok: false,
      error: "the file is not valid JSON",
    });
    expect(parseFile({ ...file(), sequenceEnd: 8 }).ok).toBe(false);
  });

  test("a malformed row is rejected, naming its table, position and field but never its content", () => {
    const broken = clone(file());
    broken.rows.items[1] = { ...broken.rows.items[1], name: "SECRETNAME", nameStamp: 42 as never };
    const result = parseFile(broken);
    expect(result).toEqual({ ok: false, error: "rows.items[1].nameStamp" });
    expect(JSON.stringify(result)).not.toContain("SECRETNAME");
    const nameOnly = clone(file());
    nameOnly.rows.items[1].name = "SECRET\u0007NAME";
    const named = parseFile(nameOnly);
    expect(named).toEqual({ ok: false, error: "rows.items[1].name" });
    expect(JSON.stringify(named)).not.toContain("SECRET");
  });

  test("a repeated ID, a pointer that is also an item and a bad date are rejected", () => {
    const repeated = clone(file());
    repeated.rows.items.push(item("i1", "other"));
    expect(parseFile(repeated).ok).toBe(false);
    const both = clone(file());
    both.rows.pointers.push({ id: "i2", target: "i1" });
    expect(parseFile(both).ok).toBe(false);
    const date = clone(file());
    date.rows.purchases[0].date = "2026-1-2";
    expect(parseFile(date)).toEqual({ ok: false, error: "rows.purchases[0].date" });
  });
});

describe("the reviewer's malicious file is refused whole, by position and never by content", () => {
  const cases: Record<string, [(f: ReturnType<typeof file>) => void, string]> = {
    "two items owning one key": [
      (f) => {
        f.rows.items.push(item("i4", "Milk"));
      },
      "rows.items[2].key",
    ],
    "an extra key another item owns": [
      (f) => {
        f.rows.items.push({ ...item("i5", "Cow"), extraKeys: ["milk"] });
      },
      "rows.items[2].extraKeys",
    ],
    "an item key that is not the key of its name": [
      (f) => {
        (f.rows.items[0] as ItemRow).key = "something else";
      },
      "rows.items[0].key",
    ],
    "a pointer cycle": [
      (f) => {
        f.rows.pointers = [
          { id: "pa", target: "pb" },
          { id: "pb", target: "pa" },
        ];
      },
      "rows.pointers[0].target",
    ],
    "a pointer to a pointer": [
      (f) => {
        f.rows.pointers.push({ id: "pz", target: "i3" });
      },
      "rows.pointers[1].target",
    ],
    "a dangling pointer": [
      (f) => {
        f.rows.pointers.push({ id: "pz", target: "gone" });
      },
      "rows.pointers[1].target",
    ],
    "a pointer to itself": [
      (f) => {
        f.rows.pointers.push({ id: "pz", target: "pz" });
      },
      "rows.pointers[1].target",
    ],
    "a control character in an ID": [
      (f) => {
        (f.rows.items[0] as ItemRow).id = "i1\u001b[2J";
      },
      "rows.items[0].id",
    ],
    "a year-9000 stamp": [
      (f) => {
        (f.rows.items[0] as ItemRow).nameStamp = formatStamp(Date.UTC(9000, 0, 1), 0, "device-a");
      },
      "rows.items[0].nameStamp",
    ],
    "a purchase dated 9999-99-99": [
      (f) => {
        (f.rows.purchases[0] as { date: string }).date = "9999-99-99";
      },
      "rows.purchases[0].date",
    ],
    "a purchase in the far future": [
      (f) => {
        (f.rows.purchases[0] as { date: string }).date = "9000-01-01";
      },
      "rows.purchases[0].date",
    ],
    "an add naming a missing item": [
      (f) => {
        (f.rows.adds[0] as AddRow).itemId = "nothing";
      },
      "rows.adds[0].itemId",
    ],
    "a purchase naming a missing item": [
      (f) => {
        (f.rows.purchases[0] as { itemId: string }).itemId = "nothing";
      },
      "rows.purchases[0].itemId",
    ],
  };
  for (const [name, [mutate, where]] of Object.entries(cases)) {
    test(name, () => {
      const bad = clone(file());
      mutate(bad);
      const result = parseFile(bad);
      expect(result).toEqual({ ok: false, error: where });
    });
  }

  test("all of them together, and nothing in the error is file content", () => {
    const bad = clone(file());
    for (const [mutate] of Object.values(cases)) mutate(bad);
    const result = parseFile(bad);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("\u001b");
  });
});

describe("one row at a time", () => {
  test("IDs: the app's alphabet and 64 characters, no more", () => {
    // Every ID the app generates: the phone's random IDs (operations, adds, items, devices, checks).
    for (let n = 0; n < 50; n++) expect(ID_PATTERN.test(randomId())).toBe(true);
    expect(ID_PATTERN.test("i_0123456789abcdef01234567")).toBe(true);
    expect(parseImportBatch({ items: [item("a".repeat(64))] }, clamp).ok).toBe(true);
    expect(parseImportBatch({ items: [item("a".repeat(65))] }, clamp).ok).toBe(false);
    for (const bad of ["", "has space", "dot.dot", "colon:colon", "new\nline", "é"]) {
      expect(parseImportBatch({ items: [item(bad)] }, clamp).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  test("names: 120 characters at most, no control characters, the clean form, and the key of the name", () => {
    const named = (name: string, key = matchKey(name)) => ({ ...item("i1"), name, key });
    expect(parseImportBatch({ items: [named("x".repeat(MAX_NAME_LENGTH))] }, clamp).ok).toBe(true);
    expect(parseImportBatch({ items: [named("x".repeat(MAX_NAME_LENGTH + 1))] }, clamp).ok).toBe(
      false,
    );
    for (const bad of ["a\u0007b", "a\tb", "a\nb", "a\u0085b", "a\u007fb", "  ", "a  b", " a"]) {
      expect(parseImportBatch({ items: [named(bad)] }, clamp).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseImportBatch({ items: [named("Oat milk", "milk")] }, clamp)).toEqual({
      ok: false,
      error: "items[0].key",
    });
  });

  test("notes: 500 characters at most; newline and tab are fine, other controls are not", () => {
    const withNote = (note: string) => ({ adds: [{ ...add("a1", "i1"), note }] });
    expect(parseImportBatch(withNote("x".repeat(MAX_NOTE_LENGTH)), clamp).ok).toBe(true);
    expect(parseImportBatch(withNote("x".repeat(MAX_NOTE_LENGTH + 1)), clamp).ok).toBe(false);
    expect(parseImportBatch(withNote("two\nlines\tand tab"), clamp).ok).toBe(true);
    for (const bad of ["\u001b[31m", "a\rb", "a\u0000b", "\u009b"]) {
      expect(parseImportBatch(withNote(bad), clamp).ok, JSON.stringify(bad)).toBe(false);
    }
    const op = { ...opRow(), note: "\u001b]52;c;x\u0007" };
    expect(parseImportBatch({ ops: [op] }, clamp).ok).toBe(false);
  });

  test("extra keys: well-formed match keys, sorted, unique, capped", () => {
    const keyed = (extraKeys: string[]) => ({ ...item("i1"), extraKeys });
    expect(parseImportBatch({ items: [keyed(["a", "b"])] }, clamp).ok).toBe(true);
    for (const bad of [["b", "a"], ["a", "a"], ["milk"], ["Upper"], ["  x"], [""], ["a\u0007"]]) {
      expect(parseImportBatch({ items: [keyed(bad)] }, clamp).ok, JSON.stringify(bad)).toBe(false);
    }
    const many = Array.from(
      { length: MAX_EXTRA_KEYS_PER_ITEM },
      (_, n) => `k${String(n).padStart(5, "0")}`,
    );
    expect(parseImportBatch({ items: [keyed(many)] }, clamp).ok).toBe(true);
    expect(parseImportBatch({ items: [keyed([...many, "z"])] }, clamp)).toEqual({
      ok: false,
      error: "items[0].extraKeys",
    });
    // A key is at most 400 characters.
    expect(parseImportBatch({ items: [keyed(["k".repeat(400)])] }, clamp).ok).toBe(true);
    expect(parseImportBatch({ items: [keyed(["k".repeat(401)])] }, clamp).ok).toBe(false);
  });

  test("a batch is limited to the row count across all lists together, and to the key budget", () => {
    const half = MAX_BATCH_ROWS / 2 + 1;
    const items = Array.from({ length: half }, (_, i) => item(`i${i}`, `thing ${i}`));
    const purchases = Array.from({ length: half }, (_, i) => ({
      id: `p${i}`,
      itemId: "i0",
      date: "2026-01-02",
    }));
    expect(parseImportBatch({ items, purchases }, clamp)).toEqual({
      ok: false,
      error: "batch is over the row limit",
    });
    const heavy = (id: string, name: string) => ({
      ...item(id, name),
      extraKeys: Array.from(
        { length: MAX_BATCH_KEYS / 2 },
        (_, n) => `${name}-${String(n).padStart(5, "0")}`,
      ),
    });
    expect(parseImportBatch({ items: [heavy("i1", "a"), heavy("i2", "b")] }, clamp)).toEqual({
      ok: false,
      error: "batch is over the key limit",
    });
  });

  test("a self-pointer and an item that is also a pointer in one batch are refused", () => {
    expect(parseImportBatch({ pointers: [{ id: "p1", target: "p1" }] }, clamp)).toEqual({
      ok: false,
      error: "pointers[0].target",
    });
    expect(
      parseImportBatch({ items: [item("i1")], pointers: [{ id: "i1", target: "i2" }] }, clamp).ok,
    ).toBe(false);
  });

  test("two items owning one key in one batch are refused", () => {
    expect(parseImportBatch({ items: [item("i1", "milk"), item("i2", "Milk")] }, clamp).ok).toBe(
      false,
    );
    expect(
      parseImportBatch(
        { items: [item("i1", "milk"), { ...item("i2", "eggs"), extraKeys: ["milk"] }] },
        clamp,
      ).ok,
    ).toBe(false);
  });
});

describe("stamps and dates", () => {
  test("a stamp must parse, with a device part in the ID alphabet", () => {
    for (const bad of ["", "nope", "123.456.dev", `${stamp}.`, formatStamp(1, 0, "has space")]) {
      const row = { ...item("i1"), nameStamp: bad };
      expect(parseImportBatch({ items: [row] }, clamp).ok, bad).toBe(false);
    }
    expect(parseImportBatch({ items: [{ ...item("i1"), nameStamp: 5 }] }, clamp).ok).toBe(false);
    expect(parseImportBatch({ items: [{ ...item("i1"), dontSuggestStamp: "x" }] }, clamp).ok).toBe(
      false,
    );
    expect(parseImportBatch({ items: [{ ...item("i1"), dontSuggestStamp: "" }] }, clamp).ok).toBe(
      true,
    );
  });

  test("the Worker pulls a stamp back to now plus the sync allowance, exactly as sync does", () => {
    const far = formatStamp(Date.UTC(9000, 0, 1), 3, "device-a");
    const parsed = parseImportBatch(
      {
        items: [{ ...item("i1"), nameStamp: far, dontSuggestStamp: far }],
        adds: [
          { ...add("a1", "i1"), stamp: far, noteStamp: far, urgentStamp: far, removedStamp: far },
        ],
        ops: [{ ...opRow(), stamp: far }],
      },
      clamp,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const expected = clampStamp(far, NOW, MAX_CLOCK_AHEAD_MS);
    expect(parseStamp(expected)?.ms).toBe(NOW + MAX_CLOCK_AHEAD_MS);
    expect(parsed.value.items?.[0]?.nameStamp).toBe(expected);
    expect(parsed.value.items?.[0]?.dontSuggestStamp).toBe(expected);
    expect(parsed.value.adds?.[0]).toMatchObject({
      stamp: expected,
      noteStamp: expected,
      urgentStamp: expected,
      removedStamp: expected,
    });
    expect(parsed.value.ops?.[0]?.stamp).toBe(expected);
  });

  test("a stamp at the allowance is kept, one past it is rejected by the tool's mode", () => {
    const atLimit = formatStamp(NOW + MAX_CLOCK_AHEAD_MS, 0, "device-a");
    const past = formatStamp(NOW + MAX_CLOCK_AHEAD_MS + 1, 0, "device-a");
    expect(parseImportBatch({ items: [{ ...item("i1"), nameStamp: atLimit }] }, reject).ok).toBe(
      true,
    );
    expect(parseImportBatch({ items: [{ ...item("i1"), nameStamp: past }] }, reject).ok).toBe(
      false,
    );
    expect(parseImportBatch({ items: [{ ...item("i1"), nameStamp: past }] }, clamp).ok).toBe(true);
  });

  test("purchase dates are real dates from 2000-01-01 to tomorrow", () => {
    const dated = (date: string) => ({ purchases: [{ id: "p1", itemId: "i1", date }] });
    const tomorrow = latestPurchaseDate(NOW);
    expect(tomorrow).toBe("2026-12-25");
    for (const good of ["2000-01-01", "2026-12-24", tomorrow, "2024-02-29"]) {
      expect(parseImportBatch(dated(good), clamp).ok, good).toBe(true);
    }
    for (const bad of [
      "1999-12-31",
      "2026-12-26",
      "2026-02-30",
      "2025-02-29",
      "9999-99-99",
      "2026-13-01",
      "2026-1-1",
      "2026-12-24T00:00",
      "0000-00-00",
    ]) {
      expect(parseImportBatch(dated(bad), clamp).ok, bad).toBe(false);
    }
    expect(isRealDate("2024-02-29")).toBe(true);
    expect(isRealDate("2023-02-29")).toBe(false);
  });

  test("a check's date must be a real calendar date", () => {
    const bad = clone(add("a1", "i1"));
    bad.checks[0].date = "2026-02-31";
    expect(parseImportBatch({ adds: [bad] }, clamp).ok).toBe(false);
  });
});

const opRow = () => ({
  id: "o1",
  deviceId: "import",
  stamp,
  deviceTime: 1,
  protocol: 1,
  type: "add" as const,
  addId: "a9",
  itemId: "i1",
  note: "",
  urgent: false,
});

describe("the import batch", () => {
  const op = opRow();

  test("a batch of every row kind is accepted", () => {
    const parsed = parseImportBatch(
      {
        items: [item("i1")],
        pointers: [{ id: "i3", target: "i1" }],
        adds: [add("a1", "i1")],
        purchases: [{ id: "p1", itemId: "i1", date: "2026-01-02" }],
        ops: [op],
      },
      clamp,
    );
    expect(parsed.ok).toBe(true);
  });

  test("more than the row limit, an unknown key, an operation with a typed name or another type are refused", () => {
    const many = Array.from({ length: MAX_BATCH_ROWS + 1 }, (_, i) => item(`i${i}`, `thing ${i}`));
    expect(parseImportBatch({ items: many }, clamp).ok).toBe(false);
    expect(parseImportBatch({ items: [], extra: 1 }, clamp).ok).toBe(false);
    expect(parseImportBatch({ ops: [{ ...op, name: "milk" }] }, clamp).ok).toBe(false);
    expect(parseImportBatch({ ops: [{ ...op, type: "remove" }] }, clamp).ok).toBe(false);
    expect(parseImportBatch([], clamp).ok).toBe(false);
  });

  test("splitting keeps the order items, pointers, purchases, adds, operations, in batches within the limits", () => {
    const f = file();
    const items = Array.from({ length: 120 }, (_, i) => item(`i${i}`, `thing ${i}`));
    const split = splitIntoBatches({ ...f.rows, items, ops: [] });
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    expect(split.value.map((b) => Object.keys(b)[0])).toEqual([
      "items",
      "items",
      "items",
      "pointers",
      "purchases",
      "adds",
    ]);
    for (const batch of split.value) {
      expect(parseImportBatch(batch, clamp).ok).toBe(true);
      expect(JSON.stringify(batch).length).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    }
  });

  test("batches are also cut by size: every batch body fits one request", () => {
    const fat = (n: number): AddRow => ({
      ...add(`a${n}`, "i1"),
      checks: Array.from({ length: 1000 }, (_, c) => ({
        id: `c${n}-${c}`,
        stamp,
        deviceTime: 1,
        date: "2026-01-02",
      })),
    });
    const adds = Array.from({ length: 30 }, (_, n) => fat(n));
    const split = splitIntoBatches({ adds });
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    expect(split.value.length).toBeGreaterThan(1);
    expect(split.value.flatMap((b) => b.adds ?? [])).toEqual(adds);
    for (const batch of split.value) {
      expect(new TextEncoder().encode(JSON.stringify(batch)).length).toBeLessThanOrEqual(
        MAX_REQUEST_BYTES,
      );
    }
  });

  test("one row too large for a request is an error naming its table and ID, nothing else", () => {
    const huge: AddRow = {
      ...add("a-huge", "i1"),
      checks: Array.from({ length: 4000 }, (_, c) => ({
        id: `check-with-a-long-id-${c}`.padEnd(60, "x"),
        stamp,
        deviceTime: 1,
        date: "2026-01-02",
      })),
    };
    const split = splitIntoBatches({ adds: [huge] });
    expect(split).toEqual({
      ok: false,
      error: "a row in adds (id a-huge) is too large for one request",
    });
  });

  test("a batch of items is cut when the keys would pass the budget", () => {
    const heavy = (n: number) => ({
      ...item(`i${n}`, `heavy ${n}`),
      extraKeys: Array.from({ length: 3000 }, (_, k) => `h${n}-${String(k).padStart(5, "0")}`),
    });
    const split = splitIntoBatches({ items: [heavy(1), heavy(2)] });
    expect(split.ok).toBe(true);
    if (split.ok) expect(split.value.map((b) => b.items?.length)).toEqual([1, 1]);
  });

  test("equal rows compare equal whatever order their keys were built in", () => {
    expect(stableStringify({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(
      stableStringify({ a: [{ c: 2, d: 1 }], b: 1 }),
    );
  });
});

describe("validating a whole plan the way the server will", () => {
  const rows = (): ImportRows & Record<string, unknown> => ({
    items: [item("i1")],
    pointers: [],
    adds: [],
    purchases: [{ id: "p1", itemId: "i1", date: "2026-01-02" }],
    ops: [opRow()],
  });

  test("a sound plan passes; an operation naming a missing item or a future stamp does not", () => {
    expect(validateRows(rows(), "plan", NOW).ok).toBe(true);
    const missing = rows();
    (missing.ops as { itemId: string }[])[0].itemId = "gone";
    expect(validateRows(missing, "plan", NOW)).toEqual({ ok: false, error: "plan.ops[0].itemId" });
    const future = rows();
    (future.ops as { stamp: string }[])[0].stamp = formatStamp(Date.UTC(9000, 0, 1), 0, "import");
    expect(validateRows(future, "plan", NOW)).toEqual({ ok: false, error: "plan.ops[0].stamp" });
  });
});

describe("an export file written under older matching rules", () => {
  /** An item as a version 1 tool wrote it: the key came from the version 1 rules. */
  const oldItem = (id: string, name: string, extraKeys: string[] = []): ItemRow => ({
    ...item(id, name),
    key: matchKeyV1(name),
    extraKeys,
  });

  const oldFile = (items: ItemRow[], extra: Partial<ExportFile> = {}): Record<string, unknown> => ({
    ...clone(file()),
    normalizeVersion: 1,
    rows: { items, pointers: [], adds: [], purchases: [] },
    ...extra,
  });

  test("is re-keyed on read, then passes the row checks, and says how many items changed", () => {
    const parsed = parseFile(
      oldFile([oldItem("i1", "Kiwis"), oldItem("i2", "Milk"), oldItem("i3", "Quiche")]),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.rekeyed).toBe(2);
    expect(parsed.value.normalizeVersion).toBe(NORMALIZE_VERSION);
    expect(parsed.value.rows.items.map((row) => row.key)).toEqual([
      matchKey("kiwi"),
      "milk",
      matchKey("quiche"),
    ]);
    // Names, IDs and the order of the rows are untouched.
    expect(parsed.value.rows.items.map((row) => row.name)).toEqual(["Kiwis", "Milk", "Quiche"]);
    expect(parsed.value.rows.items.map((row) => row.id)).toEqual(["i1", "i2", "i3"]);
  });

  test("has its extra keys re-keyed too", () => {
    const parsed = parseFile(oldFile([oldItem("i1", "Kiwi", ["kiwis", "milk"])]));
    expect(parsed.ok && parsed.value.rows.items[0]?.extraKeys).toEqual(["milk"]);
    expect(parsed.ok && parsed.value.rekeyed).toBe(1);
  });

  test("a file already under the current rules is not re-keyed, and a stale key in it is refused", () => {
    const stale = { ...file(), rows: { ...file().rows, items: [oldItem("i1", "Kiwis")] } };
    const result = parseFile(stale);
    expect(result).toEqual({ ok: false, error: "rows.items[0].key" });
  });

  test("two items that would share a key are refused with a count and no row content", () => {
    const result = parseFile(oldFile([oldItem("i1", "Kiwi"), oldItem("i2", "Kiwis")]));
    expect(result.ok).toBe(false);
    const error = result.ok ? "" : result.error;
    expect(error).toMatch(/^2 items would share a match key/);
    for (const content of ["kiwi", "Kiwi", "i1", "i2"]) expect(error).not.toContain(content);
  });

  test("an item whose own key meets another item's extra key is refused", () => {
    const result = parseFile(oldFile([oldItem("i1", "Kiwis"), oldItem("i2", "Milk", ["kiwi"])]));
    expect(result.ok ? "" : result.error).toMatch(/^2 items would share a match key/);
  });

  test("an item whose name gives no key is refused with a count", () => {
    const result = parseFile(oldFile([{ ...oldItem("i1", "Kiwi"), name: "?!", key: "x" }]));
    expect(result.ok ? "" : result.error).toMatch(/^1 items have a name that gives no match key/);
  });

  test("a malformed item is left for the row checks, which name its position", () => {
    const broken = { ...oldItem("i1", "Milk"), extraKeys: "nope" } as unknown as ItemRow;
    expect(parseFile(oldFile([broken]))).toEqual({ ok: false, error: "rows.items[0].extraKeys" });
    const repeated = [oldItem("i1", "Kiwis"), oldItem("i1", "Milk")];
    expect(parseFile(oldFile(repeated)).ok).toBe(false);
  });

  test("a re-keyed file can still be cut into batches for a restore", () => {
    const parsed = parseFile(oldFile([oldItem("i1", "Basis")]));
    expect(parsed.ok && parsed.value.rows.items[0]?.key).toBe(matchKey("basis"));
    expect(parsed.ok && splitIntoBatches(parsed.value.rows).ok).toBe(true);
  });
});
