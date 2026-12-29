// The stores on screen: the list's sections, choosing a store for a line or an item, and the store
// a new item is filed under on the Add screen.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddOp, SetStoreOp, StoreAddOp } from "../../shared/ops.ts";
import type { OpenLine } from "../../shared/views.ts";
import type { LocalStore } from "../../src/data/store.ts";
import { dialogOf, type Opened, openAdd, paste, searchInput } from "./add-helpers.tsx";
import { button, cleanupMounted, click, settle, text, type } from "./app-helpers.tsx";
import {
  editButton,
  editDialog,
  lineOf,
  opsOf,
  renderList,
  rowButton,
  rowNames,
  tap,
} from "./list-helpers.tsx";

const DRUGSTORE = "builtin-drugstore";
const TARGET = "builtin-target";

beforeEach(() => {
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

/** The section headings the list shows (the "Checked" label is not one). */
const sectionTitles = (root: ParentNode) =>
  [...root.querySelectorAll("main section h2")]
    .map((h) => h.textContent ?? "")
    .filter((t) => t !== "Checked");

/** Milk in the default store, Aspirin in the drugstore, Paper towels in Target. */
function threeStores(s: LocalStore) {
  s.addText("Milk");
  s.addText("Aspirin", { storeId: DRUGSTORE });
  s.addText("Paper towels", { storeId: TARGET });
}

describe("the list's sections", () => {
  it("shows a titled section per store: the default store first, then by name", async () => {
    const { m } = await renderList((s) => {
      s.addText("Paper towels", { storeId: TARGET });
      s.addText("Aspirin", { storeId: DRUGSTORE });
      s.addText("Milk");
    });
    expect(sectionTitles(m.el)).toEqual(["Grocery Store", "Drugstore", "Target"]);
    expect(rowNames(m.el)).toEqual(["Milk", "Aspirin", "Paper towels"]);
  });

  it("titles are real headings in the app's quiet label style", async () => {
    const { m } = await renderList(threeStores);
    const heading = m.el.querySelector("main section h2") as HTMLElement;
    expect(heading.className).toContain("text-muted");
    expect(heading.className).toContain("uppercase");
    expect(heading.closest("section")?.getAttribute("aria-labelledby")).toBe(heading.id);
  });

  it("has no titles at all when every open line is in one store, and looks as it always did", async () => {
    const { m } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Bread");
    });
    expect(m.el.querySelectorAll("h2")).toHaveLength(0);
    expect(rowNames(m.el)).toEqual(["Milk", "Bread"]);
  });

  it("has no titles when everything open is in one store that is not the default", async () => {
    const { m } = await renderList((s) => {
      s.addText("Aspirin", { storeId: DRUGSTORE });
      s.addText("Bandages", { storeId: DRUGSTORE });
    });
    expect(m.el.querySelectorAll("main h2")).toHaveLength(0);
    expect(rowNames(m.el)).toEqual(["Aspirin", "Bandages"]);
  });

  it("keeps the Checked label and the old layout while there are no titles", async () => {
    const { m } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Aspirin", { storeId: DRUGSTORE });
      s.checkLine(lineOf(s, "Aspirin") as OpenLine);
    });
    expect(sectionTitles(m.el)).toEqual([]);
    expect(m.el.querySelector("section[aria-labelledby='checked-heading']")).not.toBeNull();
  });

  it("sinks a section with nothing open below the others", async () => {
    const { m } = await renderList((s) => {
      threeStores(s);
      s.checkLine(lineOf(s, "Milk") as OpenLine);
    });
    expect(sectionTitles(m.el)).toEqual(["Drugstore", "Target", "Grocery Store"]);
    expect(rowNames(m.el)).toEqual(["Aspirin", "Paper towels", "Milk"]);
  });

  it("puts urgent lines first and checked lines last inside a section", async () => {
    const { m } = await renderList((s) => {
      threeStores(s);
      s.addText("Bandages", { storeId: DRUGSTORE });
      s.addText("Cough syrup", { storeId: DRUGSTORE, urgent: true });
      s.checkLine(lineOf(s, "Aspirin") as OpenLine);
    });
    expect(rowNames(m.el)).toEqual(["Milk", "Cough syrup", "Bandages", "Aspirin", "Paper towels"]);
  });

  it("reads a line whose store was removed as the default store", async () => {
    const { m } = await renderList((s) => {
      threeStores(s);
      s.removeStore(DRUGSTORE);
    });
    expect(sectionTitles(m.el)).toEqual(["Grocery Store", "Target"]);
    expect(rowNames(m.el)).toEqual(["Milk", "Aspirin", "Paper towels"]);
  });
});

const openEditor = async (m: { el: HTMLElement }, name: string) => {
  await click(editButton(m.el, name));
  const dialog = editDialog(m.el);
  if (dialog === null) throw new Error("no sheet");
  return dialog;
};

describe("choosing a store for a line", () => {
  it("shows the store row and the picker lists the stores with the current one marked", async () => {
    const { m } = await renderList(threeStores);
    const dialog = await openEditor(m, "Aspirin");
    await click(button(dialog, "Store: Drugstore"));
    const items = [...dialog.querySelectorAll("ul[aria-label='Stores'] button")];
    expect(items.map((b) => b.textContent)).toEqual(["Grocery Store", "Drugstore", "Target"]);
    expect(items.map((b) => b.getAttribute("aria-current"))).toEqual([null, "true", null]);
    expect(button(dialog, "New store…")).not.toBeNull();
  });

  it("choosing Target queues one set-store and moves the line", async () => {
    const { m, store } = await renderList(threeStores);
    const dialog = await openEditor(m, "Aspirin");
    await click(button(dialog, "Store: Drugstore"));
    await click(button(dialog, "Target"));
    const [op] = opsOf(store, "set-store") as SetStoreOp[];
    expect(opsOf(store, "set-store")).toHaveLength(1);
    expect(op).toMatchObject({ itemId: lineOf(store, "Aspirin").itemId, storeId: TARGET });
    // The edit sheet is still open, back on its form, showing the new store.
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(true);
    expect(button(dialog, "Store: Target")).not.toBeNull();
    await click(button(dialog, "Close"));
    expect(sectionTitles(m.el)).toEqual(["Grocery Store", "Target"]);
    expect(rowNames(m.el)).toEqual(["Milk", "Aspirin", "Paper towels"]);
  });

  it("choosing the store the line is already in queues nothing", async () => {
    const { m, store } = await renderList(threeStores);
    const dialog = await openEditor(m, "Aspirin");
    await click(button(dialog, "Store: Drugstore"));
    await click(dialog.querySelector("ul[aria-label='Stores'] li:nth-child(2) button"));
    expect(opsOf(store, "set-store")).toHaveLength(0);
  });

  it("works by keyboard: focus starts on the current store and returns to the row", async () => {
    const { m } = await renderList(threeStores);
    const dialog = await openEditor(m, "Aspirin");
    const row = button(dialog, "Store: Drugstore");
    await click(row);
    expect((document.activeElement as HTMLElement).textContent).toBe("Drugstore");
    // The choices are plain buttons in a labelled list, so Tab and Enter reach them.
    expect(dialog.querySelector("ul[aria-label='Stores']")).not.toBeNull();
    await click(button(dialog, "Target"));
    await settle();
    expect(document.activeElement).toBe(button(dialog, "Store: Target"));
  });

  it("Cancel closes the picker without a change and returns focus to the row", async () => {
    const { m, store } = await renderList(threeStores);
    const dialog = await openEditor(m, "Aspirin");
    await click(button(dialog, "Store: Drugstore"));
    await click(button(dialog, "Cancel"));
    expect(opsOf(store, "set-store")).toHaveLength(0);
    expect(document.activeElement).toBe(button(dialog, "Store: Drugstore"));
  });

  it("'New store…' makes the store and puts the line in it, in one step", async () => {
    const { m, store } = await renderList(threeStores);
    const dialog = await openEditor(m, "Milk");
    await click(button(dialog, "Store: Grocery Store"));
    await click(button(dialog, "New store…"));
    await type(dialog.querySelector("input"), "  Hardware  store ");
    await click(button(dialog, "Save store"));
    const [added] = opsOf(store, "store-add") as StoreAddOp[];
    const [set] = opsOf(store, "set-store") as SetStoreOp[];
    expect(added).toMatchObject({ name: "Hardware store" });
    expect(set).toMatchObject({ itemId: lineOf(store, "Milk").itemId, storeId: added?.storeId });
    expect(
      store
        .getQueue()
        .slice(-2)
        .map((op) => op.type),
    ).toEqual(["store-add", "set-store"]);
    expect(button(dialog, "Store: Hardware store")).not.toBeNull();
    await click(button(dialog, "Close"));
    expect(sectionTitles(m.el)).toEqual(["Drugstore", "Hardware store", "Target"]);
  });

  it.each([
    ["", "Enter a name."],
    ["!!!", "Use at least one letter or number."],
    ["x".repeat(41), "Keep the name to 40 characters or fewer."],
    [" TARGET ", "A store with that name already exists."],
  ])("refuses the new store name %j at once and queues nothing", async (typed, message) => {
    const { m, store } = await renderList(threeStores);
    const before = store.getQueue().length;
    const dialog = await openEditor(m, "Milk");
    await click(button(dialog, "Store: Grocery Store"));
    await click(button(dialog, "New store…"));
    await type(dialog.querySelector("input"), typed);
    await click(button(dialog, "Save store"));
    expect(text(dialog)).toContain(message);
    expect(store.getQueue()).toHaveLength(before);
  });

  it("refuses a new store at the limit, with the number in the message", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      for (let i = 1; i <= 27; i++) s.addStore(`Shop ${i}`);
    });
    const before = store.getQueue().length;
    const dialog = await openEditor(m, "Milk");
    await click(button(dialog, "Store: Grocery Store"));
    await click(button(dialog, "New store…"));
    await type(dialog.querySelector("input"), "One more");
    await click(button(dialog, "Save store"));
    expect(text(dialog)).toContain("You have 30 stores, the most allowed. Remove one first.");
    expect(store.getQueue()).toHaveLength(before);
  });

  it("a renamed line keeps the store the line was in", async () => {
    const { m, store } = await renderList(threeStores);
    const dialog = await openEditor(m, "Aspirin");
    await type(dialog.querySelector("input"), "Asprin");
    await click(button(dialog, "Save"));
    expect(store.storeIdOfItem(lineOf(store, "Asprin").itemId)).toBe(DRUGSTORE);
  });

  it("queues nothing for the store when the form is saved without touching it", async () => {
    const { m, store } = await renderList(threeStores);
    const dialog = await openEditor(m, "Aspirin");
    await type(dialog.querySelector("input[type='text'], input:not([type])"), "Aspirin");
    await click(dialog.querySelector("input[type='checkbox']"));
    await click(button(dialog, "Save"));
    expect(opsOf(store, "set-store")).toHaveLength(0);
  });
});

describe("a household that never touches stores", () => {
  it("queues the same operations as before, with no store fields, and the same markup", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Bread");
    });
    await tap(rowButton(m.el, "Milk"));
    expect(store.getQueue().map((op) => op.type)).toEqual(["add", "add", "check"]);
    expect(store.getQueue().some((op) => "storeId" in op)).toBe(false);
    expect(m.el.querySelectorAll("section h2")).toHaveLength(1); // only "Checked"
  });
});

// ---------------------------------------------------------------- the Add screen

const REGULARS = [{ name: "Milk", days: 9 }];

const addButton = (root: ParentNode, name: string) => button(root, `Add “${name}”`);

async function typeIn(o: Opened, value: string) {
  await type(searchInput(o.m.el), value);
}

describe("the Add screen's store selector", () => {
  it("is not there until a new name is typed, and starts on the default store", async () => {
    const o = await openAdd(REGULARS);
    expect(button(o.m.el, /^Store:/)).toBeNull();
    await typeIn(o, "Aspirin");
    expect(button(o.m.el, "Store: Grocery Store")).not.toBeNull();
  });

  it("files a new typed item under the chosen store", async () => {
    const o = await openAdd(REGULARS);
    await typeIn(o, "Aspirin");
    await click(button(o.m.el, "Store: Grocery Store"));
    await click(button(dialogOf(o.m.el) as HTMLElement, "Drugstore"));
    expect(button(o.m.el, "Store: Drugstore")).not.toBeNull();
    await click(addButton(o.m.el, "Aspirin"));
    const [add] = o.store.getQueue() as AddOp[];
    expect(add).toMatchObject({ name: "Aspirin", storeId: DRUGSTORE });
    expect(o.store.storeIdOfItem(add?.itemId as string)).toBe(DRUGSTORE);
  });

  it("sends no store for the default store, as before", async () => {
    const o = await openAdd(REGULARS);
    await typeIn(o, "Aspirin");
    await click(addButton(o.m.el, "Aspirin"));
    expect("storeId" in (o.store.getQueue()[0] as AddOp)).toBe(false);
  });

  it("can make a store from the selector and file the item there", async () => {
    const o = await openAdd(REGULARS);
    await typeIn(o, "Screws");
    await click(button(o.m.el, "Store: Grocery Store"));
    const dialog = dialogOf(o.m.el) as HTMLElement;
    await click(button(dialog, "New store…"));
    await type(dialog.querySelector("input"), "Hardware");
    await click(button(dialog, "Save store"));
    await click(addButton(o.m.el, "Screws"));
    const [made] = o.store.getQueue() as StoreAddOp[];
    const add = o.store.getQueue().at(-1) as AddOp;
    expect(made).toMatchObject({ type: "store-add", name: "Hardware" });
    expect(add.storeId).toBe(made?.storeId);
  });

  it("does not move a known item: it is not offered for it and keeps the store it has", async () => {
    const o = await openAdd(REGULARS);
    await act(async () => void o.store.setItemStore("item-milk", TARGET));
    await settle();
    // Choose the drugstore while typing something new...
    await typeIn(o, "Aspirin");
    await click(button(o.m.el, "Store: Grocery Store"));
    await click(button(dialogOf(o.m.el) as HTMLElement, "Drugstore"));
    // ...then a known name: no selector, and the add carries no store.
    await typeIn(o, "milk");
    expect(button(o.m.el, /^Store:/)).toBeNull();
    await type(searchInput(o.m.el), "2 milk");
    expect(button(o.m.el, /^Store:/)).toBeNull();
    await click(button(o.m.el, /^Milk/));
    const adds = o.store.getQueue().filter((op) => op.type === "add") as AddOp[];
    expect(adds).toHaveLength(1);
    expect("storeId" in (adds[0] as AddOp)).toBe(false);
    expect(o.store.storeIdOfItem("item-milk")).toBe(TARGET);
  });

  it("adding a known name with a store given keeps the store the item has", async () => {
    const o = await openAdd(REGULARS);
    await act(async () => void o.store.setItemStore("item-milk", TARGET));
    // addText with a store: the matching item is used, so the store is not sent.
    o.store.addText("Milk", { storeId: DRUGSTORE });
    expect("storeId" in (o.store.getQueue().at(-1) as AddOp)).toBe(false);
  });

  it("goes back to the default store each time the screen opens", async () => {
    const o = await openAdd(REGULARS);
    await typeIn(o, "Aspirin");
    await click(button(o.m.el, "Store: Grocery Store"));
    await click(button(dialogOf(o.m.el) as HTMLElement, "Drugstore"));
    expect(button(o.m.el, "Store: Drugstore")).not.toBeNull();
    await click(button(o.m.el, "Back to the list"));
    await settle();
    expect(window.location.pathname).toBe("/");
    await click(o.m.el.querySelector("footer a[href='/add']"));
    await settle();
    expect(window.location.pathname).toBe("/add");
    await typeIn(o, "Aspirin");
    expect(button(o.m.el, "Store: Grocery Store")).not.toBeNull();
  });

  it("files new items from a pasted list under the chosen store, and known ones keep theirs", async () => {
    const o = await openAdd(REGULARS);
    await typeIn(o, "Aspirin");
    await click(button(o.m.el, "Store: Grocery Store"));
    await click(button(dialogOf(o.m.el) as HTMLElement, "Target"));
    await paste(searchInput(o.m.el), "Aspirin\nMilk\nBandages");
    const dialog = dialogOf(o.m.el) as HTMLElement;
    expect(text(dialog)).toContain("New items go to Target.");
    await click(button(dialog, "Add 3 items"));
    const adds = o.store.getQueue().filter((op) => op.type === "add") as AddOp[];
    const byName = (name: string) =>
      adds.find((op) => op.name === name || op.itemId === "item-milk");
    expect(adds).toHaveLength(3);
    expect(adds.filter((op) => op.name !== undefined).map((op) => [op.name, op.storeId])).toEqual([
      ["Aspirin", TARGET],
      ["Bandages", TARGET],
    ]);
    expect("storeId" in (byName("Milk") as AddOp)).toBe(false);
  });
});

describe("choosing a store for an item from its details", () => {
  it("sets the store when picked, without closing the sheet", async () => {
    const o = await openAdd(REGULARS);
    await click(button(o.m.el, "Details for Milk"));
    const dialog = dialogOf(o.m.el) as HTMLElement;
    await click(button(dialog, "Store: Grocery Store"));
    await click(button(dialog, "Target"));
    const [op] = opsOf(o.store, "set-store") as SetStoreOp[];
    expect(op).toMatchObject({ itemId: "item-milk", storeId: TARGET });
    expect(dialogOf(o.m.el)).toBe(dialog);
    expect(button(dialog, "Store: Target")).not.toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Store: Target"));
  });

  it("makes a store from 'New store…' and files the item in it", async () => {
    const o = await openAdd(REGULARS);
    await click(button(o.m.el, "Details for Milk"));
    const dialog = dialogOf(o.m.el) as HTMLElement;
    await click(button(dialog, "Store: Grocery Store"));
    await click(button(dialog, "New store…"));
    await type(dialog.querySelector("input"), "Corner shop");
    await click(button(dialog, "Save store"));
    expect(button(dialog, "Store: Corner shop")).not.toBeNull();
    expect(o.store.getQueue().map((op) => op.type)).toEqual(["store-add", "set-store"]);
  });
});
