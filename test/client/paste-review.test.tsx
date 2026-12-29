import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddOp } from "../../shared/ops.ts";
import { cleanPasteLine, parsePaste } from "../../src/components/PasteReviewSheet.tsx";
import {
  announced,
  dialogOf,
  idOf,
  openAdd,
  paste,
  queueTypes,
  searchInput,
  tile,
} from "./add-helpers.tsx";
import { button, cleanupMounted, click, settleUntil, text } from "./app-helpers.tsx";

beforeEach(() => {
  history.replaceState(null, "", "/add");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

const REGULARS = [
  { name: "Milk", days: 9 },
  { name: "Avocados", days: 7 },
  { name: "Bread", days: 6 },
  { name: "Eggs", days: 5 },
];

interface Row {
  text: string;
  checked: boolean;
  disabled: boolean;
}

function rows(root: ParentNode): Row[] {
  const dialog = dialogOf(root);
  return [...(dialog?.querySelectorAll("li") ?? [])].map((li) => {
    const box = li.querySelector("input") as HTMLInputElement;
    return { text: li.textContent ?? "", checked: box.checked, disabled: box.disabled };
  });
}

async function pasteInto(root: ParentNode, lines: string) {
  return paste(searchInput(root), lines);
}

describe("the review sheet", () => {
  it("pasting four lines opens it with four ticked lines and their parsed notes", async () => {
    const { m } = await openAdd(REGULARS);
    const event = await pasteInto(m.el, "2 avocados\n1 cup flour\nbread\n3 eggs");
    expect(event.defaultPrevented).toBe(true);
    expect(searchInput(m.el).value).toBe("");
    const shown = rows(m.el);
    expect(shown).toHaveLength(4);
    expect(shown.every((row) => row.checked && !row.disabled)).toBe(true);
    expect(shown[0]?.text).toContain("avocados");
    expect(shown[0]?.text).toContain("Note: 2");
    expect(shown[1]?.text).toContain("flour");
    expect(shown[1]?.text).toContain("Note: 1 cup");
    expect(shown[2]?.text).toBe("bread");
    expect(shown[3]?.text).toContain("Note: 3");
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Add 4 items");
  });

  it("confirming adds the ticked lines: known items by ID with their note, new ones by name; all land together", async () => {
    const { m, store } = await openAdd(REGULARS);
    const commits = vi.spyOn(store as never, "onCommitted" as never);
    await pasteInto(m.el, "2 avocados\n1 cup flour\nbread\n3 eggs");
    await click(button(dialogOf(m.el) as HTMLElement, "Add 4 items"));

    const adds = store.getQueue() as AddOp[];
    expect(queueTypes(store)).toEqual(["add", "add", "add", "add"]);
    expect(adds.map((a) => [a.itemId === idOf("Avocados"), a.note])).toContainEqual([true, "2"]);
    expect(adds.find((a) => a.itemId === idOf("Bread"))?.note).toBe("");
    expect(adds.find((a) => a.itemId === idOf("Eggs"))?.note).toBe("3");
    const flour = adds.find((a) => a.name === "flour");
    expect(flour?.note).toBe("1 cup");
    expect(flour?.itemId).not.toBe("");
    expect(commits).toHaveBeenCalledTimes(1);

    await settleUntil(() => announced(m.el).includes("Added 4 items"));
    expect(dialogOf(m.el)).toBeNull();
    expect(announced(m.el)).toContain("Added 4 items");
    expect(tile(m.el, "Bread").getAttribute("aria-pressed")).toBe("true");
  });

  it("a NEW item on two lines, the second with a quantity, is added once with both notes (F2)", async () => {
    const { m, store } = await openAdd(REGULARS);
    await pasteInto(m.el, "flour\n2 cups flour\n1 onion\n2 onions\nmilk");
    expect(rows(m.el)).toHaveLength(3);
    await click(button(dialogOf(m.el) as HTMLElement, "Add 3 items"));
    await settleUntil(() => announced(m.el).includes("Added 3 items"));
    expect(dialogOf(m.el)).toBeNull();
    expect(announced(m.el)).toContain("Added 3 items");
    const notes = Object.fromEntries(store.getList().map((l) => [l.name, l.note]));
    expect(notes).toMatchObject({ onion: "1; 2", flour: "2 cups" });
  });

  it("a line already on the list is marked and un-ticked", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(tile(m.el, "Milk"));
    await pasteInto(m.el, "milk\neggs");
    const shown = rows(m.el);
    expect(shown[0]?.text).toContain("On the list");
    expect(shown[0]?.checked).toBe(false);
    expect(shown[1]?.checked).toBe(true);
    await click(button(dialogOf(m.el) as HTMLElement, "Add 1 item"));
    expect(queueTypes(store)).toEqual(["add", "add"]);
    expect((store.getQueue()[1] as AddOp).itemId).toBe(idOf("Eggs"));
  });

  it("un-ticking two lines and confirming adds only the other two", async () => {
    const { m, store } = await openAdd(REGULARS);
    await pasteInto(m.el, "milk\navocados\nbread\neggs");
    const boxes = dialogOf(m.el)?.querySelectorAll("input") as NodeListOf<HTMLInputElement>;
    await click(boxes[0] as HTMLInputElement);
    await click(boxes[2] as HTMLInputElement);
    expect(rows(m.el).map((r) => r.checked)).toEqual([false, true, false, true]);
    await click(button(dialogOf(m.el) as HTMLElement, "Add 2 items"));
    const ids = (store.getQueue() as AddOp[]).map((op) => op.itemId);
    expect(ids).toEqual([idOf("Avocados"), idOf("Eggs")]);
  });

  it("Cancel adds nothing", async () => {
    const { m, store } = await openAdd(REGULARS);
    await pasteInto(m.el, "milk\neggs");
    await click(button(dialogOf(m.el) as HTMLElement, "Cancel"));
    expect(dialogOf(m.el)).toBeNull();
    expect(store.getQueue()).toEqual([]);
  });

  it("a single line, even with a trailing line break, goes into the box", async () => {
    const { m } = await openAdd(REGULARS);
    const event = await pasteInto(m.el, "olive oil\n");
    expect(event.defaultPrevented).toBe(false);
    expect(dialogOf(m.el)).toBeNull();
  });

  it("merges duplicate lines into one row, keeping their notes", async () => {
    const { m, store } = await openAdd(REGULARS);
    await pasteInto(m.el, "eggs\nEggs\n2 eggs\n3 eggs");
    const shown = rows(m.el);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.text).toContain("Note: 2; 3");
    await click(button(dialogOf(m.el) as HTMLElement, "Add 1 item"));
    expect(queueTypes(store)).toEqual(["add"]);
    expect((store.getQueue()[0] as AddOp).note).toBe("2; 3");
  });

  it("strips bullets, list numbers and checkbox marks before parsing", async () => {
    const { m } = await openAdd(REGULARS);
    await pasteInto(
      m.el,
      "- milk\n\u2022 2 bread\n1. eggs\n2) [ ] oat milk\n\u2610 avocados\n[x] hummus\n\n   \n- [ ] 1/2 cup rice",
    );
    const shown = rows(m.el).map((r) => r.text);
    expect(shown).toEqual([
      "milk",
      "breadNote: 2",
      "eggs",
      "oat milk",
      "avocados",
      "hummus",
      expect.stringContaining("Note: 1/2 cup"),
    ]);
    expect(shown[6]).toContain("rice");
  });

  it("shows an over-long line disabled with the reason, and does not count it", async () => {
    const { m, store } = await openAdd(REGULARS);
    await pasteInto(m.el, `bread\n${"y".repeat(130)}\neggs`);
    const shown = rows(m.el);
    expect(shown).toHaveLength(3);
    expect(shown[1]).toMatchObject({ disabled: true, checked: false });
    expect(shown[1]?.text).toContain("too long (most 120 characters)");
    await click(button(dialogOf(m.el) as HTMLElement, "Add 2 items"));
    expect(queueTypes(store)).toEqual(["add", "add"]);
  });

  it("shows a line with nothing to match on as disabled", async () => {
    const { m } = await openAdd(REGULARS);
    await pasteInto(m.el, "bread\n...");
    const shown = rows(m.el);
    expect(shown[1]).toMatchObject({ disabled: true, checked: false });
    expect(shown[1]?.text).toContain("Nothing to add");
  });

  it("caps a paste at 100 lines and says so", async () => {
    const { m, store } = await openAdd(REGULARS);
    const many = Array.from({ length: 120 }, (_, i) => `thing ${String(i).padStart(3, "0")}`);
    await pasteInto(m.el, many.join("\n"));
    expect(rows(m.el)).toHaveLength(100);
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Only the first 100 lines are shown");
    await click(button(dialogOf(m.el) as HTMLElement, "Add 100 items"));
    expect(store.getQueue()).toHaveLength(100);
    // F19: the announcement waits for the 100 operations to reach the disk, however long that takes.
    await settleUntil(() => announced(m.el).includes("Added 100 items"));
    expect(announced(m.el)).toContain("Added 100 items");
  });

  it("no element has a style attribute and names show as text", async () => {
    const { m } = await openAdd(REGULARS);
    await pasteInto(m.el, "<b>bold</b> beans\n<img src=x>");
    expect(m.el.querySelectorAll("[style]")).toHaveLength(0);
    expect(dialogOf(m.el)?.querySelector("b, img")).toBeNull();
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("<b>bold</b> beans");
  });
});

describe("parsing", () => {
  it("cleans leading marks only", () => {
    expect(cleanPasteLine("  - [ ]  2 limes ")).toBe("2 limes");
    expect(cleanPasteLine("3. basil")).toBe("basil");
    expect(cleanPasteLine("1.5 litres water")).toBe("1.5 litres water");
    expect(cleanPasteLine("-")).toBe("-");
  });

  it("marks lines whose item is on the list", () => {
    const parsed = parsePaste(
      "milk\nbread",
      (key) => (key === "milk" ? "m" : undefined),
      (id) => id === "m",
    );
    expect(parsed.rows.map((r) => r.onList)).toEqual([true, false]);
    expect(parsed.truncated).toBe(false);
  });
});
