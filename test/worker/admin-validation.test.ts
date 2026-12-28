// The server is the wall for import rows, stored rows that cannot be read never
// cross the object boundary, the SQL helpers refuse a name outside their fixed lists, and the
// mutations that once survived are pinned down.

import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clampStamp, formatStamp, parseStamp } from "../../shared/clock.ts";
import { MAX_BATCH_ROWS } from "../../shared/export-format.ts";
import { MAX_CLOCK_AHEAD_MS, MAX_OPERATION_BYTES } from "../../shared/limits.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import { AdminSql, applyImportBatch } from "../../worker/household-admin.ts";
import { admin, adminJson, inHousehold, runCheck, TOKEN, tableCount } from "./admin-helpers.ts";
import { resetHousehold, theHousehold } from "./helpers.ts";

resetHousehold();

const stamp = (offset = 0) => formatStamp(1_700_000_000_000 + offset, 0, "device-x");

const item = (id: string, name: string, extra: Partial<ItemRow> = {}): ItemRow => ({
  id,
  name,
  nameStamp: stamp(),
  key: matchKey(name),
  extraKeys: [],
  dontSuggest: false,
  dontSuggestStamp: "",
  ...extra,
});

const addRow = (id: string, itemId: string, extra: Partial<AddRow> = {}): AddRow => ({
  id,
  itemId,
  note: "",
  urgent: false,
  stamp: stamp(),
  deviceTime: 1,
  checks: [],
  cancelled: [],
  removedStamp: null,
  noteStamp: stamp(),
  urgentStamp: stamp(),
  ...extra,
});

const importing = () => adminJson("/import/begin", {});
const batch = (body: unknown) => admin("/import/batch", body);
const statusOf = async (body: unknown) => (await batch(body)).status;

describe("the server refuses rows the sync path could never produce", () => {
  beforeEach(async () => {
    await importing();
  });

  test("IDs outside the app's alphabet or over 64 characters", async () => {
    expect(await statusOf({ items: [item("a".repeat(64), "milk")] })).toBe(200);
    expect(await statusOf({ items: [item("a".repeat(65), "eggs")] })).toBe(400);
    for (const bad of ["has space", "with.dot", "ctrl\u001bchar", "", "é"]) {
      expect(await statusOf({ items: [item(bad, "bread")] }), JSON.stringify(bad)).toBe(400);
    }
    expect(await statusOf({ pointers: [{ id: "a".repeat(65), target: "a".repeat(64) }] })).toBe(
      400,
    );
  });

  test("name, note and key length caps", async () => {
    expect(await statusOf({ items: [item("i1", "x".repeat(120))] })).toBe(200);
    expect(await statusOf({ items: [item("i2", "y".repeat(121))] })).toBe(400);
    expect(await statusOf({ adds: [addRow("a1", "i1", { note: "n".repeat(500) })] })).toBe(200);
    expect(await statusOf({ adds: [addRow("a2", "i1", { note: "n".repeat(501) })] })).toBe(400);
    expect(
      await statusOf({
        items: [item("i3", "oats", { extraKeys: ["k".repeat(400)] })],
      }),
    ).toBe(200);
    expect(
      await statusOf({
        items: [item("i4", "rice", { extraKeys: ["k".repeat(401)] })],
      }),
    ).toBe(400);
  });

  test("control characters: none in a name, none but newline and tab in a note", async () => {
    expect(await statusOf({ items: [item("i1", "oat\u001b[2Jmilk")] })).toBe(400);
    expect(await statusOf({ items: [item("i2", "oat\u0085milk")] })).toBe(400);
    expect(await statusOf({ items: [item("i3", "tea")] })).toBe(200);
    expect(await statusOf({ adds: [addRow("a1", "i3", { note: "two\nlines\tok" })] })).toBe(200);
    expect(await statusOf({ adds: [addRow("a2", "i3", { note: "bell\u0007" })] })).toBe(400);
  });

  test("an item's key must be the key of its name", async () => {
    expect(await statusOf({ items: [item("i1", "Eggs", { key: "eggs" })] })).toBe(400);
    expect(await statusOf({ items: [item("i2", "Eggs")] })).toBe(200);
  });

  test("a stamp that does not parse is refused; one too far ahead is pulled back like sync does", async () => {
    for (const bad of ["", "nonsense", "123.456.dev", `${stamp()}!`]) {
      expect(await statusOf({ items: [item("i1", "milk", { nameStamp: bad })] }), bad).toBe(400);
    }
    const far = formatStamp(Date.UTC(9000, 0, 1), 5, "device-x");
    const before = Date.now();
    expect(
      await statusOf({
        items: [item("i2", "eggs", { nameStamp: far, dontSuggestStamp: far })],
        adds: [addRow("a2", "i2", { stamp: far, noteStamp: far, urgentStamp: far })],
      }),
    ).toBe(200);
    const stored = await inHousehold(theHousehold(), (sql) => ({
      item: JSON.parse(
        sql.exec<{ data: string }>("SELECT data FROM items WHERE id = 'i2'").one().data,
      ),
      add: JSON.parse(
        sql.exec<{ data: string }>("SELECT data FROM adds WHERE id = 'a2'").one().data,
      ),
    }));
    const ms = parseStamp(stored.item.nameStamp)?.ms ?? 0;
    expect(ms).toBeGreaterThanOrEqual(before + MAX_CLOCK_AHEAD_MS - 5000);
    expect(ms).toBeLessThanOrEqual(Date.now() + MAX_CLOCK_AHEAD_MS);
    expect(stored.item.nameStamp).toBe(
      clampStamp(far, ms - MAX_CLOCK_AHEAD_MS, MAX_CLOCK_AHEAD_MS),
    );
    expect(stored.item.dontSuggestStamp).toBe(stored.item.nameStamp);
    expect(stored.add.stamp).toBe(stored.item.nameStamp);
    expect(stored.add.noteStamp).toBe(stored.item.nameStamp);
  });

  test("purchase dates: real calendar dates from 2000-01-01 to tomorrow", async () => {
    await batch({ items: [item("i1", "milk")] });
    const dated = (id: string, date: string) => ({ purchases: [{ id, itemId: "i1", date }] });
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(await statusOf(dated("p1", "2000-01-01"))).toBe(200);
    expect(await statusOf(dated("p2", tomorrow))).toBe(200);
    for (const [n, bad] of [
      "1999-12-31",
      "9999-99-99",
      "2026-02-30",
      "3000-01-01",
      "2026-1-1",
    ].entries()) {
      expect(await statusOf(dated(`pb${n}`, bad)), bad).toBe(400);
    }
    const afterTomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    expect(await statusOf(dated("p9", afterTomorrow))).toBe(400);
  });

  test("the row cap counts every list together", async () => {
    const items = Array.from({ length: 21 }, (_, n) => item(`i${n}`, `thing ${n}`));
    const purchases = Array.from({ length: 21 }, (_, n) => ({
      id: `p${n}`,
      itemId: "i0",
      date: "2020-01-01",
    }));
    expect(items.length + purchases.length).toBeGreaterThan(MAX_BATCH_ROWS);
    expect(await statusOf({ items, purchases })).toBe(400);
    expect(await tableCount(theHousehold(), "items")).toBe(0);
    expect(await statusOf({ items: items.slice(0, 20), purchases: purchases.slice(0, 20) })).toBe(
      200,
    );
  });

  test("a self-pointer, a pointer cycle and a dangling pointer", async () => {
    expect(await statusOf({ pointers: [{ id: "p1", target: "p1" }] })).toBe(400);
    expect(
      await statusOf({
        pointers: [
          { id: "pa", target: "pb" },
          { id: "pb", target: "pa" },
        ],
      }),
    ).toBe(409);
    expect(await statusOf({ pointers: [{ id: "p-dangling", target: "nowhere" }] })).toBe(409);
    await batch({ items: [item("i1", "milk")] });
    expect(await statusOf({ pointers: [{ id: "p-ok", target: "i1" }] })).toBe(200);
    // A pointer to a pointer is not allowed either.
    expect(await statusOf({ pointers: [{ id: "p-chain", target: "p-ok" }] })).toBe(409);
    expect(await tableCount(theHousehold(), "pointers")).toBe(1);
  });

  test("an add or a purchase naming nothing stored is refused whole", async () => {
    expect(await statusOf({ adds: [addRow("a1", "no-item")] })).toBe(409);
    expect(
      await statusOf({ purchases: [{ id: "p1", itemId: "no-item", date: "2020-01-01" }] }),
    ).toBe(409);
    expect(await tableCount(theHousehold(), "adds")).toBe(0);
    // Named by a pointer is fine.
    await batch({ items: [item("i1", "milk")] });
    await batch({ pointers: [{ id: "p-milk", target: "i1" }] });
    expect(await statusOf({ adds: [addRow("a2", "p-milk")] })).toBe(200);
  });

  test("an item/pointer ID clash is refused against stored rows and inside one batch", async () => {
    await batch({ items: [item("i1", "milk"), item("i2", "eggs")] });
    await batch({ pointers: [{ id: "p1", target: "i1" }] });
    // An item whose ID is a stored pointer, a pointer whose ID is a stored item.
    expect(await statusOf({ items: [item("p1", "bread")] })).toBe(409);
    expect(await statusOf({ pointers: [{ id: "i2", target: "i1" }] })).toBe(409);
    // Inside one batch.
    expect(
      await statusOf({ items: [item("i5", "tea")], pointers: [{ id: "i5", target: "i1" }] }),
    ).toBe(400);
    expect(await tableCount(theHousehold(), "items")).toBe(2);
  });

  test("a key another stored item owns, as a key or an extra key, is refused", async () => {
    await batch({ items: [item("i1", "milk")] });
    expect(await statusOf({ items: [item("i2", "Milk")] })).toBe(409);
    expect(await statusOf({ items: [item("i3", "eggs", { extraKeys: ["milk"] })] })).toBe(409);
  });

  test("an operation naming a missing item is refused and logs nothing", async () => {
    const op = {
      id: "o1",
      deviceId: "import",
      stamp: stamp(),
      deviceTime: 1,
      protocol: 1,
      type: "add",
      addId: "a1",
      itemId: "ghost",
      note: "",
      urgent: false,
    };
    expect(await statusOf({ ops: [op] })).toBe(400);
    expect(await tableCount(theHousehold(), "op_log")).toBe(0);
  });

  test("an operation over the per-operation byte limit is refused by apply, whatever reached it", async () => {
    await batch({ items: [item("i1", "milk")] });
    const op = {
      id: "o1",
      deviceId: "import" as string,
      stamp: stamp(),
      deviceTime: 1,
      protocol: 1,
      type: "add" as const,
      addId: "a1",
      itemId: "i1",
      note: "",
      urgent: false,
    };
    // Nothing else in the reducer limits this field, so only the size check can refuse it.
    op.deviceId = "d".repeat(MAX_OPERATION_BYTES);
    const result = await runInDurableObject(theHousehold(), (instance, state) =>
      applyImportBatch(instance.store, new AdminSql(state.storage.sql), { ops: [op] }),
    );
    expect(result).toEqual({ ok: false, error: "invalid_batch" });
    expect(await tableCount(theHousehold(), "adds")).toBe(0);
  });

  test("the tool's order is safe: items, pointers, purchases, adds, then operations", async () => {
    // Everything in one batch is applied in that order, so a later row may name an earlier one.
    const body = {
      items: [item("i1", "milk")],
      pointers: [{ id: "p1", target: "i1" }],
      purchases: [{ id: "pu1", itemId: "p1", date: "2020-01-01" }],
      adds: [addRow("a1", "p1")],
    };
    expect(await statusOf(body)).toBe(200);
    expect(await runCheck()).toEqual({});
  });
});

// ---- the export and check routes ---------------------------------------------------------------

describe("cursors", () => {
  test("an export cursor is validated: unknown table, a non-string or over-long after, a non-object", async () => {
    for (const cursor of [
      { table: "op_log", after: "" },
      { table: "items; DROP TABLE items", after: "" },
      { table: "items", after: 5 },
      { table: "items", after: "x".repeat(401) },
      { table: "items" },
      "items",
      [],
      null,
    ]) {
      expect((await admin("/export", { cursor })).status, JSON.stringify(cursor)).toBe(400);
    }
    expect(
      (await admin("/export", { cursor: { table: "items", after: "x".repeat(400) } })).status,
    ).toBe(200);
    expect(
      (await admin("/check", { cursor: { phase: "items", after: "x".repeat(401) } })).status,
    ).toBe(400);
    expect(
      (await admin("/check", { cursor: { phase: "items", after: "x".repeat(400) } })).status,
    ).toBe(200);
  });

  test("the SQL helpers refuse a table name outside their lists before running any statement", () => {
    const ran: string[] = [];
    const sql = new AdminSql({
      exec: (query: string) => {
        ran.push(query);
        return { toArray: () => [] } as never;
      },
    });
    const hostile = [
      "items; DROP TABLE items; --",
      "meta",
      "item_keys",
      "op_log",
      "items WHERE 1=1",
    ] as unknown as never[];
    for (const name of hostile) {
      expect(() => sql.page(name, "", 10), name).toThrow();
      expect(() => sql.rowExists(name, "x"), name).toThrow();
      expect(() => sql.hasChange(name, "x"), name).toThrow();
    }
    expect(() => sql.changePage("items|x; DROP", 10)).toThrow();
    expect(ran).toEqual([]);
  });

  test("a hostile cursor handed to the object directly is refused inside the SQL helpers", async () => {
    await importing();
    await batch({ items: [item("i1", "milk")] });
    const errors = captureConsole();
    const stub = theHousehold();
    const hostile = [
      { table: "items; DROP TABLE items; --", after: "" },
      { table: "item_keys", after: "" },
      { table: "meta", after: "" },
    ];
    for (const cursor of hostile) {
      expect(await stub.adminExportPage(cursor as never)).toEqual({ error: "internal" });
    }
    expect(
      await stub.adminCheckPage({ phase: "items; DROP TABLE items", after: "" } as never),
    ).toEqual({
      error: "internal",
    });
    expect(await stub.adminCheckPage({ phase: "changes", after: "x|y" } as never)).toEqual({
      error: "internal",
    });
    expect(await tableCount(stub, "items")).toBe(1);
    expect(errors.text()).not.toContain("DROP");
    errors.restore();
    // The helpers themselves, called raw.
    await runInDurableObject(stub, (_instance, state) => {
      const sql = new AdminSql(state.storage.sql);
      expect(() => sql.page("items; DROP TABLE items" as never, "", 10)).toThrow();
      expect(() => sql.rowExists("items; --" as never, "x")).toThrow();
      expect(() => sql.hasChange("meta" as never, "x")).toThrow();
      expect(() => sql.changePage("garbage", 10)).toThrow();
    });
  });
});

// ---- corrupt rows ------------------------------------------------------------------------------

function captureConsole() {
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    }),
  );
  return {
    lines,
    text: () => lines.join("\n"),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

describe("a corrupt stored row", () => {
  let logs: ReturnType<typeof captureConsole>;
  beforeEach(() => {
    logs = captureConsole();
  });
  afterEach(() => logs.restore());

  async function plantCorrupt() {
    await importing();
    await batch({ items: [item("i1", "milk")] });
    await inHousehold(theHousehold(), (sql) => {
      sql.exec("INSERT INTO items (id, data) VALUES ('i-bad', '{SECRET-HOUSEHOLD-TEXT')");
      sql.exec("INSERT INTO adds (id, data) VALUES ('a-bad', 'SECRET-NOTE-TEXT}')");
    });
  }

  test("export and check answer 500 internal, never throw across the object, and log the kind of row only", async () => {
    await plantCorrupt();
    const exported = await admin("/export", { cursor: { table: "items", after: "" } });
    expect(exported.status).toBe(500);
    expect(await exported.json()).toEqual({ error: "internal" });
    const added = await admin("/export", { cursor: { table: "adds", after: "" } });
    expect(added.status).toBe(500);
    const checked = await admin("/check", { cursor: { phase: "items", after: "" } });
    expect(checked.status).toBe(500);
    expect(await checked.json()).toEqual({ error: "internal" });

    const text = logs.text();
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("i-bad");
    expect(text).not.toContain("Unexpected");
    const errors = logs.lines.filter((l) => l.includes("admin.error")).map((l) => JSON.parse(l));
    expect(errors.length).toBeGreaterThanOrEqual(3);
    for (const entry of errors) {
      expect(Object.keys(entry).sort()).toEqual(["action", "event", "household", "what"]);
      expect(entry.household).toBe("household");
    }
    expect(errors.map((e) => e.what)).toEqual(expect.arrayContaining(["item", "add"]));
  });

  test("a batch that meets a corrupt stored row is a 500 internal and writes nothing", async () => {
    await plantCorrupt();
    const sequence = (await adminJson<{ sequence: number }>("/status")).sequence;
    const res = await batch({ items: [item("i-bad", "bread")] });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    expect((await adminJson<{ sequence: number }>("/status")).sequence).toBe(sequence);
    expect(logs.text()).not.toContain("SECRET");
  });
});

// ---- the app's error handler -------------------------------------------------------------------

describe("app.onError", () => {
  test("a route that throws answers 500 internal and logs the error's name, never its message", async () => {
    const logs = captureConsole();
    try {
      const res = await admin(
        "/status",
        {},
        {
          env: {
            HOUSEHOLD: {
              getByName() {
                throw new RangeError("SECRET-MESSAGE-FROM-A-THROWN-ERROR");
              },
            },
          } as never,
        },
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal" });
      const text = logs.text();
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain(TOKEN);
      const line = logs.lines.find((l) => l.includes("request.error"));
      expect(JSON.parse(line ?? "{}")).toEqual({
        event: "request.error",
        error: "RangeError",
        method: "POST",
        route: "admin",
      });
    } finally {
      logs.restore();
    }
  });
});
