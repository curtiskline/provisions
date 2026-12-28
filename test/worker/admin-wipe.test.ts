// An interrupted wipe is remembered, batch apply heals rows that lack a change
// entry, and the data check looks at the change index and the key index.

import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { formatStamp } from "../../shared/clock.ts";
import type { ItemRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import type { SyncOk, SyncResponse, WireRow } from "../../shared/protocol.ts";
import { WIPE_ROWS_PER_CALL } from "../../worker/household-admin.ts";
import SAMPLE from "../fixtures/sample-history.csv?raw";
import { op } from "../shared/op-helpers.ts";
import {
  admin,
  adminJson,
  batchesOf,
  exportRows,
  inHousehold,
  planSample,
  runCheck,
  runCheckIds,
  sendImport,
  tableCount,
} from "./admin-helpers.ts";
import { resetHousehold, syncRequest, theHousehold } from "./helpers.ts";

resetHousehold();
void env;

const NOW = Date.now();
const stamp = () => formatStamp(1_700_000_000_000, 0, "device-x");

const itemOf = (id: string, name: string): ItemRow => ({
  id,
  name,
  nameStamp: stamp(),
  key: matchKey(name),
  extraKeys: [],
  dontSuggest: false,
  dontSuggestStamp: "",
});

/** The sample history plus enough purchases that a wipe needs several calls. */
async function bigRows() {
  const plan = await planSample(SAMPLE);
  const bulk = itemOf("i-bulk", "bulk goods");
  return {
    items: [...plan.items, bulk],
    purchases: [
      ...plan.purchases,
      ...Array.from({ length: WIPE_ROWS_PER_CALL + 150 }, (_, n) => ({
        id: `p-bulk-${String(n).padStart(5, "0")}`,
        itemId: "i-bulk",
        date: `2020-01-${String((n % 28) + 1).padStart(2, "0")}`,
      })),
    ],
    ops: plan.ops,
  };
}

type Status = { state: string; epoch: string; sequence: number; hasData: boolean; wiping: boolean };
const statusNow = () => adminJson<Status>("/status");
const TABLES = [
  "items",
  "item_keys",
  "pointers",
  "adds",
  "purchases",
  "stores",
  "op_log",
  "changes",
];

/** What a fresh phone gets from the object: every row of every page, by table and ID. */
async function pullAll(epoch: string): Promise<string[]> {
  const stub = theHousehold();
  const seen: string[] = [];
  let cursor = 0;
  for (let pages = 0; pages < 200; pages++) {
    const res: SyncResponse = await stub.sync(
      syncRequest(epoch, { deviceId: "fresh-phone", cursor, pageSize: 500 }),
      NOW,
      10,
    );
    if (res.kind !== "ok") throw new Error(`expected ok, got ${res.kind}`);
    const ok = res as SyncOk;
    for (const wire of ok.rows as WireRow[]) {
      seen.push(`${wire.table}:${(wire.row as { id: string }).id}`);
    }
    cursor = ok.cursor;
    if (!ok.more) break;
  }
  return seen.sort();
}

async function interruptWipe() {
  const rows = await bigRows();
  await sendImport(rows);
  const first = await adminJson<{ more: boolean; deleted: number }>("/import/begin", {
    wipe: true,
  });
  expect(first.more).toBe(true);
  return rows;
}

describe("an interrupted wipe is remembered in the object", () => {
  test("the meta row has a wiping flag, off in a new object, and status reports it", async () => {
    const columns = await inHousehold(theHousehold(), (sql) =>
      sql
        .exec<{ name: string; dflt_value: string | null }>("PRAGMA table_info(meta)")
        .toArray()
        .map((c) => [c.name, c.dflt_value]),
    );
    expect(columns).toContainEqual(["wiping", "0"]);
    expect((await statusNow()).wiping).toBe(false);
  });

  test("the flag is set by the first call that deletes and stays set until a call finds nothing left", async () => {
    await sendImport(await bigRows());
    expect((await statusNow()).wiping).toBe(false);
    let calls = 0;
    for (;;) {
      const answer = await adminJson<{ more: boolean }>("/import/begin", { wipe: true });
      calls += 1;
      const status = await statusNow();
      expect(status.wiping, `after call ${calls}`).toBe(answer.more);
      if (!answer.more) break;
      expect(calls).toBeLessThan(20);
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    expect((await statusNow()).hasData).toBe(false);
  });

  test("a wipe of an object with nothing in it never sets the flag", async () => {
    const answer = await adminJson<{ more: boolean; deleted: number }>("/import/begin", {
      wipe: true,
    });
    expect(answer).toMatchObject({ more: false, deleted: 0 });
    expect((await statusNow()).wiping).toBe(false);
  });

  test("demonstrated case 1: after a wipe dies partway, a plain begin, batch and finish are all refused wipe_incomplete and nothing changes", async () => {
    const rows = await interruptWipe();
    const before = await Promise.all(TABLES.map((t) => tableCount(theHousehold(), t)));
    const sequence = (await statusNow()).sequence;
    expect(before.some((n) => n > 0)).toBe(true);

    const begin = await admin("/import/begin", {});
    expect(begin.status).toBe(409);
    expect(await begin.json()).toEqual({ error: "wipe_incomplete" });
    for (const batch of batchesOf(rows)) {
      const res = await admin("/import/batch", batch);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "wipe_incomplete" });
    }
    const finish = await admin("/import/finish", {});
    expect(finish.status).toBe(409);
    expect(await finish.json()).toEqual({ error: "wipe_incomplete" });

    expect(await Promise.all(TABLES.map((t) => tableCount(theHousehold(), t)))).toEqual(before);
    const after = await statusNow();
    expect(after).toMatchObject({ state: "importing", wiping: true, sequence });
  });

  test("demonstrated case 2: finishing straight after one wipe call is refused, the object does not become ready", async () => {
    await interruptWipe();
    const finish = await admin("/import/finish", {});
    expect(finish.status).toBe(409);
    expect(await finish.json()).toEqual({ error: "wipe_incomplete" });
    expect((await statusNow()).state).toBe("importing");
  });

  test("only begin-with-wipe continues it, and the object takes a plain import afterwards", async () => {
    const rows = await interruptWipe();
    for (let calls = 0; calls < 20; calls++) {
      const answer = await adminJson<{ more: boolean }>("/import/begin", { wipe: true });
      if (!answer.more) break;
    }
    expect(await statusNow()).toMatchObject({ state: "importing", wiping: false, hasData: false });
    const epoch = await sendImport(rows);
    expect((await statusNow()).state).toBe("ready");
    expect(epoch).toBeTruthy();
  });

  test("whole recovery: interrupted wipe, wipe again, import, finish, then a fresh phone pulls every row and the check is clean", async () => {
    const rows = await interruptWipe();
    // The tool is run again WITH --wipe: begin until done, send everything, finish.
    const epoch = await sendImport(rows, { wipe: true });
    const exported = await exportRows();
    const expected = [
      ...exported.items.map((r) => `item:${r.id}`),
      ...exported.pointers.map((r) => `pointer:${r.id}`),
      ...exported.adds.map((r) => `add:${r.id}`),
      ...exported.purchases.map((r) => `purchase:${r.id}`),
    ].sort();
    expect(expected.length).toBe(rows.items.length + rows.purchases.length + rows.ops.length);
    expect(await pullAll(epoch)).toEqual(expected);
    expect(await runCheck()).toEqual({});
  });

  test("the change index outlives the rows at every step of a wipe: an interruption can never leave a row the index does not list", async () => {
    await sendImport(await bigRows());
    const stub = theHousehold();
    const others = ["items", "item_keys", "pointers", "adds", "purchases", "stores"];
    for (let calls = 0; calls < 30; calls++) {
      const answer = await adminJson<{ more: boolean }>("/import/begin", { wipe: true });
      const rowsLeft = (await Promise.all(others.map((t) => tableCount(stub, t)))).reduce(
        (a, b) => a + b,
        0,
      );
      const changes = await tableCount(stub, "changes");
      if (rowsLeft > 0) expect(changes, `after call ${calls + 1}`).toBeGreaterThan(0);
      // And a dedupe record never outlives the adds it vouches for.
      if ((await tableCount(stub, "op_log")) > 0) {
        expect(await tableCount(stub, "adds"), `after call ${calls + 1}`).toBeGreaterThan(0);
      }
      if (!answer.more) return;
    }
    throw new Error("the wipe did not finish");
  });

  test("the wipe empties the store rows too, before the change index, and a household of only store rows counts as data", async () => {
    // A household that holds nothing but a store row is not empty.
    const stub = theHousehold();
    await inHousehold(stub, (sql) => {
      sql.exec(
        'INSERT INTO stores (id, data) VALUES (\'s-stray\', \'{"id":"s-stray","name":"Stray","nameStamp":"","removedStamp":null}\')',
      );
    });
    expect((await statusNow()).hasData).toBe(true);
    const refused = await admin("/import/begin", {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "has_data" });
    await inHousehold(stub, (sql) => sql.exec("DELETE FROM stores"));

    // A ready household with real store rows, written through sync.
    const epoch = await sendImport(await bigRows());
    const sent = await stub.sync(
      syncRequest(epoch, {
        operations: [
          op.storeAdd("device-s", NOW, "store-corner", "Corner Shop"),
          op.storeRename("device-s", NOW + 1, "builtin-target", "Costco"),
          op.storeRemove("device-s", NOW + 2, "builtin-drugstore"),
        ],
      }),
      NOW,
      10,
    );
    expect(sent.kind === "ok" && sent.outcomes.map((o) => o.status)).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    expect(await tableCount(stub, "stores")).toBe(3);
    expect(await runCheck()).toEqual({});
    for (let calls = 0; calls < 30; calls++) {
      const answer = await adminJson<{ more: boolean }>("/import/begin", { wipe: true });
      const storesLeft = await tableCount(stub, "stores");
      // Index entries outlive the rows they name, store rows included.
      if (storesLeft > 0) expect(await tableCount(stub, "changes")).toBeGreaterThan(0);
      if (!answer.more) break;
      expect(calls).toBeLessThan(29);
    }
    expect(await tableCount(stub, "stores")).toBe(0);
    expect(await tableCount(stub, "changes")).toBe(0);
    expect((await statusNow()).hasData).toBe(false);
  });

  test("the wipe empties the operation log too (seeded operations)", async () => {
    const rows = await bigRows();
    await sendImport(rows);
    expect(await tableCount(theHousehold(), "op_log")).toBe(rows.ops.length);
    expect(rows.ops.length).toBeGreaterThan(0);
    for (let calls = 0; calls < 20; calls++) {
      const answer = await adminJson<{ more: boolean }>("/import/begin", { wipe: true });
      if (!answer.more) break;
    }
    expect(await tableCount(theHousehold(), "op_log")).toBe(0);
    expect(await tableCount(theHousehold(), "changes")).toBe(0);
  });

  test("a plain begin on an empty object that holds rows is refused has_data, and leaves it empty", async () => {
    await inHousehold(theHousehold(), (sql) => {
      sql.exec(
        "INSERT INTO purchases (id, item_id, date) VALUES ('p-stray', 'i-none', '2020-01-01')",
      );
    });
    expect((await statusNow()).state).toBe("empty");
    const res = await admin("/import/begin", {});
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "has_data" });
    expect((await statusNow()).state).toBe("empty");
  });
});

describe("batch apply heals rows that lack a change entry", () => {
  test("a stored row identical to the incoming one is 'unchanged' only if it has a change entry; otherwise it gets one", async () => {
    const plan = await planSample(SAMPLE);
    const rows = { items: plan.items, purchases: plan.purchases, ops: plan.ops };
    const batches = batchesOf(rows);
    await adminJson("/import/begin", {});
    for (const batch of batches) await adminJson("/import/batch", batch);
    // Planted fault: the index forgets some rows (what an interrupted wipe used to leave behind).
    const lostItem = plan.items[0] as ItemRow;
    const lostPurchase = plan.purchases[0] as { id: string };
    const lostAdd = plan.ops[0] as { addId: string };
    await inHousehold(theHousehold(), (sql) => {
      sql.exec("DELETE FROM changes WHERE table_name = 'item' AND row_id = ?", lostItem.id);
      sql.exec("DELETE FROM changes WHERE table_name = 'purchase' AND row_id = ?", lostPurchase.id);
      sql.exec("DELETE FROM changes WHERE table_name = 'add' AND row_id = ?", lostAdd.addId);
    });
    const totals = await runCheck();
    expect(totals).toMatchObject({
      "item-no-change-entry": 1,
      "purchase-no-change-entry": 1,
      "add-no-change-entry": 1,
    });
    const sequence = (await statusNow()).sequence;

    let repaired = 0;
    for (const batch of batches) {
      const answer = await adminJson<{ counts: { repaired: number } }>("/import/batch", batch);
      repaired += answer.counts.repaired;
    }
    expect(repaired).toBe(3);
    expect((await statusNow()).sequence).toBe(sequence + 3);
    expect(await runCheck()).toEqual({});

    // Sending everything once more now changes nothing.
    let again = 0;
    for (const batch of batches) {
      const answer = await adminJson<{ counts: { repaired: number } }>("/import/batch", batch);
      again += answer.counts.repaired;
    }
    expect(again).toBe(0);
    expect((await statusNow()).sequence).toBe(sequence + 3);

    const epoch = (await adminJson<{ epoch: string }>("/import/finish", {})).epoch;
    const pulled = await pullAll(epoch);
    expect(pulled).toContain(`item:${lostItem.id}`);
    expect(pulled).toContain(`purchase:${lostPurchase.id}`);
    expect(pulled).toContain(`add:${lostAdd.addId}`);
  });
});

describe("the data check also reads the change index and the key index", () => {
  async function ready() {
    const plan = await planSample(SAMPLE);
    await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    return plan;
  }

  test("a sound import has an entry for every row and no stray entry", async () => {
    await ready();
    expect(await runCheck()).toEqual({});
  });

  test("flags a missing change entry by kind, count and row ID, for each of the four tables", async () => {
    const plan = await ready();
    const item = plan.items[0] as ItemRow;
    const purchase = plan.purchases[0] as { id: string };
    const add = plan.ops[0] as { addId: string };
    await inHousehold(theHousehold(), (sql) => {
      sql.exec("DELETE FROM changes WHERE table_name = 'item' AND row_id = ?", item.id);
      sql.exec("DELETE FROM changes WHERE table_name = 'purchase' AND row_id = ?", purchase.id);
      sql.exec("DELETE FROM changes WHERE table_name = 'add' AND row_id = ?", add.addId);
      sql.exec("INSERT INTO pointers (id, target) VALUES ('ptr-planted', ?)", item.id);
    });
    const kinds: Record<string, string[]> = {};
    let cursor: unknown = { phase: "items", after: "" };
    for (let pages = 0; pages < 50; pages++) {
      const page = await adminJson<{
        ids: Record<string, string[]>;
        next: unknown;
      }>("/check", { cursor });
      for (const [kind, ids] of Object.entries(page.ids))
        kinds[kind] = [...(kinds[kind] ?? []), ...ids];
      if (page.next === null) break;
      cursor = page.next;
    }
    expect(kinds["item-no-change-entry"]).toEqual([item.id]);
    expect(kinds["purchase-no-change-entry"]).toEqual([purchase.id]);
    expect(kinds["add-no-change-entry"]).toEqual([add.addId]);
    expect(kinds["pointer-no-change-entry"]).toEqual(["ptr-planted"]);
  });

  test("flags a change entry that names no row, and an orphan key", async () => {
    await ready();
    await inHousehold(theHousehold(), (sql) => {
      sql.exec(
        "INSERT INTO changes (table_name, row_id, sequence) VALUES ('item', 'i-gone', 99999)",
      );
      sql.exec(
        "INSERT INTO changes (table_name, row_id, sequence) VALUES ('add', 'a-gone', 99998)",
      );
      sql.exec("INSERT INTO item_keys (key, item_id) VALUES ('ghost key', 'i-gone')");
    });
    expect(await runCheck()).toEqual({ "change-entry-orphan": 2, "key-index-orphan": 1 });
  });

  test("the change-index pages are bounded and the cursor is validated", async () => {
    await sendImport(await bigRows());
    const page = await adminJson<{
      phase: string;
      checked: number;
      next: { phase: string; after: string } | null;
    }>("/check", { cursor: { phase: "changes", after: "" } });
    expect(page.phase).toBe("changes");
    expect(page.checked).toBeLessThanOrEqual(100);
    expect(page.next?.phase).toBe("changes");
    expect((await admin("/check", { cursor: { phase: "changes", after: "bogus" } })).status).toBe(
      400,
    );
    expect(
      (await admin("/check", { cursor: { phase: "changes", after: "x".repeat(401) } })).status,
    ).toBe(400);
  });
});

describe("store rows reach phones and the data check", () => {
  const send = async (operations: Op[]) => {
    const epoch = await sendImport(await bigRows());
    const answer = await theHousehold().sync(syncRequest(epoch, { operations }), NOW, 10);
    if (answer.kind !== "ok") throw new Error(`expected ok, got ${answer.kind}`);
    return { epoch, answer };
  };

  test("a store row and an item's store reach a phone that pulls everything, once each", async () => {
    const { answer } = await send([
      op.storeAdd("device-s", NOW, "store-corner", "Corner Shop"),
      op.storeRename("device-s", NOW + 1, "builtin-target", "Costco"),
      op.storeRename("device-s", NOW + 2, "store-corner", "Corner Market"),
    ]);
    expect(answer.outcomes.map((o) => o.status)).toEqual(["applied", "applied", "applied"]);
    const rows: WireRow[] = [];
    let cursor = 0;
    for (let pages = 0; pages < 100; pages++) {
      const page = await theHousehold().sync(
        syncRequest(answer.epoch, { deviceId: "fresh-phone", cursor, pageSize: 100 }),
        NOW,
        10,
      );
      if (page.kind !== "ok") throw new Error(`expected ok, got ${page.kind}`);
      rows.push(...page.rows);
      cursor = page.cursor;
      if (!page.more) break;
    }
    const pulled = { rows };
    const stores = pulled.rows.flatMap((wire) => (wire.table === "store" ? [wire.row] : []));
    expect(stores.map((row) => [row.id, row.name]).sort()).toEqual([
      ["builtin-target", "Costco"],
      ["store-corner", "Corner Market"],
    ]);
  });

  test("the data check reports a store row with no change entry, a bad row, and a change entry with no row", async () => {
    await send([op.storeAdd("device-s", NOW, "store-corner", "Corner Shop")]);
    expect(await runCheck()).toEqual({});
    await inHousehold(theHousehold(), (sql) => {
      sql.exec("DELETE FROM changes WHERE table_name = 'store'");
      sql.exec(
        'INSERT INTO stores (id, data) VALUES (\'store-bad\', \'{"id":"store-bad","name":" ","nameStamp":"junk","removedStamp":null}\')',
      );
      sql.exec(
        "INSERT INTO changes (table_name, row_id, sequence) VALUES ('store', 'ghost', 99999)",
      );
    });
    const found = await runCheckIds();
    expect(found["store-no-change-entry"]).toEqual(["store-bad", "store-corner"]);
    expect(found["store-malformed"]).toEqual(["store-bad"]);
    expect(found["change-entry-orphan"]).toEqual(["ghost"]);
  });
});
