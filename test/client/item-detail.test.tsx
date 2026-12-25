import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CombineOp, DontSuggestOp, RenameOp } from "../../shared/ops.ts";
import { navigate } from "../../src/router.tsx";
import {
  announced,
  detailName,
  dialogOf,
  gridNames,
  idOf,
  openAdd,
  queueTypes,
  searchInput,
  tile,
} from "./add-helpers.tsx";
import { button, cleanupMounted, click, text, type } from "./app-helpers.tsx";

beforeEach(() => {
  history.replaceState(null, "", "/add");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

const REGULARS = [
  { name: "Milk", days: 9 },
  { name: "Hummus", days: 8 },
  { name: "Eggs", days: 5 },
  { name: "Bread", days: 4 },
];

const nameField = (root: ParentNode) =>
  dialogOf(root)?.querySelector("input:not([role='switch'])") as HTMLInputElement;
const save = (root: ParentNode) => click(button(dialogOf(root) as HTMLElement, "Save"));
const reopen = async () => {
  await act(async () => navigate("/", { replace: true }));
  await act(async () => navigate("/add"));
};

describe("the details sheet", () => {
  it("shows the name, when it was last bought and how often", async () => {
    const { m } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Milk"));
    expect(detailName(m.el)).toBe("Milk");
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Last bought Dec 31, 2026");
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Bought on 9 days in the past year");
  });

  it("renaming changes the tile and the search text and keeps its history", async () => {
    const { m, store } = await openAdd(REGULARS);
    const before = store.getGrid().find((e) => e.item.name === "Milk")?.rank;
    await click(button(m.el, "Details for Milk"));
    await type(nameField(m.el), "Whole milk");
    await save(m.el);

    const [op] = store.getQueue() as RenameOp[];
    expect(queueTypes(store)).toEqual(["rename"]);
    expect(op?.itemId).toBe(idOf("Milk"));
    expect(op?.name).toBe("Whole milk");
    expect(dialogOf(m.el)).toBeNull();
    expect(gridNames(m.el)).toEqual(["Whole milk", "Hummus", "Eggs", "Bread"]);

    const after = store.getGrid().find((e) => e.item.name === "Whole milk");
    expect(after?.rank).toEqual(before);
    await type(searchInput(m.el), "whole");
    expect(text(m.el)).toContain("Whole milk");
    expect(announced(m.el)).toContain("Renamed to Whole milk");
  });

  it("a change of spelling or case that keeps the same match key is a rename, not a combine", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Eggs"));
    await type(nameField(m.el), "EGG");
    await save(m.el);
    expect(queueTypes(store)).toEqual(["rename"]);
    expect((store.getQueue()[0] as RenameOp).name).toBe("EGG");
  });

  it("an unchanged name queues nothing", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Eggs"));
    await save(m.el);
    expect(store.getQueue()).toEqual([]);
    expect(dialogOf(m.el)).toBeNull();
  });

  it("refuses an empty or over-long name inline", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Eggs"));
    await type(nameField(m.el), "   ");
    await save(m.el);
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Enter a name.");
    await type(nameField(m.el), "z".repeat(121));
    await save(m.el);
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("at most 120 characters");
    expect(store.getQueue()).toEqual([]);
    expect(dialogOf(m.el)).not.toBeNull();
  });

  it("renaming onto another item's name asks to combine; cancelling queues nothing", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Milk"));
    await type(nameField(m.el), "hummus");
    await save(m.el);
    expect(text(dialogOf(m.el) as HTMLElement)).toContain(
      "Hummus already exists. Combine them? Their history is merged and this can\u2019t be undone.",
    );
    expect(store.getQueue()).toEqual([]);

    await click(button(dialogOf(m.el) as HTMLElement, "Cancel"));
    expect(store.getQueue()).toEqual([]);
    expect(detailName(m.el)).toBe("hummus"); // back to editing
    expect(gridNames(m.el)).toEqual(["Milk", "Hummus", "Eggs", "Bread"]);
  });

  it("confirming sends one combine with the other item as the target, which keeps its name", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Milk"));
    await type(nameField(m.el), "hummus");
    await save(m.el);
    await click(button(dialogOf(m.el) as HTMLElement, "Combine"));

    expect(queueTypes(store)).toEqual(["combine"]);
    const [op] = store.getQueue() as CombineOp[];
    expect(op?.sourceId).toBe(idOf("Milk"));
    expect(op?.targetId).toBe(idOf("Hummus"));
    expect(dialogOf(m.el)).toBeNull();
    // Milk's tile now shows the survivor in the same place; the survivor's own slot closes up.
    expect(gridNames(m.el)).toEqual(["Hummus", "Eggs", "Bread"]);
    expect(announced(m.el)).toContain("Combined into Hummus");
  });

  it("a plural of another item's name also asks to combine", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Bread"));
    await type(nameField(m.el), "egg");
    await save(m.el);
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Eggs already exists");
    expect(store.getQueue()).toEqual([]);
  });
});

describe("don't suggest", () => {
  it("removes the tile on the next open, keeps the item in search, and turning it off restores the tile", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Eggs"));
    const toggle = dialogOf(m.el)?.querySelector("[role='switch']") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    const [op] = store.getQueue() as DontSuggestOp[];
    expect(queueTypes(store)).toEqual(["dont-suggest"]);
    expect(op).toMatchObject({ itemId: idOf("Eggs"), value: true });
    await click(button(dialogOf(m.el) as HTMLElement, "Close"));
    expect(gridNames(m.el)).toContain("Eggs"); // positions hold until the next open

    await reopen();
    expect(gridNames(m.el)).toEqual(["Milk", "Hummus", "Bread"]);
    await type(searchInput(m.el), "egg");
    expect(text(m.el)).toContain("Eggs");

    await click(button(m.el, "Details for Eggs"));
    await click(dialogOf(m.el)?.querySelector("[role='switch']") as HTMLButtonElement);
    expect((store.getQueue()[1] as DontSuggestOp).value).toBe(false);
    await click(button(dialogOf(m.el) as HTMLElement, "Close"));

    await reopen();
    expect(gridNames(m.el)).toEqual(["Milk", "Hummus", "Eggs", "Bread"]);
    expect(tile(m.el, "Eggs")).toBeTruthy();
  });
});
