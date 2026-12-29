// Settings → Stores, and the wording of store changes the server did not apply.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mark } from "../../shared/client-merge.ts";
import type { Op, StoreAddOp, StoreRemoveOp, StoreRenameOp } from "../../shared/ops.ts";
import { type LocalStore, StoreError } from "../../src/data/store.ts";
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
    ["drugstore", "A store with that name already exists. Choose another name."],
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

/**
 * Turns the queued operation of one type into a mark, as the server's answer would. A refused
 * store-add is the one case where the operations after it still ran: the server applied the
 * set-store operations that named the refused store, so those items' rows carry its ID (which reads
 * as the default store) and the operations are no longer queued.
 */
function refuse(store: LocalStore, type: Op["type"], answer: object) {
  store.transaction(() => {
    const op = store.getQueue().findLast((entry) => entry.type === type) as Op;
    store.removeFromQueue([op.id]);
    store.putMark({ opId: op.id, op, ...answer } as Mark);
    if (op.type !== "store-add") return;
    for (const queued of store.getQueue()) {
      if (queued.type !== "set-store" || queued.storeId !== op.storeId) continue;
      const row = store.getView().store.getItem(queued.itemId);
      if (row !== undefined) {
        store.putItem({ ...row, storeId: queued.storeId, storeStamp: queued.stamp });
      }
      store.removeFromQueue([queued.id]);
    }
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
        reason: "There is already a store called Target. Use another name.",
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
      reason: "There is already a store called Target. Use another name.",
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
      reason: "You have 30 stores, the most allowed. Remove one first.",
    });
    await cleanupMounted();
    const rows = await openNotices((s) => {
      s.addStore("Corner shop");
      refuse(s, "store-add", { outcome: "not-applied", reason: "store-limit", limit: "rows" });
    });
    expect(rows.items()[0]?.reason).toBe(
      "This list has had too many different stores over time to add another. Rename a store you no longer use instead.",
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

  /** Two items filed under a store the server refused, whose name Target holds. */
  const filedUnderRefused = (s: LocalStore, ownerId = TARGET) => {
    s.addText("Screws");
    s.addText("Nails");
    const [screws, nails] = s.getList();
    const made = s.addStore("Target Plus", { itemId: screws?.itemId as string });
    s.setItemStore(nails?.itemId as string, made.storeId);
    refuse(s, "store-add", taken(ownerId));
    return { screws: screws?.itemId as string, nails: nails?.itemId as string };
  };

  it("offers 'Move them to <store>' for a refused store this phone added, and moves the items", async () => {
    const { m, store, items, dialog } = await openNotices((s) => void filedUnderRefused(s));
    expect(items()[0]?.buttons).toEqual(["Move them to Target", "Dismiss"]);
    expect(items()[0]?.reason).toBe("There is already a store called Target.");
    // The server applied the set-store operations: the rows carry the refused ID, which reads as
    // the default store.
    expect(store.getList().map((l) => store.storeIdOfItem(l.itemId))).toEqual([
      "builtin-grocery",
      "builtin-grocery",
    ]);
    await click(button(dialog, "Move them to Target"));
    const moves = opsOf(store, "set-store");
    expect(moves.map((op) => op.storeId)).toEqual([TARGET, TARGET]);
    expect(store.getList().map((l) => store.storeIdOfItem(l.itemId))).toEqual([TARGET, TARGET]);
    expect(items()).toEqual([]);
    expect(store.getSnapshot().marks).toHaveLength(0);
    expect(m.el.querySelectorAll("main section h2")).toHaveLength(0);
  });

  it("shows no Move button when the owning built-in store has been removed, and says to use another name", async () => {
    const { items } = await openNotices((s) => {
      filedUnderRefused(s);
      s.removeStore(TARGET);
    });
    expect(items()[0]).toMatchObject({
      reason: "There is already a store called Target. Use another name.",
      buttons: ["Dismiss"],
    });
  });

  it("shows no Move button when the owning custom store has been removed", async () => {
    const { items } = await openNotices((s) => {
      const hardware = s.addStore("Hardware");
      filedUnderRefused(s, hardware.storeId);
      s.removeStore(hardware.storeId);
    });
    expect(items()[0]?.buttons).toEqual(["Dismiss"]);
  });

  it("names the owner by its new name after a rename, and moves the lines there", async () => {
    const { store, items, dialog } = await openNotices((s) => {
      filedUnderRefused(s);
      s.renameStore(TARGET, "Supermarket");
    });
    expect(items()[0]?.buttons).toEqual(["Move them to Supermarket", "Dismiss"]);
    await click(button(dialog, "Move them to Supermarket"));
    expect(opsOf(store, "set-store").map((op) => op.storeId)).toEqual([TARGET, TARGET]);
  });

  it("leaves alone an item that has been moved elsewhere since", async () => {
    const { store, dialog, items } = await openNotices((s) => {
      const { nails } = filedUnderRefused(s);
      s.setItemStore(nails, DRUGSTORE);
    });
    expect(items()[0]?.buttons).toEqual(["Move them to Target", "Dismiss"]);
    await click(button(dialog, "Move them to Target"));
    const targetMoves = opsOf(store, "set-store").filter((op) => op.storeId === TARGET);
    expect(targetMoves).toHaveLength(1);
    expect(store.getList().map((l) => [l.name, store.storeIdOfItem(l.itemId)])).toEqual([
      ["Screws", TARGET],
      ["Nails", DRUGSTORE],
    ]);
  });

  it("with nothing left to move the notice has no Move button", async () => {
    const { items } = await openNotices((s) => {
      const { screws, nails } = filedUnderRefused(s);
      s.setItemStore(screws, DRUGSTORE);
      s.setItemStore(nails, DRUGSTORE);
    });
    expect(items()[0]?.buttons).toEqual(["Dismiss"]);
  });

  it("a tap on a notice that is gone drops it quietly and never throws", async () => {
    const { store, dialog, items } = await openNotices((s) => void filedUnderRefused(s));
    const [notice] = store.getSnapshot().marks;
    const opId = notice?.mark.opId as string;
    expect(() => store.moveItemsToOwnerStore("no-such-notice")).toThrow(StoreError);
    vi.spyOn(store, "moveItemsToOwnerStore").mockImplementation(() => {
      store.dismissMark(opId); // the notice went while the tap was on its way
      throw new StoreError("invalid");
    });
    await click(button(dialog, "Move them to Target"));
    expect(items()).toEqual([]);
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

// ---------------------------------------------------------------- Back, Escape, focus, status

const pressEscape = async (dialog: HTMLElement): Promise<boolean> => {
  const event = new Event("cancel", { bubbles: false, cancelable: true });
  await act(async () => void dialog.dispatchEvent(event));
  return event.defaultPrevented;
};
const popstate = async () => {
  await act(async () => void window.dispatchEvent(new PopStateEvent("popstate")));
};
const settingsOpen = (root: ParentNode) =>
  (settings(root) as HTMLDialogElement).hasAttribute("open");
const storesRow = (dialog: HTMLElement) => button(dialog, /^Stores: \d+$/);
const storesView = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll("h3")].find((h) => h.textContent === "Stores");

describe("Back and Escape inside Settings → Stores", () => {
  it("Escape leaves the Stores view first (focus on its row), then closes settings", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    expect(await pressEscape(dialog)).toBe(true); // the sheet stays open
    expect(settingsOpen(m.el)).toBe(true);
    expect(storesView(dialog)).toBeUndefined();
    expect(document.activeElement).toBe(storesRow(dialog));
    expect(await pressEscape(dialog)).toBe(false); // the browser closes it now
  });

  it("Back (popstate) does the same and puts the sheet's history entry back while it stays", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    const push = vi.spyOn(history, "pushState");
    const depth = history.length;
    await popstate();
    expect(settingsOpen(m.el)).toBe(true);
    expect(storesView(dialog)).toBeUndefined();
    expect(push).toHaveBeenCalledTimes(1);
    expect(history.length).toBe(depth + 1); // happy-dom does not consume the entry a real Back does
    await popstate();
    expect(push).toHaveBeenCalledTimes(1); // the second Back closes: no entry put back
    expect(settingsOpen(m.el)).toBe(false);
  });

  it("an open rename form or remove question is cancelled before the view is left", async () => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(dialog.querySelector("form input[value='Target']")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Rename Target"));
    expect(storesView(dialog)).toBeDefined();

    await click(button(dialog, "Remove Target"));
    await popstate();
    expect(dialog.querySelector("[role=alert]")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Remove Target"));
    expect(storesView(dialog)).toBeDefined();
    expect(opsOf(store, "store-remove")).toHaveLength(0);

    await popstate();
    expect(storesView(dialog)).toBeUndefined();
    expect(settingsOpen(m.el)).toBe(true);
  });
});

describe("Stores view focus and status", () => {
  it("entering the view focuses its heading", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    expect(document.activeElement).toBe(storesView(dialog));
  });

  it("rename focuses the field; Save and Cancel return focus to that row's Rename button", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    expect(document.activeElement).toBe(dialog.querySelector("form input"));
    await click(button(dialog, "Cancel"));
    expect(document.activeElement).toBe(button(dialog, "Rename Target"));
    await click(button(dialog, "Rename Target"));
    await type(dialog.querySelector("form input"), "Supermarket");
    await click(button(dialog, "Save"));
    expect(document.activeElement).toBe(button(dialog, "Rename Supermarket"));
  });

  it("the remove question focuses Cancel; Cancel returns to Remove; a removal focuses the add field", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Remove Target"));
    const ask = dialog.querySelector("[role=alert]") as HTMLElement;
    expect(document.activeElement).toBe(button(ask, "Cancel"));
    await click(button(ask, "Cancel"));
    expect(document.activeElement).toBe(button(dialog, "Remove Target"));
    await click(button(dialog, "Remove Target"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(document.activeElement).toBe(dialog.getElementsByTagName("input")[0]);
    expect((document.activeElement as HTMLInputElement).labels?.[0]?.textContent).toBe(
      "Add a store",
    );
  });

  it("says what happened in a polite status line", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    const said = () =>
      [...dialog.querySelectorAll("[role=status][aria-live=polite]")]
        .map((el) => el.textContent)
        .join("|");
    await type(dialog.querySelector("form input"), "Hardware");
    await click(button(dialog, "Add store"));
    expect(said()).toContain("Added Hardware.");
    await click(button(dialog, "Rename Hardware"));
    await type(dialog.querySelector("form input"), "Tools");
    await click(button(dialog, "Save"));
    expect(said()).toContain("Renamed to Tools.");
    await click(button(dialog, "Remove Tools"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(said()).toContain("Removed Tools.");
  });

  it("a failed removal is reported inside the question, not above the add field", async () => {
    const { m, store } = await renderList(() => undefined);
    const dialog = await openStores(m);
    vi.spyOn(store, "removeStore").mockImplementation(() => {
      throw new StoreError("commit-failed");
    });
    await click(button(dialog, "Remove Target"));
    const ask = dialog.querySelector("[role=alert]") as HTMLElement;
    await click(button(ask, "Remove"));
    expect(dialog.querySelectorAll("[role=alert]")).toHaveLength(1);
    expect(ask.textContent).toContain("Couldn't save that. Try again.");
  });

  it("a long unbroken store name shows in the list, the question, the status and a notice", async () => {
    const long = "W".repeat(40);
    const { m } = await renderList((s) => {
      s.addStore(long);
    });
    const dialog = await openStores(m);
    const row = [...dialog.querySelectorAll("li p[dir=auto]")].find((p) => p.textContent === long);
    expect(row).toBeDefined();
    await click(button(dialog, `Remove ${long}`));
    const ask = dialog.querySelector("[role=alert]") as HTMLElement;
    expect(ask.querySelector("bdi")?.textContent).toBe(long);
    await click(button(ask, "Remove"));
    expect(text(dialog)).toContain(`Removed ${long}.`);
    expect([...dialog.querySelectorAll("bdi")].some((el) => el.textContent === long)).toBe(true);
  });

  it("long names in a notice sit in their own element, with the buttons below", async () => {
    const long = "W".repeat(40);
    const { items, dialog } = await openNotices((s) => {
      s.addStore(long);
      refuse(s, "store-add", taken(TARGET));
    });
    const li = dialog.querySelector("section[aria-labelledby='unsaved-heading'] li") as HTMLElement;
    expect([...li.querySelectorAll("bdi")].map((b) => b.textContent)).toContain(long);
    expect(li.lastElementChild?.querySelector("button")?.textContent).toBe("Dismiss");
    expect(items()).toHaveLength(1);
  });
});

// Escape is handled on the keydown, so a browser that limits how often `cancel` may be prevented
// never sees a close request for a press we used.
describe("Escape key handling in the Sheet", () => {
  const pressKey = async (dialog: HTMLElement, init: KeyboardEventInit = {}): Promise<boolean> => {
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      ...init,
    });
    await act(async () => void dialog.dispatchEvent(event));
    return event.defaultPrevented;
  };
  const renameFormOpen = (dialog: HTMLElement) =>
    dialog.querySelector("form input[value='Target']") !== null;

  it("Escape keydown with an inner step open closes the step, is prevented, and the sheet stays", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    expect(await pressKey(dialog)).toBe(true);
    expect(renameFormOpen(dialog)).toBe(false);
    expect(storesView(dialog)).toBeDefined();
    expect(settingsOpen(m.el)).toBe(true);
    expect(await pressKey(dialog)).toBe(true); // now leaves the Stores view
    expect(storesView(dialog)).toBeUndefined();
    expect(settingsOpen(m.el)).toBe(true);
  });

  it("Escape keydown with nothing inner open is not prevented (the browser closes the dialog)", async () => {
    const { m } = await renderList(() => undefined);
    await click(button(m.el, /^Settings/));
    expect(await pressKey(settings(m.el))).toBe(false);
  });

  it("a keydown that is not a plain Escape is ignored", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    for (const init of [
      { shiftKey: true },
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
      { isComposing: true },
      { keyCode: 229 },
      { key: "a" },
    ]) {
      expect(await pressKey(dialog, init)).toBe(false);
      expect(renameFormOpen(dialog)).toBe(true);
    }
  });

  it("a non-cancelable cancel does not ask onBack and prevents nothing", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    const event = new Event("cancel", { cancelable: false });
    await act(async () => void dialog.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(renameFormOpen(dialog)).toBe(true); // the step was not touched
  });

  it("a cancelable cancel (the Android route) still closes the step first", async () => {
    const { m } = await renderList(() => undefined);
    const dialog = await openStores(m);
    await click(button(dialog, "Rename Target"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(renameFormOpen(dialog)).toBe(false);
  });
});
