// Code-review fixes in the store: transactions that see their own writes, names with nothing in
// them, and the clock a second tab shares.
import { describe, expect, it } from "vitest";
import { openDisk, StoreError } from "../../src/data/db.ts";
import { dbName, flakyDisk, gatedDisk, openStore } from "./helpers.ts";

describe("a transaction sees its own writes (F2)", () => {
  it("a new item added by text can be added again, with a note, in the same transaction", async () => {
    const store = await openStore(dbName());
    store.getView(); // a screen has read the view before the paste sheet's confirm
    store.transaction(() => {
      const first = store.addText("1 onion");
      if (first.kind !== "added") throw new Error("not added");
      expect(first.isNew).toBe(true);
      store.addItem(first.itemId, { note: "2" });
    });
    expect(store.getQueue()).toHaveLength(2);
    expect(store.getList().map((l) => [l.name, l.note])).toEqual([["onion", "1; 2"]]);
  });

  it("a second line for the same new name resolves to the item the first line made", async () => {
    const store = await openStore(dbName());
    store.getView();
    store.transaction(() => {
      store.addText("flour");
      store.addText("2 cups flour");
    });
    expect(store.getList()).toHaveLength(1);
    expect(store.getView().store.listItems()).toHaveLength(1);
  });

  it("the cached view is rebuilt after the transaction, not left from before it", async () => {
    const store = await openStore(dbName());
    store.getView();
    store.transaction(() => {
      store.addText("milk");
      store.getView();
    });
    await store.whenPersisted();
    expect(store.getList().map((l) => l.name)).toEqual(["milk"]);
  });
});

describe("a name with no letters or digits (F18)", () => {
  it("renameItem refuses it and queues nothing", async () => {
    const store = await openStore(dbName());
    const added = store.addText("milk");
    if (added.kind !== "added") throw new Error("not added");
    await store.whenPersisted();
    expect(() => store.renameItem(added.itemId, "!!!")).toThrow(StoreError);
    expect(store.getQueue()).toHaveLength(1);
  });

  it("addText and replaceLineItem answer 'empty' for such text", async () => {
    const store = await openStore(dbName());
    expect(store.addText("!!!").kind).toBe("empty");
    store.addText("milk");
    const line = store.getList()[0];
    if (line?.kind !== "open") throw new Error("no line");
    expect(store.replaceLineItem(line, "...").kind).toBe("empty");
    expect(store.getQueue()).toHaveLength(1);
  });
});

describe("a second tab on the same database (F6)", () => {
  /** The clock exactly as stored (a store would also raise it to the queue's newest stamp). */
  const clockOnDisk = async (name: string) => {
    const disk = await openDisk(name, {
      onVersionChange: () => undefined,
      onClose: () => undefined,
    });
    const { meta } = await disk.readAll();
    disk.close();
    return meta.clock as { ms: number; counter: number };
  };
  const stampOf = (store: Awaited<ReturnType<typeof openStore>>) =>
    (store.getQueue().at(-1) as { stamp: string }).stamp;

  it("a commit never writes a clock lower than the one already on disk", async () => {
    const name = dbName();
    const a = await openStore(name);
    const b = await openStore(name); // never reloads: its memory is behind
    for (const word of ["milk", "eggs", "bread"]) a.addText(word);
    await a.whenPersisted();
    const high = a.getClock();
    expect(high.counter).toBeGreaterThan(0);
    b.addText("rice");
    await b.whenPersisted();
    const onDisk = await clockOnDisk(name);
    expect(onDisk.ms * 1000 + onDisk.counter).toBeGreaterThanOrEqual(high.ms * 1000 + high.counter);
  });

  it("after a reload the next stamp is strictly greater than every stamp the other tab made", async () => {
    const name = dbName();
    const a = await openStore(name);
    const b = await openStore(name);
    for (const word of ["milk", "eggs", "bread"]) a.addText(word);
    await a.whenPersisted();
    const last = stampOf(a);
    await b.reloadFromDisk();
    expect(b.getQueue()).toHaveLength(3);
    b.addText("rice");
    expect(stampOf(b) > last).toBe(true);
  });

  it("a clock held only in memory is not lost by a reload", async () => {
    const name = dbName();
    const store = await openStore(name);
    store.transaction(() => store.setClock({ ms: 9_000_000_000_000, counter: 4 }));
    await store.reloadFromDisk();
    expect(store.getClock()).toEqual({ ms: 9_000_000_000_000, counter: 4 });
  });
});

describe("a clock-only change is not written (F11)", () => {
  it("makes no commit, no emit and no version bump; the next real write carries it", async () => {
    const disk = flakyDisk();
    const name = dbName();
    const store = await openStore(name, { openDisk: disk.open });
    store.addText("milk");
    await store.whenPersisted();
    const commits = disk.commits.length;
    let emits = 0;
    store.subscribe(() => {
      emits += 1;
    });
    const before = store.getSnapshot();
    store.transaction(() => store.setClock({ ms: 9_000_000_000_000, counter: 0 }));
    await store.whenPersisted();
    expect(disk.commits).toHaveLength(commits);
    expect(emits).toBe(0);
    expect(store.getSnapshot()).toBe(before);
    expect(store.getClock().ms).toBe(9_000_000_000_000);

    store.addText("eggs");
    await store.whenPersisted();
    const last = disk.commits.at(-1) ?? [];
    expect(last.some((w) => w.kind === "meta" && w.key === "clock")).toBe(true);
    await store.close();
    const reopened = await openStore(name);
    expect(reopened.getClock().ms).toBeGreaterThanOrEqual(9_000_000_000_000);
  });

  it("a stamp is never issued twice, even if the clock on disk lags the queue", async () => {
    const name = dbName();
    const a = await openStore(name);
    a.addText("milk");
    a.addText("eggs");
    await a.whenPersisted();
    const stamps = a.getQueue().map((op) => op.stamp);
    await a.close();
    const b = await openStore(name);
    b.addText("rice");
    expect(stamps).not.toContain(b.getQueue().at(-1)?.stamp);
  });
});

describe("what reloading and destroying wait for", () => {
  it("reloadFromDisk never replaces memory while this tab's own commits are pending", async () => {
    const gate = gatedDisk();
    const store = await openStore(dbName(), { openDisk: gate.open });
    gate.holding = true;
    store.addText("milk");
    let done = false;
    const reloading = store.reloadFromDisk().then(() => {
      done = true;
    });
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toBe(false);
    expect(store.getQueue()).toHaveLength(1); // memory still has what disk does not yet
    gate.holding = false;
    gate.releaseOne();
    await reloading;
    expect(store.getQueue()).toHaveLength(1);
    expect(store.getList().map((l) => l.name)).toEqual(["milk"]);
  });

  it("destroy() waits for pending commits, then deletes", async () => {
    const gate = gatedDisk();
    const name = dbName();
    const store = await openStore(name, { openDisk: gate.open });
    gate.holding = true;
    store.addText("milk");
    let done = false;
    const destroying = store.destroy().then(() => {
      done = true;
    });
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toBe(false);
    gate.holding = false;
    gate.releaseOne();
    await destroying;
    expect(done).toBe(true);
    const fresh = await openStore(name);
    expect(fresh.getQueue()).toHaveLength(0);
  });
});
