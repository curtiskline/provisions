// What a screen shows must already be on disk. IndexedDB queues a write behind the ones before it,
// and a page torn down (a reload, the app closed) loses every write that has not finished; so a
// change shown a moment before it lands can be shown and then gone after the reload: a check that
// comes back open, with "1 change waiting" for the add that did land.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Disk, type OpenDisk, openDisk } from "../../src/data/db.ts";
import { LocalStore } from "../../src/data/store.ts";
import { addRowButton, announced, searchInput } from "./add-helpers.tsx";
import { cleanupMounted, click, makeApp, renderApp, settle, text, type } from "./app-helpers.tsx";
import { dbName, registerHold, testClock } from "./helpers.ts";
import { lineOf, opsOf, rowButton, rowNames, tap } from "./list-helpers.tsx";

/** The real disk, except that commits can be held back (a slow disk, a write queued behind one). */
function slowDisk() {
  let held: Array<() => void> | null = null;
  const control = {
    open: (async (name, handlers) => {
      const disk = await openDisk(name, handlers);
      return {
        ...disk,
        commit: async (writes) => {
          if (held !== null) await new Promise<void>((resolve) => held?.push(resolve));
          await disk.commit(writes);
        },
      } satisfies Disk;
    }) as OpenDisk,
    /** From now on commits wait. */
    hold: () => {
      held = [];
    },
    /** Let the waiting commits (and later ones) through. */
    release: () => {
      const waiting = held ?? [];
      held = null;
      for (const resolve of waiting) resolve();
    },
  };
  registerHold(() => held !== null);
  return control;
}

/** A closed store with a first pull done and a "Milk" line that is on disk. */
async function seeded(disk: ReturnType<typeof slowDisk>, name = dbName()): Promise<LocalStore> {
  const store = new LocalStore({ name, clock: testClock(), openDisk: disk.open });
  await store.open();
  store.transaction(() => store.setInitialised(true));
  store.addText("Milk");
  await store.whenPersisted();
  await store.close();
  return store;
}

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(cleanupMounted);

describe("the store publishes a change when it is on disk", () => {
  const actions: Array<[string, (store: LocalStore) => void]> = [
    ["an add", (s) => void s.addText("Eggs")],
    ["a check", (s) => void s.checkLine(lineOf(s, "Milk") as never)],
    ["an edit", (s) => void s.editLine(lineOf(s, "Milk") as never, { note: "2 litres" })],
    ["a remove", (s) => void s.removeLine(lineOf(s, "Milk") as never)],
  ];

  for (const [name, act] of actions) {
    it(`${name}: the snapshot screens read moves only once the commit has landed`, async () => {
      const disk = slowDisk();
      const name = dbName();
      const store = await seeded(disk, name);
      await store.open();
      const before = store.getSnapshot().dataVersion;

      disk.hold();
      act(store);
      // In memory at once (the next action sees it), but not published.
      expect(store.getSnapshot().dataVersion).toBe(before);

      // A reload now (a new store on the same database) would not have it.
      const reloaded = new LocalStore({ name, clock: testClock() });
      await reloaded.open();
      expect(reloaded.getQueue().length).toBe(1);
      await reloaded.close();

      disk.release();
      await store.whenPersisted();
      expect(store.getSnapshot().dataVersion).toBeGreaterThan(before);
    });
  }

  it("an un-check too", async () => {
    const disk = slowDisk();
    const store = new LocalStore({ name: dbName(), clock: testClock(), openDisk: disk.open });
    await store.open();
    store.transaction(() => store.setInitialised(true));
    store.addText("Milk");
    store.checkLine(lineOf(store, "Milk") as never);
    await store.whenPersisted();
    const before = store.getSnapshot().dataVersion;
    disk.hold();
    store.uncheckLine(lineOf(store, "Milk") as never);
    expect(store.getSnapshot().dataVersion).toBe(before);
    disk.release();
    await store.whenPersisted();
    expect(store.getSnapshot().dataVersion).toBeGreaterThan(before);
  });
});

const queued = (store: LocalStore) => store.getQueue().length;

describe("the screens show a change when it is on disk", () => {
  it("a tapped check shows in Checked only after its commit landed", async () => {
    const disk = slowDisk();
    const app = makeApp({ store: await seeded(disk) });
    const m = await renderApp(app);
    expect(rowNames(m.el)).toEqual(["Milk"]);

    disk.hold();
    await tap(rowButton(m.el, "Milk"));
    // The check is queued in memory, but a reload now would lose it: the screen keeps it open.
    expect(opsOf(app.store, "check")).toHaveLength(1);
    expect(text(m.el)).not.toContain("Checked");

    disk.release();
    await settle();
    expect(text(m.el)).toContain("Checked");
  });

  it("'Added' is said only after the add is on disk", async () => {
    history.replaceState(null, "", "/add");
    const disk = slowDisk();
    const store = new LocalStore({ name: dbName(), clock: testClock(), openDisk: disk.open });
    await store.open();
    store.transaction(() => store.setInitialised(true));
    await store.whenPersisted();
    await store.close();
    const app = makeApp({ store });
    const m = await renderApp(app);

    disk.hold();
    await type(searchInput(m.el), "cheddar");
    await click(addRowButton(m.el));
    expect(queued(app.store)).toBe(1);
    expect(announced(m.el)).not.toContain("Added cheddar");
    disk.release();
    await settle();
    expect(announced(m.el)).toContain("Added cheddar");
  });
});
