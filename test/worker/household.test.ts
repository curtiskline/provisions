import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MAX_CLOCK_AHEAD_MS } from "../../shared/limits.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import type { SyncOk, SyncRequest, SyncResponse, WireRow } from "../../shared/protocol.ts";
import type { Household } from "../../worker/household.ts";
import { syncLogLine } from "../../worker/household.ts";
import { SCHEMA_VERSION } from "../../worker/household-schema.ts";
import type { StatementReport } from "../../worker/household-store.ts";
import { op, stampAt } from "../shared/op-helpers.ts";
import { freshHousehold, type HouseholdStub, makeReady, syncRequest } from "./helpers.ts";

const NOW = Date.now();
const A = "device-a";
const B = "device-b";

/** Run code inside the object, with its instance and raw SQL. */
function inside<R>(
  stub: HouseholdStub,
  fn: (instance: Household, sql: SqlStorage, storage: DurableObjectStorage) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(stub, (instance: Household, state) =>
    fn(instance, state.storage.sql, state.storage),
  );
}

const count = (stub: HouseholdStub, table: string) =>
  inside(stub, (_i, sql) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n);

const sequenceOf = (stub: HouseholdStub) =>
  inside(stub, (_i, sql) => sql.exec<{ n: number }>("SELECT sequence AS n FROM meta").one().n);

async function readySync(
  stub: HouseholdStub,
  epoch: string,
  operations: SyncRequest["operations"],
  rest: Partial<SyncRequest> = {},
): Promise<SyncOk> {
  const response = await stub.sync(syncRequest(epoch, { operations, ...rest }), NOW, 100);
  if (response.kind !== "ok") throw new Error(`expected ok, got ${response.kind}`);
  return response;
}

const rowKey = (wire: WireRow) => `${wire.table}:${(wire.row as { id: string }).id}`;

describe("applying and pulling", () => {
  test("pushing two operations returns applied for both and the changed rows; both are in the log", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const first = op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk");
    const second = op.addTyped(A, NOW + 1, "add-2", "item-rice", "Basmati rice");
    const res = await readySync(stub, epoch, [first, second]);

    expect(res.outcomes.map((o) => o.status)).toEqual(["applied", "applied"]);
    expect(res.outcomes.map((o) => o.opId)).toEqual([first.id, second.id]);
    expect(res.rows.map(rowKey).sort()).toEqual([
      "add:add-1",
      "add:add-2",
      "item:item-oat",
      "item:item-rice",
    ]);
    expect(res.more).toBe(false);
    expect(await count(stub, "op_log")).toBe(2);
    const logged = await inside(stub, (i) => [
      i.store.getLogEntry(first.id)?.outcome,
      i.store.getLogEntry(second.id)?.op?.id,
    ]);
    expect(logged).toEqual([{ status: "applied" }, second.id]);
  });

  test("a second device pulling after cursor N receives exactly the rows changed since N", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const one = await readySync(stub, epoch, [
      op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk"),
    ]);
    expect(one.rows.map(rowKey).sort()).toEqual(["add:add-1", "item:item-oat"]);

    await readySync(stub, epoch, [op.addTyped(A, NOW + 1, "add-2", "item-rice", "Basmati rice")]);
    const pulled = await readySync(stub, epoch, [], { deviceId: B, cursor: one.cursor });
    expect(pulled.rows.map(rowKey).sort()).toEqual(["add:add-2", "item:item-rice"]);
    // Nothing is repeated, and a cursor at the head gets nothing.
    const again = await readySync(stub, epoch, [], { deviceId: B, cursor: pulled.cursor });
    expect(again.rows).toEqual([]);
    expect(again.cursor).toBe(pulled.cursor);
  });

  test("a first pull across several pages returns every item, add, pointer and imported purchase exactly once", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    await readySync(stub, epoch, [
      op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk"),
      op.addTyped(A, NOW + 1, "add-2", "item-rice", "Basmati rice"),
      op.addTyped(A, NOW + 2, "add-3", "item-kale", "Kale"),
      // The same name typed on the other phone: the add goes to the first item and the proposed ID becomes a pointer.
      op.addTyped(B, NOW + 3, "add-4", "item-oat-twin", "oat milk"),
      op.check(A, NOW + 4, ["add-2"]),
    ]);
    // Imported history: put it through the store the way the import will.
    await inside(stub, (i) => {
      for (const [n, date] of ["2026-10-01", "2026-10-08", "2026-10-15"].entries()) {
        i.store.transaction(() => {
          i.store.putPurchase({ id: `purchase-${n}`, itemId: "item-oat", date });
          i.store.recordRowChange("purchase", `purchase-${n}`, i.store.nextSequence());
        });
      }
    });

    const seen: WireRow[] = [];
    let cursor = 0;
    let pages = 0;
    for (;;) {
      const page = await readySync(stub, epoch, [], { deviceId: B, cursor, pageSize: 3 });
      expect(page.rows.length).toBeLessThanOrEqual(3);
      seen.push(...page.rows);
      cursor = page.cursor;
      pages += 1;
      if (!page.more) break;
      expect(pages).toBeLessThan(20);
    }
    const keys = seen.map(rowKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual([
      "add:add-1",
      "add:add-2",
      "add:add-3",
      "add:add-4",
      "item:item-kale",
      "item:item-oat",
      "item:item-rice",
      "pointer:item-oat-twin",
      "purchase:purchase-0",
      "purchase:purchase-1",
      "purchase:purchase-2",
    ]);
    expect(pages).toBeGreaterThan(2);
  });

  test("the object is evicted and reloaded between two pushes; the second push sees the first's rows and log", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const first = op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk");
    const one = await readySync(stub, epoch, [first]);

    // Mark the running instance, then evict it: a new instance has no mark.
    await inside(stub, (i) => {
      (i as unknown as { mark?: number }).mark = 1;
    });
    await evictDurableObject(stub);
    expect(await inside(stub, (i) => (i as unknown as { mark?: number }).mark)).toBeUndefined();

    // The same operation again is recognised from the log; a second one sees the first's rows.
    const second = op.check(A, NOW + 1, ["add-1"]);
    const two = await readySync(stub, epoch, [first, second], { cursor: one.cursor });
    expect(two.outcomes.map((o) => o.status)).toEqual(["already-applied", "applied"]);
    expect(two.rows.map(rowKey)).toEqual(["add:add-1"]);
    const [only] = two.rows;
    if (only?.table !== "add") throw new Error("expected an add row");
    expect(only.row.checks.map((c) => c.id)).toEqual([second.id]);
    expect(await count(stub, "op_log")).toBe(2);
    expect(await count(stub, "items")).toBe(1);
  });

  test("pushing the same operation IDs twice applies once", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const ops = [
      op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk"),
      op.check(A, NOW + 1, ["add-1"]),
    ];
    await readySync(stub, epoch, ops);
    const sequenceAfterFirst = await sequenceOf(stub);
    const again = await readySync(stub, epoch, ops);
    expect(again.outcomes.map((o) => o.status)).toEqual(["already-applied", "already-applied"]);
    expect(await count(stub, "op_log")).toBe(2);
    expect(await count(stub, "adds")).toBe(1);
    expect(await sequenceOf(stub)).toBe(sequenceAfterFirst);
    const row = await inside(stub, (i) => i.store.getAdd("add-1"));
    expect(row?.checks).toHaveLength(1);
  });

  test("a pull with nothing changed reads a bounded, small number of rows", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const ops = Array.from({ length: 30 }, (_, n) =>
      op.addTyped(A, NOW + n, `add-${n}`, `item-${n}`, `Grocery number ${n}`),
    );
    const head = await readySync(stub, epoch, ops, { pageSize: 500 });
    expect(head.rows).toHaveLength(60);

    const reports = await inside(stub, async (i) => {
      const seen: StatementReport[] = [];
      i.store.onStatement = (report) => seen.push(report);
      const res = i.sync(syncRequest(epoch, { cursor: head.cursor }), NOW, 50);
      i.store.onStatement = undefined;
      expect(res.kind).toBe("ok");
      return seen;
    });
    const rowsRead = reports.reduce((sum, r) => sum + r.rowsRead, 0);
    expect(reports.length).toBeLessThanOrEqual(5);
    // meta (a few times) and the one index probe past the head: nothing from the big tables.
    expect(rowsRead).toBeLessThanOrEqual(8);
    expect(reports.reduce((sum, r) => sum + r.rowsWritten, 0)).toBe(0);
  });

  test("an operation stamped an hour ahead is stored with its physical time clamped", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const ahead = op.addTyped(A, NOW + 60 * 60 * 1000, "add-1", "item-oat", "Oat milk");
    const res = await readySync(stub, epoch, [ahead]);
    expect(res.outcomes[0]?.status).toBe("applied");
    const add = await inside(stub, (i) => i.store.getAdd("add-1"));
    const physical = Number(add?.stamp.slice(0, 15));
    expect(physical).toBe(NOW + MAX_CLOCK_AHEAD_MS);
    // The raw device time is kept as sent.
    expect(add?.deviceTime).toBe(NOW + 60 * 60 * 1000);
  });

  test("a stamp from a sensible clock is stored as sent", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    await readySync(stub, epoch, [op.addTyped(A, NOW - 1000, "add-1", "item-oat", "Oat milk")]);
    const add = await inside(stub, (i) => i.store.getAdd("add-1"));
    expect(add?.stamp).toBe(stampAt(NOW - 1000, A));
  });
});

describe("failures", () => {
  test("a write failure inside the step leaves no row, no index entry, no log entry and no consumed sequence", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    await readySync(stub, epoch, [op.addTyped(A, NOW, "add-0", "item-kale", "Kale")]);
    const before = {
      sequence: await sequenceOf(stub),
      adds: await count(stub, "adds"),
      items: await count(stub, "items"),
      keys: await count(stub, "item_keys"),
      changes: await count(stub, "changes"),
      log: await count(stub, "op_log"),
    };

    const failing = op.addTyped(A, NOW + 1, "add-1", "item-oat", "Oat milk");
    // Fail the log write, which happens AFTER the rows and the index entries were written.
    const failure = await inside(stub, (i) => {
      i.store.onStatement = (report) => {
        if (report.query.startsWith("INSERT INTO op_log")) throw new Error("disk full");
      };
      try {
        i.sync(syncRequest(epoch, { operations: [failing] }), NOW, 100);
        return "no error";
      } catch (error) {
        return (error as Error).message;
      } finally {
        i.store.onStatement = undefined;
      }
    });
    expect(failure).toBe("disk full");

    expect({
      sequence: await sequenceOf(stub),
      adds: await count(stub, "adds"),
      items: await count(stub, "items"),
      keys: await count(stub, "item_keys"),
      changes: await count(stub, "changes"),
      log: await count(stub, "op_log"),
    }).toEqual(before);
    expect(await inside(stub, (i) => i.store.getLogEntry(failing.id))).toBeUndefined();

    // The phone's retry applies it, as if the first attempt never happened.
    const retry = await readySync(stub, epoch, [failing]);
    expect(retry.outcomes[0]?.status).toBe("applied");
  });

  test("a transaction that fails midway leaves no row, no key entry, no log entry and no consumed sequence", async () => {
    const stub = freshHousehold();
    await makeReady(stub);
    const before = await sequenceOf(stub);
    await inside(stub, (i) => {
      const item: ItemRow = {
        id: "item-1",
        name: "Oat milk",
        nameStamp: "s",
        key: "oat milk",
        extraKeys: [],
        dontSuggest: false,
        dontSuggestStamp: "",
      };
      expect(() =>
        i.store.transaction(() => {
          i.store.putItem(item);
          i.store.putPointer({ id: "item-2", target: "item-1" });
          i.store.putPurchase({ id: "p-1", itemId: "item-1", date: "2026-12-01" });
          i.store.recordRowChange("item", "item-1", i.store.nextSequence());
          i.store.appendLog({
            opId: "op-x",
            deviceId: A,
            op: null,
            sequence: i.store.nextSequence(),
            outcome: { status: "applied" },
          });
          throw new Error("boom");
        }),
      ).toThrow("boom");
    });
    for (const table of ["items", "item_keys", "pointers", "purchases", "changes", "op_log"]) {
      expect(await count(stub, table), table).toBe(0);
    }
    expect(await sequenceOf(stub)).toBe(before);
  });

  test("a note of 501 characters is quarantined, logged, and the rest of the batch applies", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const good1 = op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk");
    const tooLong = op.addTyped(A, NOW + 1, "add-2", "item-rice", "Basmati rice", {
      note: "n".repeat(501),
    });
    const good2 = op.addTyped(A, NOW + 2, "add-3", "item-kale", "Kale");
    const res = await readySync(stub, epoch, [good1, tooLong, good2]);

    expect(res.outcomes.map((o) => o.status)).toEqual(["applied", "quarantined", "applied"]);
    const logged = await inside(stub, (i) => i.store.getLogEntry(tooLong.id));
    expect(logged?.outcome).toEqual({ status: "quarantined", code: "invalid" });
    // The raw operation is kept in the log by design.
    expect(logged?.op).toEqual(tooLong);
    expect(await count(stub, "adds")).toBe(2);
    expect(res.rows.map(rowKey)).not.toContain("add:add-2");
  });

  test("with a stored schema version newer than the code, sync returns server problem and no household table is touched", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    await readySync(stub, epoch, [op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk")]);
    const sequence = await sequenceOf(stub);
    await inside(stub, (_i, sql) => {
      sql.exec("UPDATE meta SET schema_version = ?", SCHEMA_VERSION + 1);
    });

    const touched = await inside(stub, async (i) => {
      const seen: StatementReport[] = [];
      i.store.onStatement = (report) => seen.push(report);
      const res = i.sync(
        syncRequest(epoch, { operations: [op.addTyped(A, NOW + 1, "add-2", "item-rice", "Rice")] }),
        NOW,
        100,
      );
      i.store.onStatement = undefined;
      expect(res).toEqual({ kind: "server-problem", reason: "unavailable" });
      expect(i.adminImportBegin(false)).toEqual({ ok: false, error: "unavailable" });
      return seen;
    });
    expect(touched.length).toBeGreaterThan(0);
    for (const report of touched) {
      expect(report.query).toMatch(/\bFROM meta\b/);
      expect(report.query).not.toMatch(
        /\b(items|adds|pointers|purchases|op_log|changes|item_keys)\b/,
      );
      expect(report.rowsWritten).toBe(0);
    }
    // Nothing was written anywhere.
    expect(await count(stub, "adds")).toBe(1);
    expect(await count(stub, "op_log")).toBe(1);
    await inside(stub, (_i, sql) => {
      sql.exec("UPDATE meta SET schema_version = ?", SCHEMA_VERSION);
    });
    expect(await sequenceOf(stub)).toBe(sequence);
  });

  test("an object whose stored version is newer when it wakes up skips the schema work and answers unavailable", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    await inside(stub, (_i, sql) => {
      sql.exec("UPDATE meta SET schema_version = ?", SCHEMA_VERSION + 1);
      // A table the older code does not know about: waking up must leave it alone.
      sql.exec("CREATE TABLE IF NOT EXISTS future_things (id TEXT PRIMARY KEY)");
    });
    await evictDurableObject(stub);
    const res: SyncResponse = await stub.sync(syncRequest(epoch), NOW, 10);
    expect(res).toEqual({ kind: "server-problem", reason: "unavailable" });
    expect(
      await inside(stub, (_i, sql) => sql.exec("SELECT schema_version AS v FROM meta").one().v),
    ).toBe(SCHEMA_VERSION + 1);
  });
});

describe("state and epoch", () => {
  test("a fresh object is empty: sync answers server problem and writes nothing", async () => {
    const stub = freshHousehold();
    const res = await stub.sync(
      syncRequest("", { operations: [op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk")] }),
      NOW,
      100,
    );
    expect(res).toEqual({ kind: "server-problem", reason: "empty" });
    for (const table of ["adds", "items", "op_log", "changes"]) {
      expect(await count(stub, table), table).toBe(0);
    }
    expect(await sequenceOf(stub)).toBe(0);
  });

  test("an object that is importing answers server problem; finishing makes it ready under a new epoch", async () => {
    const stub = freshHousehold();
    expect(await stub.adminImportBegin(false)).toEqual({ ok: true, state: "importing" });
    // Begin again after a stopped run: allowed, changes nothing.
    expect(await stub.adminImportBegin(false)).toEqual({ ok: true, state: "importing" });
    expect(await stub.sync(syncRequest(""), NOW, 10)).toEqual({
      kind: "server-problem",
      reason: "importing",
    });
    const finished = await stub.adminImportFinish();
    if (!finished.ok) throw new Error("finish was refused");
    const { epoch } = finished;
    expect(epoch).toMatch(/^[0-9a-f-]{36}$/);
    const res = await stub.sync(syncRequest(epoch), NOW, 10);
    expect(res.kind).toBe("ok");
  });

  test("each deployment's import mints its own epoch, and a ready object cannot finish again", async () => {
    const one = freshHousehold();
    const two = freshHousehold();
    const epochOne = await makeReady(one);
    const epochTwo = await makeReady(two);
    expect(epochOne).not.toBe(epochTwo);
    // A refusal is a result, never a throw: an error thrown across RPC is reported by the runtime as uncaught.
    expect(await one.adminImportFinish()).toEqual({ ok: false, error: "not_importing" });
    expect(await freshHousehold().adminImportFinish()).toEqual({
      ok: false,
      error: "not_importing",
    });
  });

  test("a ready object with no rows may begin a plain import and keeps its epoch until finish; with rows it is refused", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    expect(await stub.adminImportBegin(false)).toEqual({ ok: true, state: "importing" });
    expect(await stub.adminStatus()).toMatchObject({ state: "importing", epoch });
    const finished = await stub.adminImportFinish();
    if (!finished.ok) throw new Error("finish was refused");
    expect(finished.epoch).not.toBe(epoch);

    const busy = freshHousehold();
    const busyEpoch = await makeReady(busy);
    await busy.sync(
      syncRequest(busyEpoch, {
        operations: [op.addTyped("device-a", NOW, "a1", "item-x", "Milk")],
      }),
      NOW,
      10,
    );
    expect(await busy.adminImportBegin(false)).toEqual({ ok: false, error: "has_data" });
  });

  test("a request carrying another epoch is told the current one and nothing is applied", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const res = await stub.sync(
      syncRequest("an-older-epoch", {
        operations: [op.addTyped(A, NOW, "add-1", "item-oat", "Oat")],
      }),
      NOW,
      100,
    );
    expect(res).toEqual({ kind: "epoch-changed", epoch });
    expect(await count(stub, "adds")).toBe(0);
  });

  test("state, epoch and the sequence counter survive an eviction, and begin/finish leave the sequence alone", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    expect(await sequenceOf(stub)).toBe(0);
    await readySync(stub, epoch, [op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk")]);
    const sequence = await sequenceOf(stub);
    expect(sequence).toBeGreaterThan(0);
    await evictDurableObject(stub);
    expect(await sequenceOf(stub)).toBe(sequence);
    const res = await readySync(stub, epoch, [op.check(A, NOW + 1, ["add-1"])]);
    expect(res.cursor).toBeGreaterThan(sequence);
  });
});

describe("storage", () => {
  test("rows read back deep-equal to what was put, arrays in the order given", async () => {
    const stub = freshHousehold();
    await makeReady(stub);
    const add: AddRow = {
      id: "add-1",
      itemId: "item-1",
      note: "ripe ones \u2013 caf\u00e9 \ud83c\udf4c",
      urgent: true,
      stamp: stampAt(NOW, A),
      deviceTime: NOW,
      checks: [
        { id: "c-2", stamp: stampAt(NOW + 1, A), deviceTime: NOW + 1, date: "2026-12-24" },
        { id: "c-1", stamp: stampAt(NOW + 2, B), deviceTime: NOW + 2, date: "2026-12-25" },
      ],
      cancelled: ["z-check", "a-check"],
      removedStamp: null,
      noteStamp: stampAt(NOW, A),
      urgentStamp: stampAt(NOW, A),
    };
    const item: ItemRow = {
      id: "item-1",
      name: "Bananas",
      nameStamp: stampAt(NOW, A),
      key: "banana",
      extraKeys: ["plantain", "banan"],
      dontSuggest: true,
      dontSuggestStamp: stampAt(NOW, B),
    };
    await inside(stub, (i) => {
      i.store.putAdd(add);
      i.store.putItem(item);
      expect(i.store.getAdd("add-1")).toStrictEqual(add);
      expect(i.store.getItem("item-1")).toStrictEqual(item);
      expect(i.store.getKeyOwner("plantain")).toBe("item-1");
      expect(i.store.getKeyOwner("banan")).toBe("item-1");
    });
  });

  test("a lookup is an indexed read of one row, whatever the table size", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const ops = Array.from({ length: 40 }, (_, n) =>
      op.addTyped(A, NOW + n, `add-${n}`, `item-${n}`, `Grocery number ${n}`),
    );
    await readySync(stub, epoch, ops);
    const reports = await inside(stub, (i) => {
      const seen: StatementReport[] = [];
      i.store.onStatement = (report) => seen.push(report);
      i.store.getAdd("add-20");
      i.store.getItem("item-20");
      i.store.getKeyOwner("grocery number 20");
      i.store.getPointer("item-20");
      i.store.pointersTo("item-20");
      i.store.getLogEntry("nope");
      i.store.onStatement = undefined;
      return seen;
    });
    for (const report of reports) expect(report.rowsRead, report.query).toBeLessThanOrEqual(30);
  });

  test("a combine moves the item to a pointer: it is not returned as an item, and the log keeps both", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    await readySync(stub, epoch, [
      op.addTyped(A, NOW, "add-1", "item-oat", "Oat milk"),
      op.addTyped(A, NOW + 1, "add-2", "item-soy", "Soy milk"),
    ]);
    const combine = op.combine(A, NOW + 2, "item-oat", "item-soy");
    const res = await readySync(stub, epoch, [combine]);
    expect(res.outcomes[0]?.status).toBe("applied");
    const all = await readySync(stub, epoch, [], { deviceId: B, cursor: 0 });
    const keys = all.rows.map(rowKey);
    expect(keys).toContain("pointer:item-oat");
    expect(keys).not.toContain("item:item-oat");
    expect(keys).toContain("item:item-soy");
    expect(await inside(stub, (i) => i.store.getItem("item-oat"))).toBeUndefined();
    expect(await inside(stub, (i) => i.store.pointersTo("item-soy"))).toEqual(["item-oat"]);
    expect(await count(stub, "op_log")).toBe(3);
  });
});

describe("cost", () => {
  test("a typical sync (two operations, three changed rows, a small pull) runs a small, fixed number of statements", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const before = await readySync(stub, epoch, [
      op.addTyped(A, NOW, "add-0", "item-oat", "Oat milk"),
    ]);
    const reports = await inside(stub, (i) => {
      const seen: StatementReport[] = [];
      i.store.onStatement = (report) => seen.push(report);
      const res = i.sync(
        syncRequest(epoch, {
          cursor: before.cursor,
          operations: [
            op.addTyped(A, NOW + 1, "add-1", "item-rice", "Basmati rice"), // an item and an add
            op.add(A, NOW + 2, "add-2", "item-oat"), // an add to an existing item
          ],
        }),
        NOW,
        900,
      );
      i.store.onStatement = undefined;
      expect(res.kind === "ok" && res.rows.length).toBe(3);
      return seen;
    });
    expect(reports.length).toBeLessThanOrEqual(30);
    for (const report of reports) expect(report.rowsRead, report.query).toBeLessThanOrEqual(10);
  });
});

describe("logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a log line for an applied operation contains no item name or note", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const secretName = "Zanzibar quinoa flakes";
    const secretNote = "the expensive kind from the corner shop";
    await readySync(stub, epoch, [
      op.addTyped(A, NOW, "add-1", "item-quinoa", secretName, { note: secretNote }),
      op.edit(A, NOW + 1, ["add-1"], { note: `${secretNote} again` }),
      op.rename(A, NOW + 2, "item-quinoa", `${secretName} (organic)`),
    ]);
    // A quarantined operation and a store failure must not leak either.
    await readySync(stub, epoch, [
      op.addTyped(A, NOW + 3, "add-2", "item-x", "Plain flour", { note: "n".repeat(501) }),
    ]);

    const syncLines = lines.filter((line) => line.includes('"event":"sync"'));
    expect(syncLines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(line).not.toContain("Zanzibar");
      expect(line).not.toContain("quinoa");
      expect(line).not.toContain("corner shop");
      expect(line).not.toContain("flour");
    }
    const parsed = JSON.parse(syncLines[0] as string);
    expect(parsed).toMatchObject({
      event: "sync",
      kind: "ok",
      ops: 3,
      types: { add: 1, edit: 1, rename: 1 },
      outcomes: { applied: 3 },
    });
  });

  test("an idle poll writes no line; a request with operations or a pull with rows does", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const first = await readySync(stub, epoch, []);
    expect(first.rows).toEqual([]);
    expect(lines).toEqual([]);

    const pushed = await readySync(stub, epoch, [
      op.addTyped(A, NOW, "add-1", "item-hummus", "Hummus"),
    ]);
    expect(lines).toHaveLength(1);

    // A second device pulling everything: no operations, but rows come back.
    const pulled = await readySync(stub, epoch, [], { deviceId: B, cursor: 0 });
    expect(pulled.rows.length).toBeGreaterThan(0);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1] as string)).toMatchObject({ ops: 0, rows: pulled.rows.length });

    // Caught up again: idle, so nothing new.
    await readySync(stub, epoch, [], { deviceId: B, cursor: pushed.cursor });
    await readySync(stub, epoch, [], { deviceId: B, cursor: pulled.cursor });
    expect(lines).toHaveLength(2);
  });

  test("a non-ok answer is still logged", async () => {
    const stub = freshHousehold();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const res = await stub.sync(syncRequest("some-epoch"), NOW, 100);
    expect(res.kind).not.toBe("ok");
    expect(lines).toHaveLength(1);
  });

  test("the log line builder keeps only counts, fixed words and short IDs", () => {
    const request = syncRequest("epoch", {
      deviceId: "device-with-a-very-long-identifier",
      operations: [
        { ...op.addTyped(A, NOW, "a", "i", "Name"), type: "Secret Name" } as never,
        null as never,
      ],
    });
    const line = syncLogLine(request, { kind: "server-problem", reason: "importing" });
    expect(line.types).toEqual({ other: 2 });
    expect(line.device).toBe("device-w");
    expect(JSON.stringify(line)).not.toContain("Secret");
  });

  test("the four store operations are logged under their own type, not as other", () => {
    const request = syncRequest("epoch", {
      operations: [
        op.setStore(A, NOW, "i", "s"),
        op.storeAdd(A, NOW, "s", "Corner Shop"),
        op.storeRename(A, NOW, "s", "Corner Market"),
        op.storeRemove(A, NOW, "s"),
      ],
    });
    const line = syncLogLine(request, { kind: "server-problem", reason: "importing" });
    expect(line.types).toEqual({
      "set-store": 1,
      "store-add": 1,
      "store-rename": 1,
      "store-remove": 1,
    });
  });
});
