import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRequest } from "../../shared/client-merge.ts";
import { formatStamp } from "../../shared/clock.ts";
import { FIRST_HOUSEHOLD_ID } from "../../shared/household-rules.ts";
import type { Op } from "../../shared/ops.ts";
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";
import { openDisk, SCHEMA_VERSION, StoreError } from "../../src/data/db.ts";
import { requestPersistence } from "../../src/data/device.ts";
import { LocalStore } from "../../src/data/store.ts";
import { addRow, dbName, dump, flakyDisk, itemRow, openStore, START } from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const handlers = { onVersionChange: () => undefined, onClose: () => undefined };

function rawOpen(name: string, version?: number, onUpgrade?: (db: IDBDatabase) => void) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => onUpgrade?.(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function databaseNames(): Promise<string[]> {
  return (await indexedDB.databases()).map((db) => db.name ?? "");
}

describe("opening", () => {
  it("creates the schema, a device ID and starts in the loading phase (not an empty list)", async () => {
    const name = dbName();
    const store = await openStore(name);
    expect(store.phase).toBe("loading");
    expect(store.getSnapshot().initialised).toBe(false);
    expect(store.getDeviceId()).toMatch(/^[0-9a-f-]{36}$/);
    const db = await rawOpen(name);
    expect([...db.objectStoreNames].sort()).toEqual(
      ["adds", "items", "marks", "meta", "pointers", "purchases", "queue", "stores"].sort(),
    );
    expect(db.version).toBe(SCHEMA_VERSION);
    db.close();
  });

  it("keeps the same device ID across a close and reopen", async () => {
    const name = dbName();
    const first = await openStore(name);
    const id = first.getDeviceId();
    await first.close();
    const second = await openStore(name);
    expect(second.getDeviceId()).toBe(id);
  });

  it("two stores opening a new database at once end up with one device ID", async () => {
    const name = dbName();
    const [a, b] = await Promise.all([openStore(name), openStore(name)]);
    expect(a.getDeviceId()).toBe(b.getDeviceId());
  });

  it("a database newer than the code is an error state; nothing is read, written or deleted", async () => {
    const name = dbName();
    const db = await rawOpen(name, 99, (d) => {
      d.createObjectStore("future", { keyPath: "id" }).put({ id: "x", v: 1 });
    });
    db.close();
    const del = vi.spyOn(indexedDB, "deleteDatabase");
    const store = await openStore(name);
    expect(store.phase).toBe("error");
    expect(store.getSnapshot().error?.code).toBe("newer-schema");
    expect(() => store.addItem("nothing")).toThrow(StoreError);
    expect(del).not.toHaveBeenCalled();
    const after = await rawOpen(name);
    expect(after.version).toBe(99);
    expect([...after.objectStoreNames]).toEqual(["future"]);
    const stored = await new Promise((resolve) => {
      const req = after.transaction("future").objectStore("future").get("x");
      req.onsuccess = () => resolve(req.result);
    });
    expect(stored).toEqual({ id: "x", v: 1 });
    after.close();
  });

  it("a stored schemaVersion newer than the code is also refused, and the data is left alone", async () => {
    const name = dbName();
    const disk = await openDisk(name, handlers);
    await disk.commit([
      { kind: "meta", key: "schemaVersion", value: SCHEMA_VERSION + 1 },
      { kind: "put", store: "items", value: itemRow("i1", "Milk") },
    ]);
    disk.close();
    const store = await openStore(name);
    expect(store.getSnapshot().error?.code).toBe("newer-schema");
    const again = await openDisk(name, handlers);
    expect((await again.readAll()).items).toHaveLength(1);
    again.close();
  });

  it("a stored schemaVersion equal to the code's opens, and a new database stores it", async () => {
    const name = dbName();
    const disk = await openDisk(name, handlers);
    expect((await disk.readAll()).meta.schemaVersion).toBe(SCHEMA_VERSION);
    await disk.commit([{ kind: "meta", key: "schemaVersion", value: SCHEMA_VERSION }]);
    disk.close();
    const store = await openStore(name);
    expect(store.getSnapshot().error).toBeNull();
    expect(store.phase).toBe("loading");
  });

  it("a failure to open is an error state and deletes nothing", async () => {
    const name = dbName();
    const seeded = await openStore(name);
    seeded.addText("rice");
    await seeded.close();
    const del = vi.spyOn(indexedDB, "deleteDatabase");
    const failing = new LocalStore({
      name,
      openDisk: () => Promise.reject(new Error("blocked by the browser")),
    });
    expect(await failing.open()).toBe("error");
    expect(failing.getSnapshot().error?.code).toBe("open-failed");
    expect(() => failing.addText("beans")).toThrow(StoreError);
    expect(del).not.toHaveBeenCalled();
    expect(await databaseNames()).toContain(name);
    expect(dump(await openStore(name)).queue).toHaveLength(1);
  });

  it("open() can be retried after an error and then works", async () => {
    const name = dbName();
    let fail = true;
    const store = new LocalStore({
      name,
      openDisk: (n, h) => (fail ? Promise.reject(new Error("no")) : openDisk(n, h)),
    });
    expect(await store.open()).toBe("error");
    fail = false;
    expect(await store.open()).toBe("loading");
    expect(store.addText("rice").kind).toBe("added");
  });

  it("actions before the store is open throw a typed error and write nothing", () => {
    const store = new LocalStore({ name: dbName() });
    expect(store.phase).toBe("opening");
    expect(() => store.addText("rice")).toThrow(StoreError);
    expect(() => store.setCursor(3)).toThrow(StoreError);
    expect(store.getCursor()).toBe(0);
  });
});

describe("another tab", () => {
  it("closes the connection on a version-change request (a delete), and the store reopens", async () => {
    const name = dbName();
    const store = await openStore(name);
    store.addText("rice");
    await store.whenPersisted();
    const seen: string[] = [];
    store.subscribe(() => seen.push(store.phase));
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve(); // only succeeds once our connection closed
      req.onerror = () => reject(req.error);
    });
    expect(store.getSnapshot().error?.code).toBe("closed");
    expect(seen).toContain("error");
    expect(() => store.addText("beans")).toThrow(StoreError);
    expect(await store.open()).toBe("loading");
    expect(store.getQueue()).toEqual([]);
    expect(store.addText("beans").kind).toBe("added");
  });

  it("closes for an upgrade; reopening the older code finds a newer database and leaves it", async () => {
    const name = dbName();
    const store = await openStore(name);
    store.addText("rice");
    await store.whenPersisted();
    const upgraded = await rawOpen(name, SCHEMA_VERSION + 1, () => undefined); // resolves once we closed
    upgraded.close();
    expect(store.getSnapshot().error?.code).toBe("closed");
    expect(await store.open()).toBe("error");
    expect(store.getSnapshot().error?.code).toBe("newer-schema");
    const check = await rawOpen(name);
    expect(check.version).toBe(SCHEMA_VERSION + 1);
    check.close();
  });

  it("commits accepted before the version change still land", async () => {
    const name = dbName();
    const store = await openStore(name);
    store.addText("rice");
    const other = new Promise<void>((resolve) => {
      const req = indexedDB.open(name, SCHEMA_VERSION + 1);
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
    });
    await other;
    const disk = await rawOpen(name);
    const count = await new Promise<number>((resolve) => {
      const req = disk.transaction("queue").objectStore("queue").count();
      req.onsuccess = () => resolve(req.result);
    });
    disk.close();
    expect(count).toBe(1);
  });

  it("reloadFromDisk picks up what another connection wrote", async () => {
    const name = dbName();
    const a = await openStore(name);
    const b = await openStore(name);
    a.addText("rice");
    await a.whenPersisted();
    expect(b.getQueue()).toHaveLength(0);
    await b.reloadFromDisk();
    expect(b.getQueue()).toHaveLength(1);
    expect(
      b
        .getView()
        .input()
        .items.map((i) => i.name),
    ).toEqual(["rice"]);
  });
});

describe("destroy", () => {
  it("is the only thing that deletes: it removes the database and clears memory", async () => {
    const name = dbName();
    const del = vi.spyOn(indexedDB, "deleteDatabase");
    const store = await openStore(name);
    store.addText("rice");
    await store.whenPersisted();
    expect(del).not.toHaveBeenCalled();
    await store.destroy();
    expect(del).toHaveBeenCalledTimes(1);
    expect(await databaseNames()).not.toContain(name);
    expect(store.getQueue()).toEqual([]);
    expect(store.getDeviceId()).toBe("");
    expect(() => store.addText("beans")).toThrow(StoreError);
    expect(await store.open()).toBe("loading");
    expect(store.getQueue()).toEqual([]);
  });

  it("no other path calls deleteDatabase (errors, failed commits, close, reload)", async () => {
    const del = vi.spyOn(indexedDB, "deleteDatabase");
    const flaky = flakyDisk([1]);
    const name = dbName();
    const store = await openStore(name, { openDisk: flaky.open });
    store.addText("rice");
    await store.whenPersisted().catch(() => undefined);
    await store.open();
    await store.reloadFromDisk();
    await store.close();
    expect(del).not.toHaveBeenCalled();
  });
});

describe("writes", () => {
  it("every commit is one readwrite transaction with strict durability", async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, "transaction");
    const store = await openStore(dbName());
    spy.mockClear();
    store.addText("rice");
    store.addText("beans");
    await store.whenPersisted();
    const writes = spy.mock.calls.filter((call) => call[1] === "readwrite");
    expect(writes).toHaveLength(2);
    for (const call of writes) expect(call[2]).toEqual({ durability: "strict" });
  });

  it("a write the database refuses aborts the whole transaction", async () => {
    const name = dbName();
    const disk = await openDisk(name, handlers);
    await expect(
      disk.commit([
        { kind: "put", store: "items", value: itemRow("i1", "Milk") },
        { kind: "put", store: "adds", value: { noId: true } },
      ]),
    ).rejects.toBeDefined();
    const snapshot = await disk.readAll();
    expect(snapshot.items).toEqual([]);
    expect(snapshot.adds).toEqual([]);
    disk.close();
  });
});

describe("upgrading from version 1 (before stores)", () => {
  /** A database exactly as version 1 left it: the six stores and meta, no `stores`, rows and a queue. */
  async function makeVersionOne(name: string): Promise<{ queued: Op }> {
    const queued: Op = {
      id: "dev-1-op-1",
      deviceId: "dev-1",
      stamp: formatStamp(START, 0, "dev-1"),
      deviceTime: START,
      protocol: 2,
      type: "add",
      addId: "add-2",
      itemId: "item-eggs",
      name: "Eggs",
      note: "",
      urgent: false,
    };
    const db = await rawOpen(name, 1, (d) => {
      for (const [store, keyPath] of [
        ["adds", "id"],
        ["items", "id"],
        ["pointers", "id"],
        ["purchases", "id"],
        ["queue", "key"],
        ["marks", "opId"],
      ] as const) {
        d.createObjectStore(store, { keyPath });
      }
      d.createObjectStore("meta");
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["adds", "items", "queue", "meta"], "readwrite");
      tx.objectStore("items").put(itemRow("item-milk", "Milk"));
      tx.objectStore("adds").put(addRow("add-1", "item-milk"));
      tx.objectStore("queue").put({ key: `${queued.stamp}|000000001|${queued.id}`, op: queued });
      const meta = tx.objectStore("meta");
      meta.put(1, "schemaVersion");
      meta.put("dev-1", "deviceId");
      meta.put("epoch-1", "epoch");
      meta.put(7, "cursor");
      meta.put(true, "initialised");
      meta.put({ ms: START, counter: 1 }, "clock");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return { queued };
  }

  it("keeps every row, the queue, the cursor and the device, and adds an empty stores store", async () => {
    const name = dbName();
    const { queued } = await makeVersionOne(name);
    const store = await openStore(name);
    expect(store.phase).not.toBe("error");
    expect(store.getSnapshot().error).toBeNull();
    expect(store.listItems().map((row) => row.name)).toEqual(["Milk"]);
    expect(store.listAdds().map((row) => row.id)).toEqual(["add-1"]);
    expect(store.listStores()).toEqual([]);
    expect(store.getQueue().map((op) => op.id)).toEqual([queued.id]);
    expect(store.getDeviceId()).toBe("dev-1");
    expect(store.getEpoch()).toBe("epoch-1");
    expect(store.getCursor()).toBe(7);
    // The unsent operation is still replayed into what the phone shows.
    expect(
      store
        .getView()
        .input()
        .items.map((item) => item.name)
        .sort(),
    ).toEqual(["Eggs", "Milk"]);
    // The upgraded phone's next sync carries the queued operation, under the current protocol.
    const request = buildRequest(store, { deviceId: store.getDeviceId() });
    expect(request.operations.map((sent) => sent.id)).toEqual([queued.id]);
    expect(request.protocol).toBe(PROTOCOL_VERSION);
    expect(request.cursor).toBe(7);
    await store.close();

    const db = await rawOpen(name);
    expect(db.version).toBe(SCHEMA_VERSION);
    expect([...db.objectStoreNames].sort()).toEqual(
      ["adds", "items", "marks", "meta", "pointers", "purchases", "queue", "stores"].sort(),
    );
    const version = await new Promise((resolve) => {
      const req = db.transaction("meta").objectStore("meta").get("schemaVersion");
      req.onsuccess = () => resolve(req.result);
    });
    expect(version).toBe(SCHEMA_VERSION);
    db.close();
  });

  it("store rows written after the upgrade are there after a reopen, and the queue is unchanged", async () => {
    const name = dbName();
    await makeVersionOne(name);
    const disk = await openDisk(name, handlers);
    const row = { id: "store-corner", name: "Corner Shop", nameStamp: "s", removedStamp: null };
    await disk.commit([{ kind: "put", store: "stores", value: row }]);
    disk.close();
    const again = await openDisk(name, handlers);
    const snapshot = await again.readAll();
    expect(snapshot.stores).toEqual([row]);
    expect(snapshot.queue).toHaveLength(1);
    expect(snapshot.items).toHaveLength(1);
    again.close();
    const store = await openStore(name);
    expect(store.listStores()).toEqual([row]);
    expect(store.getQueue()).toHaveLength(1);
  });

  it("a store row clears with the rest when the phone starts over", async () => {
    const name = dbName();
    const disk = await openDisk(name, handlers);
    await disk.commit([
      {
        kind: "put",
        store: "stores",
        value: { id: "s1", name: "A", nameStamp: "s", removedStamp: null },
      },
    ]);
    await disk.commit([{ kind: "clear", store: "stores" }]);
    expect((await disk.readAll()).stores).toEqual([]);
    disk.close();
  });
});

describe("upgrading from version 2 (before households)", () => {
  /**
   * A database exactly as version 2 left it (frozen: do not follow the current schema): the seven
   * stores and meta, queue records of `{ key, op }` with no household, and optionally data.
   */
  async function makeVersionTwo(
    name: string,
    held: { epoch?: boolean; queue?: boolean; rows?: boolean },
  ): Promise<{ queued: Op }> {
    const queued: Op = {
      id: "dev-1-op-1",
      deviceId: "dev-1",
      stamp: formatStamp(START, 0, "dev-1"),
      deviceTime: START,
      protocol: 3,
      type: "add",
      addId: "add-2",
      itemId: "item-eggs",
      name: "Eggs",
      note: "",
      urgent: false,
    };
    const db = await rawOpen(name, 2, (d) => {
      for (const [store, keyPath] of [
        ["adds", "id"],
        ["items", "id"],
        ["pointers", "id"],
        ["purchases", "id"],
        ["stores", "id"],
        ["queue", "key"],
        ["marks", "opId"],
      ] as const) {
        d.createObjectStore(store, { keyPath });
      }
      d.createObjectStore("meta");
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["adds", "items", "queue", "meta"], "readwrite");
      if (held.rows === true) {
        tx.objectStore("items").put(itemRow("item-milk", "Milk"));
        tx.objectStore("adds").put(addRow("add-1", "item-milk"));
      }
      if (held.queue === true) {
        tx.objectStore("queue").put({ key: `${queued.stamp}|000000001|${queued.id}`, op: queued });
      }
      const meta = tx.objectStore("meta");
      meta.put(2, "schemaVersion");
      meta.put("dev-1", "deviceId");
      if (held.epoch === true) {
        meta.put("epoch-1", "epoch");
        meta.put(7, "cursor");
        meta.put(true, "initialised");
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return { queued };
  }

  it("a database that holds an epoch and a queue is stamped with the first household, and the queue is sent on the next sync", async () => {
    const name = dbName();
    const { queued } = await makeVersionTwo(name, { epoch: true, queue: true, rows: true });
    const store = await openStore(name);
    expect(store.getSnapshot().error).toBeNull();
    expect(store.getHouseholdId()).toBe(FIRST_HOUSEHOLD_ID);
    expect(store.listItems().map((row) => row.name)).toEqual(["Milk"]);
    expect(store.getEpoch()).toBe("epoch-1");
    expect(store.getQueue().map((op) => op.id)).toEqual([queued.id]);
    const request = buildRequest(store, { deviceId: store.getDeviceId() });
    expect(request.householdId).toBe(FIRST_HOUSEHOLD_ID);
    expect(request.operations.map((sent) => sent.id)).toEqual([queued.id]);
    expect(request.protocol).toBe(PROTOCOL_VERSION);
    expect(request.cursor).toBe(7);
    await store.close();

    const disk = await openDisk(name, handlers);
    const onDisk = await disk.readAll();
    disk.close();
    expect(onDisk.meta.householdId).toBe(FIRST_HOUSEHOLD_ID);
    expect(onDisk.meta.schemaVersion).toBe(3);
    expect(onDisk.queue.map((record) => record.householdId)).toEqual([FIRST_HOUSEHOLD_ID]);
    // The record is otherwise as it was: same key, same operation.
    expect(onDisk.queue[0]?.op).toEqual(queued);
  });

  it("a database with only a queue, or only an epoch, is stamped too", async () => {
    for (const held of [{ queue: true }, { epoch: true }]) {
      const name = dbName();
      await makeVersionTwo(name, held);
      const store = await openStore(name);
      expect(store.getHouseholdId()).toBe(FIRST_HOUSEHOLD_ID);
      await store.close();
    }
  });

  it("an empty database stays unbound, and binds (keeping what it holds) when the household is learned", async () => {
    const name = dbName();
    await makeVersionTwo(name, {});
    const store = await openStore(name);
    expect(store.getHouseholdId()).toBe("");
    expect(buildRequest(store, { deviceId: "d" }).householdId).toBe("");
    store.addText("rice");
    await store.whenPersisted();
    expect(await store.learnHousehold("household-b")).toBe("bound");
    expect(store.getHouseholdId()).toBe("household-b");
    expect(store.getQueue()).toHaveLength(1);
    await store.close();
    const again = await openStore(name);
    expect(again.getHouseholdId()).toBe("household-b");
    expect(again.getQueue()).toHaveLength(1);
  });

  it("a new database is unbound and says so on disk", async () => {
    const name = dbName();
    const disk = await openDisk(name, handlers);
    const snapshot = await disk.readAll();
    disk.close();
    expect(snapshot.meta.householdId).toBeUndefined();
    expect((await openStore(name)).getHouseholdId()).toBe("");
  });

  it("operations made after the upgrade carry the household", async () => {
    const name = dbName();
    await makeVersionTwo(name, { epoch: true, queue: true });
    const store = await openStore(name);
    store.addText("rice");
    await store.whenPersisted();
    await store.close();
    const disk = await openDisk(name, handlers);
    const onDisk = await disk.readAll();
    disk.close();
    expect(onDisk.queue.map((record) => record.householdId)).toEqual([
      FIRST_HOUSEHOLD_ID,
      FIRST_HOUSEHOLD_ID,
    ]);
  });
});

describe("a commit that names a household", () => {
  it("lands when the database still belongs to it, and writes nothing when it does not", async () => {
    const name = dbName();
    const disk = await openDisk(name, handlers);
    await disk.commit([{ kind: "meta", key: "householdId", value: "household-a" }]);
    await disk.commit(
      [{ kind: "put", store: "items", value: itemRow("i1", "Milk") }],
      "household-a",
    );
    await expect(
      disk.commit(
        [
          { kind: "put", store: "items", value: itemRow("i2", "Eggs") },
          { kind: "meta", key: "householdId", value: "household-b" },
        ],
        "household-c",
      ),
    ).rejects.toBeDefined();
    const snapshot = await disk.readAll();
    disk.close();
    expect(snapshot.items.map((row) => row.id)).toEqual(["i1"]);
    expect(snapshot.meta.householdId).toBe("household-a");
  });

  it('an unbound database is "" to the check', async () => {
    const name = dbName();
    const disk = await openDisk(name, handlers);
    await disk.commit([{ kind: "put", store: "items", value: itemRow("i1", "Milk") }], "");
    await expect(
      disk.commit([{ kind: "put", store: "items", value: itemRow("i2", "Eggs") }], "household-a"),
    ).rejects.toBeDefined();
    expect((await disk.readAll()).items.map((row) => row.id)).toEqual(["i1"]);
    disk.close();
  });
});

describe("crash consistency", () => {
  it("disk equals memory after every commit, reloaded from a fresh connection", async () => {
    const name = dbName();
    const store = await openStore(name);
    const step = async () => {
      await store.whenPersisted();
      const fresh = await openStore(name);
      expect(dump(fresh)).toEqual(dump(store));
      await fresh.close();
    };
    store.addText("rice");
    await step();
    store.addText("2 cups beans", { urgent: true });
    await step();
    const line = store.getList()[0];
    if (line?.kind !== "open") throw new Error("expected an open line");
    store.checkLine(line);
    await step();
    store.transaction(() => {
      store.putItem(itemRow("zz", "Tea"));
      store.putAdd(addRow("a-zz", "zz"));
      store.setCursor(4);
    });
    await step();
    store.clearRows();
    await step();
  });

  it("failing the Nth commit leaves disk at the state after the first N-1 transactions", async () => {
    for (const n of [1, 2, 3]) {
      const name = dbName();
      const flaky = flakyDisk([n]);
      const store = await openStore(name, { openDisk: flaky.open });
      store.addText("rice");
      store.addText("beans");
      store.addText("flour");
      await expect(store.whenPersisted()).rejects.toMatchObject({ code: "commit-failed" });
      const fresh = await openStore(name);
      expect(fresh.getQueue()).toHaveLength(n - 1);
      expect(fresh.getQueue().map((op) => (op.type === "add" ? op.name : ""))).toEqual(
        ["rice", "beans", "flour"].slice(0, n - 1),
      );
    }
  });

  it("a failed commit: error phase, memory rolled back to disk, subscribers told, actions refused", async () => {
    const name = dbName();
    const flaky = flakyDisk([2]);
    const store = await openStore(name, { openDisk: flaky.open });
    store.addText("rice");
    await store.whenPersisted();
    const phases: string[] = [];
    store.subscribe(() => phases.push(store.phase));
    const before = store.getView();
    store.addText("beans"); // memory has it now, disk will refuse it
    expect(store.getQueue()).toHaveLength(2);
    await expect(store.whenPersisted()).rejects.toMatchObject({ code: "commit-failed" });
    expect(store.phase).toBe("error");
    expect(store.getSnapshot().error?.code).toBe("commit-failed");
    expect(store.getQueue()).toHaveLength(1);
    expect(store.getView()).not.toBe(before);
    expect(
      store
        .getView()
        .input()
        .items.map((i) => i.name),
    ).toEqual(["rice"]);
    expect(phases).toContain("error");
    expect(phases.length).toBeGreaterThanOrEqual(3);
    const attempts = flaky.attempts();
    expect(() => store.addText("flour")).toThrow(StoreError);
    expect(() => store.setCursor(9)).toThrow(StoreError);
    expect(flaky.attempts()).toBe(attempts);
    expect(dump(await openStore(name))).toEqual(dump(store));
  });

  it("a mergeResponse whose commit never lands leaves disk before the merge, and the same response merges cleanly after reopening", async () => {
    const name = dbName();
    const flaky = flakyDisk();
    const store = await openStore(name, { openDisk: flaky.open });
    store.setEpoch("e1");
    store.addText("rice");
    await store.whenPersisted();
    const before = dump(await openStore(name));

    const { mergeResponse } = await import("../../shared/client-merge.ts");
    const op = store.getQueue()[0];
    if (op === undefined || op.type !== "add") throw new Error("expected an add");
    const response = {
      kind: "ok" as const,
      epoch: "e1",
      baseCursor: 0,
      outcomes: [{ opId: op.id, status: "applied" as const }],
      rows: [
        { table: "item" as const, row: itemRow(op.itemId, "rice") },
        {
          table: "add" as const,
          row: addRow(op.addId, op.itemId, { stamp: op.stamp }),
        },
      ],
      cursor: 2,
      more: false,
      serverStamp: formatStamp(START + 5, 0, "server"),
    };
    flaky.failAt.add(flaky.attempts() + 1); // the crash: this commit never lands
    expect(mergeResponse(store, response).kind).toBe("ok");
    expect(store.getQueue()).toHaveLength(0);
    await expect(store.whenPersisted()).rejects.toBeDefined();
    // memory went back to what disk has
    expect(dump(store)).toEqual(before);

    const reopened = await openStore(name);
    expect(dump(reopened)).toEqual(before); // nothing of the merge landed: atomic
    expect(mergeResponse(reopened, response).kind).toBe("ok");
    await reopened.whenPersisted();
    const final = dump(await openStore(name));
    expect(final.queue).toEqual([]);
    expect(final.cursor).toBe(2);
    expect(final.items.map((i) => i.name)).toEqual(["rice"]);
    expect(final.initialised).toBe(true);
    expect(final.clock.ms).toBeGreaterThanOrEqual(START + 5);
  });

  it("a transaction whose callback throws persists nothing and restores memory exactly", async () => {
    const name = dbName();
    const flaky = flakyDisk();
    const store = await openStore(name, { openDisk: flaky.open });
    store.putItem(itemRow("i1", "Milk"));
    await store.whenPersisted();
    const before = dump(store);
    const commits = flaky.commits.length;
    const view = store.getView();
    expect(() =>
      store.transaction(() => {
        store.putItem(itemRow("i2", "Milk"));
        store.putItem(itemRow("i1", "Oat milk"));
        store.removeItem("i1");
        store.putPointer({ id: "p", target: "i2" });
        store.setCursor(5);
        store.clearRows();
        store.putAdd(addRow("a1", "i2"));
        throw new Error("nope");
      }),
    ).toThrow("nope");
    await store.whenPersisted();
    expect(flaky.commits.length).toBe(commits);
    expect(dump(store)).toEqual(before);
    expect(store.getKeyOwner("milk")).toBe("i1");
    expect(store.getView()).toBe(view);
  });
});

describe("persistence request", () => {
  it("wraps navigator.storage.persist and is false when unavailable or refused", async () => {
    const persist = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("navigator", { storage: { persist } });
    expect(await requestPersistence()).toBe(true);
    persist.mockRejectedValue(new Error("no"));
    expect(await requestPersistence()).toBe(false);
    vi.stubGlobal("navigator", {});
    expect(await requestPersistence()).toBe(false);
    vi.unstubAllGlobals();
  });
});
