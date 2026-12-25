import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_NAME_LENGTH, MAX_NOTE_LENGTH } from "../../shared/normalize.ts";
import { StoreError } from "../../src/data/store.ts";
import { button, cleanupMounted, click, text, type } from "./app-helpers.tsx";
import {
  editButton,
  editDialog,
  itemNamed,
  lineOf,
  opsOf,
  renderList,
  rowButton,
  rowNames,
} from "./list-helpers.tsx";

beforeEach(() => {
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

const field = (root: ParentNode, label: string) =>
  [...root.querySelectorAll("label")].find((l) => l.textContent === label)
    ?.control as HTMLInputElement | null;

async function openEditor(m: { el: HTMLElement }, name: string) {
  await click(editButton(m.el, name));
  const dialog = editDialog(m.el);
  if (dialog === null || !dialog.hasAttribute("open")) throw new Error("sheet did not open");
  return dialog;
}

describe("the edit sheet", () => {
  it("has name, note, urgent, Save and a separate Remove from list", async () => {
    const { m } = await renderList((s) => void s.addText("Milk"));
    const dialog = await openEditor(m, "Milk");
    expect(field(dialog, "Item name")?.value).toBe("Milk");
    expect(field(dialog, "Note")?.value).toBe("");
    expect(field(dialog, "Urgent")?.type).toBe("checkbox");
    expect(button(dialog, "Save")).not.toBeNull();
    const remove = button(dialog, "Remove from list");
    expect(remove?.className).toContain("bg-danger");
    expect(dialog.querySelector("hr")).not.toBeNull();
  });

  it("saving a note queues one edit with only the note, and the row shows it", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const dialog = await openEditor(m, "Milk");
    await type(field(dialog, "Note"), "2 litres");
    await click(button(dialog, "Save"));
    const edits = opsOf(store, "edit");
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ note: "2 litres" });
    expect("urgent" in (edits[0] ?? {})).toBe(false);
    expect(edits[0]?.addIds).toEqual(lineOf(store, "Milk").addIds);
    expect(rowButton(m.el, "Milk").textContent).toContain("2 litres");
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(false);
  });

  it("toggling urgent queues one edit with only urgent and moves the row to the top", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
    });
    expect(rowNames(m.el)).toEqual(["Milk", "Hummus"]);
    const dialog = await openEditor(m, "Hummus");
    await click(field(dialog, "Urgent"));
    await click(button(dialog, "Save"));
    const edits = opsOf(store, "edit");
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ urgent: true });
    expect("note" in (edits[0] ?? {})).toBe(false);
    expect(rowNames(m.el)).toEqual(["Hummus", "Milk"]);
    expect(rowButton(m.el, "Hummus").getAttribute("aria-label")).toContain("urgent");
  });

  it("a note and urgent changed together are one edit operation", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const dialog = await openEditor(m, "Milk");
    await type(field(dialog, "Note"), "oat");
    await click(field(dialog, "Urgent"));
    await click(button(dialog, "Save"));
    const edits = opsOf(store, "edit");
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ note: "oat", urgent: true });
  });

  it("changing the name to another existing item removes the shown adds and adds the other item with the same note and urgent flag", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Hummus");
      s.addText("Avocado");
      s.editLine(lineOf(s, "Hummus") as never, { note: "garlic", urgent: true });
    });
    const hummus = lineOf(store, "Hummus");
    const avocado = lineOf(store, "Avocado");
    // Take the Avocado line off the list so the name moves to an item that is not currently on it.
    await act(async () => void store.removeLine(avocado as never));
    const queueBefore = store.getQueue().length;

    const dialog = await openEditor(m, "Hummus");
    await type(field(dialog, "Item name"), "Avocado");
    await click(button(dialog, "Save"));

    const added = store.getQueue().slice(queueBefore);
    expect(added.map((op) => op.type)).toEqual(["remove", "add"]);
    expect(added[0]).toMatchObject({ type: "remove", addIds: hummus.addIds });
    expect(added[1]).toMatchObject({
      type: "add",
      itemId: avocado.itemId,
      note: "garlic",
      urgent: true,
    });
    expect("name" in (added[1] ?? {})).toBe(false); // an existing item: no new name
    expect(opsOf(store, "rename")).toHaveLength(0);
    // Both items keep their names; the list shows the old one gone and the other there.
    expect(itemNamed(store, "Hummus")?.item.name).toBe("Hummus");
    expect(itemNamed(store, "Avocado")?.item.name).toBe("Avocado");
    expect(rowNames(m.el)).toEqual(["Avocado"]);
    expect(rowButton(m.el, "Avocado").getAttribute("aria-label")).toBe(
      "Avocado, urgent, garlic. Check off",
    );
  });

  it("a name, note and urgent change in one save: one remove and one add that carry the new note and urgent flag", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Hummus");
      s.addText("Flour");
    });
    const hummus = lineOf(store, "Hummus");
    const flour = lineOf(store, "Flour");
    await act(async () => void store.removeLine(flour as never));
    const before = store.getQueue().length;

    const dialog = await openEditor(m, "Hummus");
    await type(field(dialog, "Item name"), "Flour");
    await type(field(dialog, "Note"), "plain");
    await click(field(dialog, "Urgent"));
    await click(button(dialog, "Save"));

    const added = store.getQueue().slice(before);
    expect(added.map((op) => op.type)).toEqual(["remove", "add"]);
    expect(added[0]).toMatchObject({ addIds: hummus.addIds });
    expect(added[1]).toMatchObject({ itemId: flour.itemId, note: "plain", urgent: true });
    expect(opsOf(store, "edit")).toHaveLength(0);
  });

  it("changing the name to a new item proposes it under a new ID, without renaming the old one", async () => {
    const { m, store } = await renderList((s) => void s.addText("Hummus"));
    const dialog = await openEditor(m, "Hummus");
    await type(field(dialog, "Item name"), "Chips");
    await click(button(dialog, "Save"));
    const adds = opsOf(store, "add");
    const last = adds[adds.length - 1];
    expect(last).toMatchObject({ name: "Chips" });
    expect(last?.itemId).not.toBe(adds[0]?.itemId);
    expect(opsOf(store, "rename")).toHaveLength(0);
    expect(rowNames(m.el)).toEqual(["Chips"]);
  });

  it("saving with nothing changed just closes", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const before = store.getQueue().length;
    const dialog = await openEditor(m, "Milk");
    await click(button(dialog, "Save"));
    expect(store.getQueue()).toHaveLength(before);
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(false);
  });

  it("an empty name is refused inline and nothing is queued", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const before = store.getQueue().length;
    const dialog = await openEditor(m, "Milk");
    await type(field(dialog, "Item name"), "   ");
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain("Enter a name.");
    expect(store.getQueue()).toHaveLength(before);
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(true);
  });

  it("a name or note over the limit shows the limit inline and is never truncated", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const before = store.getQueue().length;
    const dialog = await openEditor(m, "Milk");
    await type(field(dialog, "Item name"), "a".repeat(MAX_NAME_LENGTH + 1));
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain(`${MAX_NAME_LENGTH} characters`);
    expect(field(dialog, "Item name")?.value).toHaveLength(MAX_NAME_LENGTH + 1);

    await type(field(dialog, "Item name"), "Milk");
    await type(field(dialog, "Note"), "n".repeat(MAX_NOTE_LENGTH + 1));
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain(`${MAX_NOTE_LENGTH} characters`);
    expect(field(dialog, "Note")?.value).toHaveLength(MAX_NOTE_LENGTH + 1);
    expect(store.getQueue()).toHaveLength(before);
  });

  it("a note over the limit with a name change is refused by the store's own answer", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const before = store.getQueue().length;
    const dialog = await openEditor(m, "Milk");
    await type(field(dialog, "Item name"), "Chips");
    await type(field(dialog, "Note"), "n".repeat(MAX_NOTE_LENGTH + 1));
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain(`${MAX_NOTE_LENGTH} characters`);
    expect(store.getQueue()).toHaveLength(before);
  });

  it("remove queues a remove for the shown adds, deletes the row and counts no purchase", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
    });
    const shown = lineOf(store, "Milk");
    const dialog = await openEditor(m, "Milk");
    await click(button(dialog, "Remove from list"));
    const removes = opsOf(store, "remove");
    expect(removes).toHaveLength(1);
    expect(removes[0]?.addIds).toEqual(shown.addIds);
    expect(opsOf(store, "check")).toHaveLength(0);
    expect(rowNames(m.el)).toEqual(["Hummus"]);
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(false);
    expect(itemNamed(store, "Milk")?.rank).toMatchObject({ allTimeDays: 0, lastDate: null });
  });

  it("the edit control never checks and the sheet's actions use the line the row drew", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const original = lineOf(store, "Milk").addIds;
    const dialog = await openEditor(m, "Milk");
    // Another add for the same item arrives while the sheet is open.
    await act(async () => void store.addItem(lineOf(store, "Milk").itemId));
    await click(button(dialog, "Remove from list"));
    expect(opsOf(store, "check")).toHaveLength(0);
    expect(opsOf(store, "remove")[0]?.addIds).toEqual(original);
    expect(store.getList().filter((l) => l.name === "Milk")).toHaveLength(1);
  });

  it("a store error shows an inline message in the sheet and keeps it open", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    vi.spyOn(store, "editLine").mockImplementation(() => {
      throw new StoreError("commit-failed");
    });
    const dialog = await openEditor(m, "Milk");
    await type(field(dialog, "Note"), "oat");
    await click(button(dialog, "Save"));
    expect(dialog.querySelector("[role=alert]")?.textContent).toBe(
      "Couldn't save that. Try again.",
    );
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(true);
  });

  it("the sheet has no style attributes and shows markup as text", async () => {
    const { m } = await renderList((s) => {
      s.addText("<b>Chips</b>");
    });
    const dialog = await openEditor(m, "<b>Chips</b>");
    expect(m.el.querySelectorAll("[style]")).toHaveLength(0);
    expect(dialog.querySelector("b")).toBeNull();
    expect(field(dialog, "Item name")?.value).toBe("<b>Chips</b>");
  });
});
