import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ItemRow } from "../../shared/model.ts";
import type { SyncOk } from "../../shared/protocol.ts";
import { matchKeyV1 } from "../shared/normalize-v1.ts";
import { op } from "../shared/op-helpers.ts";
import {
  admin,
  adminJson,
  exportRows,
  inHousehold,
  runCheck,
  runCheckIds,
  TOKEN,
} from "./admin-helpers.ts";
import { call, resetHousehold, syncRequest, theHousehold } from "./helpers.ts";

resetHousehold();

const NOW = Date.now();
const EPOCH = "epoch-rekey";
const STAMP = "2026-12-24T10:00:00.000Z~0~device-x";

/** An item as the version 1 rules stored it. */
const stored = (id: string, name: string, extraKeys: string[] = []): ItemRow => ({
  id,
  name,
  nameStamp: STAMP,
  key: matchKeyV1(name),
  extraKeys,
  dontSuggest: false,
  dontSuggestStamp: "",
});

/** Writes a ready household straight into the tables, as an older deployment left it. */
async function plant(items: ItemRow[], extra: { state?: string; wiping?: number } = {}) {
  await inHousehold(theHousehold(), (sql) => {
    for (const table of [
      "items",
      "item_keys",
      "pointers",
      "adds",
      "purchases",
      "op_log",
      "changes",
    ]) {
      sql.exec(`DELETE FROM ${table}`);
    }
    let sequence = 0;
    for (const row of items) {
      sql.exec("INSERT INTO items (id, data) VALUES (?, ?)", row.id, JSON.stringify(row));
      for (const key of [row.key, ...row.extraKeys]) {
        sql.exec("INSERT INTO item_keys (key, item_id) VALUES (?, ?)", key, row.id);
      }
      sequence += 1;
      sql.exec(
        "INSERT INTO changes (table_name, row_id, sequence) VALUES ('item', ?, ?)",
        row.id,
        sequence,
      );
    }
    sql.exec(
      "UPDATE meta SET state = ?, epoch = ?, sequence = ?, wiping = ?",
      extra.state ?? "ready",
      EPOCH,
      sequence,
      extra.wiping ?? 0,
    );
  });
}

/** Every household table and `meta`, so a test can say "nothing at all changed". */
function dump() {
  return inHousehold(theHousehold(), (sql) => {
    const all: Record<string, unknown[]> = {};
    for (const [table, order] of [
      ["items", "id"],
      ["item_keys", "key"],
      ["pointers", "id"],
      ["adds", "id"],
      ["purchases", "id"],
      ["op_log", "op_id"],
      ["changes", "table_name, row_id"],
      ["meta", "id"],
    ] as const) {
      all[table] = sql.exec(`SELECT * FROM ${table} ORDER BY ${order}`).toArray();
    }
    return all;
  });
}

const ITEMS = () => [
  stored("i-a", "Kiwis"),
  stored("i-b", "Milk", ["quiche"]),
  stored("i-c", "Eggs"),
  stored("i-d", "Pierogis"),
];

const rekey = () => adminJson<{ checked: number; changed: number }>("/rekey");

describe("rekey", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("check reports every item whose key is not the key of its name, by ID only", async () => {
    await plant(ITEMS());
    // "quiche" is an extra key, not an own key, so it is not what the check names.
    expect(await runCheckIds()).toEqual({ "item-key-not-from-name": ["i-a", "i-d"] });
    expect(await runCheck()).toEqual({ "item-key-not-from-name": 2 });
  });

  test("returns the counts, rewrites keys and the key index, and keeps names and IDs", async () => {
    await plant(ITEMS());
    expect(await rekey()).toEqual({ checked: 4, changed: 3 });
    const { items } = await exportRows();
    expect(items.map((row) => [row.id, row.name, row.key, row.extraKeys])).toEqual([
      ["i-a", "Kiwis", "kiwy", []],
      ["i-b", "Milk", "milk", ["quich"]],
      ["i-c", "Eggs", "egg", []],
      ["i-d", "Pierogis", "pierogy", []],
    ]);
    const index = await inHousehold(theHousehold(), (sql) =>
      sql
        .exec<{ key: string; item_id: string }>("SELECT key, item_id FROM item_keys ORDER BY key")
        .toArray(),
    );
    expect(index).toEqual([
      { key: "egg", item_id: "i-c" },
      { key: "kiwy", item_id: "i-a" },
      { key: "milk", item_id: "i-b" },
      { key: "pierogy", item_id: "i-d" },
      { key: "quich", item_id: "i-b" },
    ]);
  });

  test("records each changed item again under a new sequence number, and a phone pulls exactly those", async () => {
    await plant(ITEMS());
    await rekey();
    const changes = await inHousehold(theHousehold(), (sql) =>
      sql
        .exec<{ row_id: string; sequence: number }>(
          "SELECT row_id, sequence FROM changes ORDER BY sequence",
        )
        .toArray(),
    );
    // i-c did not change and keeps its old number; the others moved to 5, 6, 7 in ID order.
    expect(changes).toEqual([
      { row_id: "i-c", sequence: 3 },
      { row_id: "i-a", sequence: 5 },
      { row_id: "i-b", sequence: 6 },
      { row_id: "i-d", sequence: 7 },
    ]);
    const sequence = await inHousehold(
      theHousehold(),
      (sql) => sql.exec<{ n: number }>("SELECT sequence AS n FROM meta").one().n,
    );
    expect(sequence).toBe(7);

    // A phone that had everything up to the old head (4) receives only the changed rows.
    const response = (await theHousehold().sync(
      syncRequest(EPOCH, { cursor: 4 }),
      NOW,
      100,
    )) as SyncOk;
    expect(response.kind).toBe("ok");
    expect(response.rows.map((wire) => [wire.table, (wire.row as ItemRow).id])).toEqual([
      ["item", "i-a"],
      ["item", "i-b"],
      ["item", "i-d"],
    ]);
    expect(response.rows.map((wire) => (wire.row as ItemRow).key)).toEqual([
      "kiwy",
      "milk",
      "pierogy",
    ]);
    expect(response.cursor).toBe(7);
    expect(response.epoch).toBe(EPOCH);
  });

  test("leaves the check clean, and a second run changes nothing and adds no change entries", async () => {
    await plant(ITEMS());
    await rekey();
    expect(await runCheck()).toEqual({});
    const after = await dump();
    expect(await rekey()).toEqual({ checked: 4, changed: 0 });
    expect(await dump()).toEqual(after);
  });

  test("an empty household has nothing to change", async () => {
    await plant([]);
    expect(await rekey()).toEqual({ checked: 0, changed: 0 });
  });

  test("a collision changes nothing at all, names the items by ID, and carries no name or key", async () => {
    await plant([stored("i-k1", "Kiwi"), stored("i-k2", "Kiwis"), ...ITEMS().slice(1, 3)]);
    const before = await dump();
    const res = await admin("/rekey");
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ error: "collision", items: ["i-k1", "i-k2"] });
    expect(JSON.stringify(body)).not.toMatch(/kiwi/i);
    expect(await dump()).toEqual(before);
  });

  test("a collision between an own key and another item's extra key changes nothing", async () => {
    await plant([stored("i-a", "Kiwis"), stored("i-b", "Milk", ["kiwi"])]);
    const before = await dump();
    const res = await admin("/rekey");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "collision", items: ["i-a", "i-b"] });
    expect(await dump()).toEqual(before);
  });

  test("a name with no key changes nothing and is refused as empty_key", async () => {
    await plant([stored("i-a", "Kiwis"), { ...stored("i-z", "Milk"), name: "?!" }]);
    const before = await dump();
    const res = await admin("/rekey");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "empty_key", items: ["i-z"] });
    expect(await dump()).toEqual(before);
  });

  test("an error part-way through the writes rolls every table back", async () => {
    await plant(ITEMS());
    const before = await dump();
    const result = await runInDurableObject(theHousehold(), (instance) => {
      let writes = 0;
      // Fail the second change-index write, after the first item and its index entries are written.
      instance.store.onStatement = (report) => {
        if (report.query.startsWith("INSERT INTO changes") && ++writes === 2) {
          throw new Error("disk full");
        }
      };
      vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        return instance.adminRekey();
      } finally {
        instance.store.onStatement = undefined;
      }
    });
    expect(result).toEqual({ ok: false, error: "internal" });
    expect(await dump()).toEqual(before);
    // The failure was transient: the same call now works.
    expect(await rekey()).toEqual({ checked: 4, changed: 3 });
  });

  test("is refused unless the household is ready, and changes nothing", async () => {
    for (const state of ["importing", "empty"]) {
      await plant(ITEMS(), { state });
      const before = await dump();
      const res = await admin("/rekey");
      expect(res.status, state).toBe(409);
      expect(await res.json(), state).toEqual({ error: "not_ready" });
      expect(await dump(), state).toEqual(before);
    }
  });

  test("is refused while a wipe is unfinished", async () => {
    await plant(ITEMS(), { wiping: 1 });
    const before = await dump();
    const res = await admin("/rekey");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "wipe_incomplete" });
    expect(await dump()).toEqual(before);
  });

  test("needs the admin token, like every other admin route", async () => {
    await plant(ITEMS());
    const before = await dump();
    const wrong = await admin("/rekey", {}, { token: "not-the-token-not-the-token-not-the-token" });
    expect(wrong.status).toBe(401);
    const none = await call("/api/admin/rekey", {
      body: {},
      origin: null,
      env: { ADMIN_TOKEN: TOKEN },
    });
    expect(none.status).toBe(401);
    const get = await call("/api/admin/rekey", {
      method: "GET",
      headers: { authorization: `Bearer ${TOKEN}` },
      env: { ADMIN_TOKEN: TOKEN },
    });
    expect(get.status).toBe(404);
    const unset = await call("/api/admin/rekey", {
      body: {},
      origin: null,
      headers: { authorization: `Bearer ${TOKEN}` },
      env: { ADMIN_TOKEN: "" },
    });
    expect(unset.status).toBe(404);
    expect(await dump()).toEqual(before);
  });

  test("logs counts or the kind of refusal, never a name or a key", async () => {
    await plant(ITEMS());
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    await rekey();
    await plant([stored("i-k1", "Kiwi"), stored("i-k2", "Kiwis")]);
    await admin("/rekey");
    const mine = lines.filter((line) => line.includes("rekey"));
    expect(mine.length).toBeGreaterThanOrEqual(3);
    expect(
      mine.some((line) => line.includes('"event":"admin.rekey","checked":4,"changed":3')),
    ).toBe(true);
    expect(mine.some((line) => line.includes('"event":"admin.rekey","error":"collision"'))).toBe(
      true,
    );
    for (const line of lines) expect(line).not.toMatch(/kiwi|pierogi|quiche/i);
  });
});

describe("a typed name between the upgrade and the rekey", () => {
  test("makes a second item, which rekey then reports as a collision until the two are combined", async () => {
    await plant([stored("i-a", "Kiwis")]);
    const stub = theHousehold();
    // A phone on the new rules types "Kiwi". The server keys it "kiwy"; the stored item is still
    // under "kiwis", so nothing owns "kiwy" yet and a second item is made.
    const typed = op.addTyped("device-a", NOW, "add-1", "i-new", "Kiwi");
    const first = (await stub.sync(
      syncRequest(EPOCH, { cursor: 1, operations: [typed] }),
      NOW,
      100,
    )) as SyncOk;
    expect(first.outcomes[0]?.status).toBe("applied");
    expect((await exportRows()).items.map((row) => row.id)).toEqual(["i-a", "i-new"]);

    const res = await admin("/rekey");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "collision", items: ["i-a", "i-new"] });

    // The person combines them in the app; then rekey goes through.
    const combine = op.combine("device-a", NOW + 1, "i-a", "i-new");
    await stub.sync(syncRequest(EPOCH, { cursor: 2, operations: [combine] }), NOW + 1, 100);
    // The survivor still lists the old extra key "kiwis", which is now its own key, so it is dropped.
    expect(await rekey()).toEqual({ checked: 1, changed: 1 });
    expect((await exportRows()).items.map((row) => [row.id, row.key, row.extraKeys])).toEqual([
      ["i-new", "kiwy", []],
    ]);
    expect(await runCheck()).toEqual({});
  });

  test("after the rekey the same typed name goes to the existing item", async () => {
    await plant([stored("i-a", "Kiwis")]);
    await rekey();
    const typed = op.addTyped("device-a", NOW, "add-1", "i-new", "Kiwi");
    const response = (await theHousehold().sync(
      syncRequest(EPOCH, { cursor: 2, operations: [typed] }),
      NOW,
      100,
    )) as SyncOk;
    expect(response.rows.some((wire) => wire.table === "pointer")).toBe(true);
    expect((await exportRows()).items.map((row) => row.id)).toEqual(["i-a"]);
  });
});

describe("keys that move between items inside one rekey", () => {
  const index = () =>
    inHousehold(theHousehold(), (sql) =>
      sql
        .exec<{ key: string; item_id: string }>("SELECT key, item_id FROM item_keys ORDER BY key")
        .toArray()
        .map((row) => [row.key, row.item_id]),
    );

  // Under the real rules a key one item gives up cannot be the key another item takes: a new key is
  // always its own key, so an old key that is a new key stays put and the two items would collide.
  // These rows are therefore planted directly, as a deployment with stale keys could leave them.
  for (const [first, second] of [
    ["i-1", "i-2"],
    ["i-2", "i-1"],
  ] as const) {
    test(`an item takes the key another item holds as its old own key (${first} is item A)`, async () => {
      // A is "Eggs", stored under a stale key; its new key "egg" is the old own key of B.
      // B is "Quiche", whose new key "quich" is a different key, so B lets "egg" go.
      const a = { ...stored(first, "Eggs"), key: "stale-a" };
      const b = { ...stored(second, "Quiche"), key: "egg" };
      await plant([a, b].sort((x, y) => (x.id < y.id ? -1 : 1)));
      expect(await rekey()).toEqual({ checked: 2, changed: 2 });
      expect(await index()).toEqual([
        ["egg", first],
        ["quich", second],
      ]);
      expect(await runCheck()).toEqual({});
    });

    test(`an extra key can never be handed over by a run: the same key on both items is a collision (${first} is item A)`, async () => {
      // An extra key is already a key of the rules, so it re-keys to itself. If another item's new
      // key is that same string, both items claim it and the run is refused with nothing moved.
      const a = { ...stored(first, "Eggs"), key: "stale-a" };
      const b = { ...stored(second, "Milk"), extraKeys: ["egg"] };
      await plant([a, b].sort((x, y) => (x.id < y.id ? -1 : 1)));
      const before = await dump();
      const res = await admin("/rekey");
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "collision", items: ["i-1", "i-2"] });
      expect(await dump()).toEqual(before);
    });
  }

  for (const order of [
    ["a", "b"],
    ["b", "a"],
  ] as const) {
    test(`at the store: A takes a key from B's extra keys and B drops it, put in the order ${order.join(" then ")}`, async () => {
      // The one hand-over of an extra key the real rules allow only when the dropped key is also
      // gone from B, so it is exercised on the store, in both orders rekeyAll could write them.
      await plant([stored("a", "Eggs", []), { ...stored("b", "Milk"), extraKeys: ["shared"] }]);
      const result = await runInDurableObject(theHousehold(), (instance) => {
        const next = {
          a: { ...stored("a", "Eggs"), key: "shared" },
          b: { ...stored("b", "Milk"), extraKeys: [] },
        };
        for (const id of order) instance.store.putItem(next[id]);
        return true;
      });
      expect(result).toBe(true);
      expect(await index()).toEqual([
        ["milk", "b"],
        ["shared", "a"],
      ]);
    });
  }
});
