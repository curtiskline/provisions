// Settings → Stores, and the wording of store changes the server did not apply.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mark } from "../../shared/client-merge.ts";
import type { Op, StoreAddOp, StoreRemoveOp, StoreRenameOp } from "../../shared/ops.ts";
import type { LocalStore } from "../../src/data/store.ts";
import { button, cleanupMounted, click, text, type } from "./app-helpers.tsx";
import { opsOf, renderList, rowNames } from "./list-helpers.tsx";

const DRUGSTORE = "builtin-drugstore";
const TARGET = "builtin-target";

beforeEach(() => {
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

function threeStores(s: LocalStore) {
  s.addText("Milk");
  s.addText("Aspirin", { storeId: DRUGSTORE });
  s.addText("Paper towels", { storeId: TARGET });
}

const settings = (root: ParentNode) =>
  root.querySelector("dialog[aria-label='Settings']") as HTMLElement;

async function openStores(m: { el: HTMLElement }) {
  await click(button(m.el, /^Settings/));
  const dialog = settings(m.el);
  await click(button(dialog, /^Stores: \d+$/));
  return dialog;
}

/** The store rows shown: name and whether it is marked Default. */
const storeRows = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll("ul li")].map((li) => li.querySelector("p")?.textContent ?? "");

describe("Settings → Stores", () => {
  it("lists the stores, default first and marked, and the default has no Remove", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    expect(storeRows(dialog)).toEqual(["Grocery Store", "Drugstore", "Target"]);
    expect(text(dialog)).toContain("Default");
    expect(button(dialog, "Rename Grocery Store")).not.toBeNull();
    expect(button(dialog, "Remove Grocery Store")).toBeNull();
    expect(button(dialog, "Remove Drugstore")).not.toBeNull();
  });

  it("adds a store", async () => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await type(dialog.querySelector("form input"), "  Hardware ");
    await click(button(dialog, "Add store"));
    const [op] = opsOf(store, "store-add") as StoreAddOp[];
    expect(op).toMatchObject({ name: "Hardware" });
    expect(storeRows(dialog)).toEqual(["Grocery Store", "Drugstore", "Hardware", "Target"]);
    expect((dialog.querySelector("form input") as HTMLInputElement).value).toBe("");
  });

  it("renames a store, the default one included", async () => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Grocery Store"));
    await type(dialog.querySelector("form input"), "Supermarket");
    await click(button(dialog, "Save"));
    const [op] = opsOf(store, "store-rename") as StoreRenameOp[];
    expect(op).toMatchObject({ storeId: "builtin-grocery", name: "Supermarket" });
    expect(storeRows(dialog)).toEqual(["Supermarket", "Drugstore", "Target"]);
  });

  it("renaming to the same name queues nothing; a different case is a rename", async () => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    await click(button(dialog, "Save"));
    expect(opsOf(store, "store-rename")).toHaveLength(0);
    await click(button(dialog, "Rename Target"));
    await type(dialog.querySelector("form input"), "TARGET");
    await click(button(dialog, "Save"));
    expect(opsOf(store, "store-rename")).toHaveLength(1);
  });

  it("asks once before removing, then the lines are under the default store at once", async () => {
    const { m, store } = await renderList(threeStores);
    expect(m.el.querySelectorAll("main section h2")).toHaveLength(3);
    const dialog = await openStores(m);
    await click(button(dialog, "Remove Drugstore"));
    const ask = dialog.querySelector("[role=alert]") as HTMLElement;
    expect(ask.textContent).toContain("Remove Drugstore? Its items move to Grocery Store.");
    expect(opsOf(store, "store-remove")).toHaveLength(0);
    await click(button(ask, "Remove"));
    const [op] = opsOf(store, "store-remove") as StoreRemoveOp[];
    expect(op).toMatchObject({ storeId: DRUGSTORE });
    expect(storeRows(dialog)).toEqual(["Grocery Store", "Target"]);
    // Offline too: nothing was sent, and the list behind the sheet already shows Aspirin there.
    const titles = [...m.el.querySelectorAll("main section h2")].map((h) => h.textContent);
    expect(titles).toEqual(["Grocery Store", "Target"]);
    expect(rowNames(m.el)).toEqual(["Milk", "Aspirin", "Paper towels"]);
  });

  it("names the default store's current name in the question", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Grocery Store"));
    await type(dialog.querySelector("form input"), "Supermarket");
    await click(button(dialog, "Save"));
    await click(button(dialog, "Remove Target"));
    expect(dialog.querySelector("[role=alert]")?.textContent).toContain(
      "Remove Target? Its items move to Supermarket.",
    );
  });

  it("Cancel on the question removes nothing", async () => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Remove Target"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Cancel"));
    expect(opsOf(store, "store-remove")).toHaveLength(0);
    expect(storeRows(dialog)).toContain("Target");
  });

  it("Back returns to settings with focus on the Stores row", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Back"));
    expect(button(dialog, "Sign out")?.closest("[hidden]")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, /^Stores: \d+$/));
  });

  it.each([
    ["", "Enter a name."],
    ["   ", "Enter a name."],
    ["!!", "Use at least one letter or number."],
    ["y".repeat(41), "Keep the name to 40 characters or fewer."],
    ["drugstore", "A store with that name already exists."],
  ])("refuses adding %j at once and queues nothing", async (typed, message) => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await type(dialog.querySelector("form input"), typed);
    await click(button(dialog, "Add store"));
    expect(text(dialog)).toContain(message);
    expect(store.getQueue()).toHaveLength(0);
  });

  it("refuses a rename to another store's name, and to nothing", async () => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    await type(dialog.querySelector("form input"), " drugSTORE ");
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain("A store with that name already exists.");
    await type(dialog.querySelector("form input"), "");
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain("Enter a name.");
    expect(store.getQueue()).toHaveLength(0);
  });

  it("refuses adding the 31st store", async () => {
    const { m, store } = await renderList((s) => {
      for (let i = 1; i <= 27; i++) s.addStore(`Shop ${i}`);
    });
    const before = store.getQueue().length;
    const dialog = await openStores(m);
    await type(dialog.querySelector("form input"), "One more");
    await click(button(dialog, "Add store"));
    expect(text(dialog)).toContain("You have 30 stores, the most allowed. Remove one first.");
    expect(store.getQueue()).toHaveLength(before);
  });
});

// ---------------------------------------------------------------- "could not be saved"

/** Turns the queued operation of one type into a mark, as the server's answer would. */
function refuse(store: LocalStore, type: Op["type"], answer: object) {
  store.transaction(() => {
    const op = store.getQueue().find((entry) => entry.type === type) as Op;
    store.removeFromQueue([op.id]);
    store.putMark({ opId: op.id, op, ...answer } as Mark);
  });
}

const taken = (ownerStoreId: string) => ({
  outcome: "not-applied",
  reason: "store-name-taken",
  ownerStoreId,
});

async function openNotices(seed: (s: LocalStore) => void) {
  const out = await renderList(seed);
  await click(button(out.m.el, /^Settings/));
  const dialog = settings(out.m.el);
  const items = () =>
    [...dialog.querySelectorAll("section[aria-labelledby='unsaved-heading'] li")].map((li) => ({
      action: li.querySelectorAll("p")[0]?.textContent,
      reason: li.querySelectorAll("p")[1]?.textContent,
      buttons: [...li.querySelectorAll("button")].map((b) => b.textContent),
    }));
  return { ...out, dialog, items };
}

describe("changes the server did not apply", () => {
  it("a refused store-add reads as adding a store, with the store named and a reason of its own", async () => {
    const { items } = await openNotices((s) => {
      s.addStore("Target Plus");
      refuse(s, "store-add", taken(TARGET));
    });
    expect(items()).toEqual([
      {
        action: "Add the store Target Plus",
        reason: "There is already a store called Target.",
        buttons: ["Dismiss"],
      },
    ]);
  });

  it("a refused store-rename names the store and the name asked for", async () => {
    const { items } = await openNotices((s) => {
      s.renameStore(DRUGSTORE, "Pharmacy");
      refuse(s, "store-rename", taken(TARGET));
    });
    expect(items()[0]).toMatchObject({
      action: "Rename the store Drugstore to Pharmacy",
      reason: "There is already a store called Target.",
      buttons: ["Dismiss"], // nothing was filed under a store that never existed
    });
  });

  it("a refused set-store reads as moving the item", async () => {
    const { items } = await openNotices((s) => {
      s.addText("Aspirin");
      s.setItemStore(s.getList()[0]?.itemId as string, TARGET);
      refuse(s, "set-store", { outcome: "quarantined", code: "invalid" });
    });
    expect(items()[0]).toMatchObject({
      action: "Move Aspirin to Target",
      reason: "The server could not apply this change.",
    });
  });

  it("a quarantined store-remove reads as removing the store", async () => {
    const { items } = await openNotices((s) => {
      s.removeStore(TARGET);
      refuse(s, "store-remove", { outcome: "quarantined", code: "invalid" });
    });
    expect(items()[0]).toMatchObject({
      action: "Remove the store Target",
      reason: "The server could not apply this change.",
    });
  });

  it("store-limit reads one way for too many stores and another for too many rows", async () => {
    const live = await openNotices((s) => {
      s.addStore("Corner shop");
      refuse(s, "store-add", { outcome: "not-applied", reason: "store-limit", limit: "live" });
    });
    expect(live.items()[0]).toMatchObject({
      action: "Add the store Corner shop",
      reason: "You have 30 stores, the most allowed.",
    });
    await cleanupMounted();
    const rows = await openNotices((s) => {
      s.addStore("Corner shop");
      refuse(s, "store-add", { outcome: "not-applied", reason: "store-limit", limit: "rows" });
    });
    expect(rows.items()[0]?.reason).toBe(
      "This list has added and removed too many stores to add another.",
    );
  });

  it("an item rename refusal and an old mark with no reason key keep their wording", async () => {
    const { items } = await openNotices((s) => {
      s.addText("Milk");
      s.addText("Oat milk");
      const [milk, oat] = s.getList();
      s.renameItem(milk?.itemId as string, "Oat milk");
      refuse(s, "rename", { outcome: "not-applied", ownerItemId: oat?.itemId });
    });
    expect(items()[0]).toMatchObject({
      action: "Rename Milk to Oat milk",
      reason: "The name Oat milk was already in use.",
      buttons: ["Dismiss"],
    });
  });

  it("offers 'Move them to <store>' for a refused store this phone added, and moves the items", async () => {
    const { m, store, items, dialog } = await openNotices((s) => {
      s.addText("Screws");
      s.addText("Nails");
      const [screws, nails] = s.getList();
      const made = s.addStore("Target Plus", { itemId: screws?.itemId as string });
      s.setItemStore(nails?.itemId as string, made.storeId);
      refuse(s, "store-add", taken(TARGET));
    });
    expect(items()[0]?.buttons).toEqual(["Move them to Target", "Dismiss"]);
    // The refused store is not live, so both items read as the default store for now.
    expect(store.storeIdOfItem(store.getList()[0]?.itemId as string)).toBe("builtin-grocery");
    await click(button(dialog, "Move them to Target"));
    const moves = opsOf(store, "set-store").slice(-2);
    expect(moves.map((op) => op.storeId)).toEqual([TARGET, TARGET]);
    expect(store.getList().map((l) => store.storeIdOfItem(l.itemId))).toEqual([TARGET, TARGET]);
    expect(items()).toEqual([]);
    expect(store.getSnapshot().marks).toHaveLength(0);
    expect(m.el.querySelectorAll("main section h2")).toHaveLength(0);
  });

  it("describeMark names the store that already holds the name", async () => {
    const { store } = await openNotices((s) => {
      s.addStore("Target Plus");
      refuse(s, "store-add", taken(TARGET));
    });
    const [notice] = store.getSnapshot().marks;
    expect(notice).toMatchObject({
      opType: "store-add",
      storeName: "Target Plus",
      requestedName: "Target Plus",
      ownerName: "Target",
    });
    expect(store.describeMark(notice?.mark as Mark).ownerName).toBe("Target");
  });
});
