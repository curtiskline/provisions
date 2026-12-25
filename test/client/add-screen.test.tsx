import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddOp, RemoveOp } from "../../shared/ops.ts";
import { LONG_PRESS_MS } from "../../src/components/ItemGrid.tsx";
import { navigate } from "../../src/router.tsx";
import { OTHER_PHONE_WINDOW_MS } from "../../src/screens/AddScreen.tsx";
import {
  addRowButton,
  announced,
  detailName,
  dialogOf,
  gridNames,
  idOf,
  inAct,
  key,
  manyItems,
  openAdd,
  openLine,
  otherPhoneAdds,
  paste,
  pointer,
  queueTypes,
  resultRow,
  searchInput,
  tile,
  tiles,
  wait,
} from "./add-helpers.tsx";
import { button, cleanupMounted, click, settle, text, type } from "./app-helpers.tsx";
import { gatedDisk, itemRow } from "./helpers.ts";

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
  { name: "Avocados", days: 7 },
  { name: "Bread", days: 6 },
  { name: "Eggs", days: 5 },
  { name: "Oat milk", days: 1 },
];

describe("tapping a tile", () => {
  it("selects it with an add carrying the item ID; tapping again removes exactly that add", async () => {
    const { m, store } = await openAdd(REGULARS);
    expect(tile(m.el, "Milk").getAttribute("aria-pressed")).toBe("false");

    await click(tile(m.el, "Milk"));
    expect(tile(m.el, "Milk").getAttribute("aria-pressed")).toBe("true");
    const [add] = store.getQueue() as AddOp[];
    expect(queueTypes(store)).toEqual(["add"]);
    expect(add?.itemId).toBe(idOf("Milk"));
    expect(add?.note).toBe("");

    await click(tile(m.el, "Milk"));
    expect(tile(m.el, "Milk").getAttribute("aria-pressed")).toBe("false");
    expect(queueTypes(store)).toEqual(["add", "remove"]);
    expect((store.getQueue()[1] as RemoveOp).addIds).toEqual([add?.addId]);
    expect(store.getList()).toEqual([]);
  });

  it("a selected tile is marked by a check mark and its state, not by colour alone", async () => {
    const { m } = await openAdd(REGULARS);
    await click(tile(m.el, "Milk"));
    const selected = tile(m.el, "Milk");
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(selected.querySelector("svg")).not.toBeNull();
    expect(tile(m.el, "Eggs").querySelector("svg")).toBeNull();
  });

  it("a selected tile whose line has a note asks first and removes only when confirmed", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(tile(m.el, "Milk"));
    await inAct(() => void store.editLine(openLine(store, "Milk") as never, { note: "2 litres" }));
    expect(text(tile(m.el, "Milk"))).toContain("2 litres");
    const before = queueTypes(store);

    await click(tile(m.el, "Milk"));
    const dialog = dialogOf(m.el);
    expect(text(dialog as HTMLElement)).toContain("Remove Milk (2 litres) from the list?");
    expect(queueTypes(store)).toEqual(before);

    await click(button(dialog as HTMLElement, "Keep it"));
    expect(queueTypes(store)).toEqual(before);
    expect(tile(m.el, "Milk").getAttribute("aria-pressed")).toBe("true");

    await click(tile(m.el, "Milk"));
    await click(button(dialogOf(m.el) as HTMLElement, "Remove"));
    expect(queueTypes(store)).toEqual([...before, "remove"]);
    expect(store.getList()).toEqual([]);
  });

  it("an urgent line also asks first", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(tile(m.el, "Eggs"));
    await inAct(() => void store.editLine(openLine(store, "Eggs") as never, { urgent: true }));
    await click(tile(m.el, "Eggs"));
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Remove Eggs (urgent) from the list?");
    expect(queueTypes(store)).toEqual(["add", "edit"]);
  });

  it("a tile the other phone selected 300 ms ago treats a tap as an add, and the line stays", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await inAct(() => otherPhoneAdds(store, idOf("Hummus")));
    expect(tile(m.el, "Hummus").getAttribute("aria-pressed")).toBe("true");
    app.clock.ms += 300;

    await click(tile(m.el, "Hummus"));
    expect(queueTypes(store)).toEqual(["add"]);
    expect((store.getQueue()[0] as AddOp).itemId).toBe(idOf("Hummus"));
    expect(openLine(store, "Hummus")?.addIds).toHaveLength(2);
    expect(tile(m.el, "Hummus").getAttribute("aria-pressed")).toBe("true");
  });

  it("the same tap 1,100 ms after the other phone's add removes it", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await inAct(() => otherPhoneAdds(store, idOf("Hummus")));
    app.clock.ms += 1100;

    await click(tile(m.el, "Hummus"));
    expect(queueTypes(store)).toEqual(["remove"]);
    expect((store.getQueue()[0] as RemoveOp).addIds).toEqual(["other-add"]);
    expect(tile(m.el, "Hummus").getAttribute("aria-pressed")).toBe("false");
  });

  it("a tile selected by this screen is exempt: a quick second tap removes it", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await click(tile(m.el, "Bread"));
    app.clock.ms += 100;
    await click(tile(m.el, "Bread"));
    expect(queueTypes(store)).toEqual(["add", "remove"]);
  });

  it("a second tap before the first has reached disk removes what the first added", async () => {
    const gate = gatedDisk();
    const { m, store } = await openAdd(REGULARS, true, { openDisk: gate.open });
    gate.holding = true; // nothing lands on disk until released
    await click(tile(m.el, "Bread"));
    expect(gate.pending()).toBeGreaterThan(0);
    await click(tile(m.el, "Bread"));
    expect(queueTypes(store)).toEqual(["add", "remove"]); // not two adds
    expect(store.getList()).toEqual([]);
    gate.holding = false;
    while (gate.pending() > 0) gate.releaseOne();
    await settle(5);
    expect(tile(m.el, "Bread").getAttribute("aria-pressed")).toBe("false");
    expect(queueTypes(store)).toEqual(["add", "remove"]);
  });

  it("a tap on a tile that already has a line removes it once", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await inAct(() => void store.addItem(idOf("Eggs")));
    app.clock.ms += OTHER_PHONE_WINDOW_MS + 100; // no longer "just arrived from elsewhere"
    await click(tile(m.el, "Eggs"));
    expect(queueTypes(store)).toEqual(["add", "remove"]);
    expect(store.getList()).toEqual([]);
  });

  it("an item already on the list when the screen opened is not recent", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await click(tile(m.el, "Bread"));
    // Open the screen again with the line already there.
    await act(async () => navigate("/", { replace: true }));
    await act(async () => navigate("/add"));
    app.clock.ms += 10;
    await click(tile(m.el, "Bread"));
    expect(queueTypes(store)).toEqual(["add", "remove"]);
  });

  it("a tile whose only add is checked shows unselected, and a tap adds a new one", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await click(tile(m.el, "Eggs"));
    await inAct(() => void store.checkLine(openLine(store, "Eggs") as never));
    expect(tile(m.el, "Eggs").getAttribute("aria-pressed")).toBe("false");

    // F15: a tile that was just cleared by someone else ignores a tap for a second.
    app.clock.ms += 1100;
    await click(tile(m.el, "Eggs"));
    expect(queueTypes(store)).toEqual(["add", "check", "add"]);
    expect(tile(m.el, "Eggs").getAttribute("aria-pressed")).toBe("true");
    expect(openLine(store, "Eggs")?.addIds).toHaveLength(1);
  });

  it("shows how many lines are on the list", async () => {
    const { m } = await openAdd(REGULARS);
    expect(text(m.el)).toContain("0 on the list");
    await click(tile(m.el, "Milk"));
    await click(tile(m.el, "Eggs"));
    expect(text(m.el)).toContain("2 on the list");
  });
});

describe("tile positions", () => {
  it("do not move after an add, after a pull that changes purchase counts, or after a combine", async () => {
    const { m, store } = await openAdd(manyItems(12));
    const opening = gridNames(m.el);
    expect(opening).toHaveLength(12);

    await click(tile(m.el, "Item 04"));
    expect(gridNames(m.el)).toEqual(opening);

    // The other phone shopped: the last item now has more purchase days than anyone.
    await inAct(() =>
      store.transaction(() => {
        for (let d = 1; d <= 40; d++) {
          store.putPurchase({
            id: `late-${d}`,
            itemId: idOf("Item 12"),
            date: `2026-12-${String((d % 28) + 1).padStart(2, "0")}`,
          });
        }
        for (let d = 0; d < 5; d++) {
          store.putPurchase({
            id: `late-b-${d}`,
            itemId: idOf("Item 12"),
            date: `2026-0${d + 1}-15`,
          });
        }
      }),
    );
    expect(store.getGrid()[0]?.item.name).toBe("Item 12"); // a fresh grid would reorder...
    expect(gridNames(m.el)).toEqual(opening); // ...this one does not

    // And a brand new item arriving does not appear until the next open.
    await inAct(() =>
      store.transaction(() => {
        store.putItem(itemRow("fresh", "Fresh item"));
        store.putPurchase({ id: "fresh-1", itemId: "fresh", date: "2026-12-30" });
      }),
    );
    expect(gridNames(m.el)).toEqual(opening);
  });

  it("a combined-away item's tile shows as the survivor in the same place; the survivor's own slot closes up", async () => {
    const { m, store } = await openAdd(manyItems(8));
    await inAct(() => void store.combineItems(idOf("Item 03"), idOf("Item 06")));
    expect(gridNames(m.el)).toEqual([
      "Item 01",
      "Item 02",
      "Item 06",
      "Item 04",
      "Item 05",
      "Item 07",
      "Item 08",
    ]);
  });

  it("an item marked don't suggest after the screen opened keeps its tile until the next open", async () => {
    const { m, store } = await openAdd(manyItems(6));
    await inAct(() => void store.setDontSuggest(idOf("Item 02"), true));
    expect(gridNames(m.el)).toContain("Item 02");
    await act(async () => navigate("/", { replace: true }));
    await act(async () => navigate("/add"));
    expect(gridNames(m.el)).not.toContain("Item 02");
  });

  it("show up to 60 tiles, three to a row", async () => {
    const { m } = await openAdd(manyItems(70));
    expect(tiles(m.el)).toHaveLength(60);
    expect(m.el.querySelector("ul.grid-cols-3")).not.toBeNull();
  });
});

describe("the return control", () => {
  it("goes back to the list", async () => {
    const { m } = await openAdd(REGULARS);
    expect(window.location.pathname).toBe("/add");
    await click(button(m.el, "Back to the list"));
    await settle();
    expect(window.location.pathname).toBe("/");
  });
});

describe("search", () => {
  it("does not take focus when the screen opens", async () => {
    const { m } = await openAdd(REGULARS);
    expect(document.activeElement).not.toBe(searchInput(m.el));
    const input = searchInput(m.el);
    expect(input.getAttribute("enterkeyhint")).toBe("done");
    expect(input.getAttribute("autocapitalize")).toBe("none");
    expect(input.getAttribute("autocorrect")).toBe("off");
    expect(input.type).toBe("search");
  });

  it("typing 'hu' lists Hummus; choosing it adds by ID, clears the box, keeps focus and announces", async () => {
    const { m, store } = await openAdd(REGULARS);
    const input = searchInput(m.el);
    await act(async () => input.focus());
    await type(input, "hu");
    expect(tiles(m.el).map((b) => b.textContent)).toEqual(["Hummus"]);
    expect(m.el.querySelector("ul.grid-cols-3")).toBeNull();

    await click(resultRow(m.el, "Hummus"));
    const [add] = store.getQueue() as AddOp[];
    expect(queueTypes(store)).toEqual(["add"]);
    expect(add?.itemId).toBe(idOf("Hummus"));
    expect(add?.note).toBe("");
    expect(searchInput(m.el).value).toBe("");
    expect(document.activeElement).toBe(searchInput(m.el));
    expect(m.el.querySelector("ul.grid-cols-3")).not.toBeNull();
    expect(announced(m.el)).toContain("Added Hummus");
  });

  it("'2 avocados' finds Avocados and adds it with the note '2'", async () => {
    const { m, store } = await openAdd(REGULARS);
    await type(searchInput(m.el), "2 avocados");
    expect(text(resultRow(m.el, "Avocados"))).toContain("Note: 2");
    await click(resultRow(m.el, "Avocados"));
    const [add] = store.getQueue() as AddOp[];
    expect(add?.itemId).toBe(idOf("Avocados"));
    expect(add?.note).toBe("2");
    expect(openLine(store, "Avocados")?.note).toBe("2");
  });

  it("a result already on the list adds nothing without a quantity", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(tile(m.el, "Hummus"));
    await type(searchInput(m.el), "hummus");
    expect(text(resultRow(m.el, "Hummus"))).toContain("On the list");
    expect(resultRow(m.el, "Hummus").getAttribute("aria-pressed")).toBe("true");

    await click(resultRow(m.el, "Hummus"));
    expect(queueTypes(store)).toEqual(["add"]);
    expect(searchInput(m.el).value).toBe("");
    expect(text(m.el)).toContain("Hummus is already on the list");
  });

  it("with a quantity typed it adds the note to the line as a second add the list joins", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(tile(m.el, "Hummus"));
    await type(searchInput(m.el), "2 hummus");
    await click(resultRow(m.el, "Hummus"));
    expect(queueTypes(store)).toEqual(["add", "add"]);
    expect((store.getQueue()[1] as AddOp).note).toBe("2");
    expect(openLine(store, "Hummus")?.addIds).toHaveLength(2);
    expect(openLine(store, "Hummus")?.note).toBe("2");
  });

  it("a name with no match offers Add for the typed text and creates the item", async () => {
    const { m, store } = await openAdd(REGULARS);
    await type(searchInput(m.el), "cheddar");
    expect(addRowButton(m.el)?.textContent).toContain("cheddar");
    await click(addRowButton(m.el));
    const [add] = store.getQueue() as AddOp[];
    expect(add?.name).toBe("cheddar");
    expect(add?.itemId).not.toBe("");
    expect(store.getList().map((l) => l.name)).toEqual(["cheddar"]);
    expect(searchInput(m.el).value).toBe("");
    expect(text(m.el)).toContain("Added cheddar");
  });

  it("'Oat' offers the Oat milk match and Add Oat", async () => {
    const { m, store } = await openAdd(REGULARS);
    await type(searchInput(m.el), "Oat");
    expect(resultRow(m.el, "Oat milk")).toBeTruthy();
    expect(addRowButton(m.el)?.textContent).toContain("Oat");
    await click(addRowButton(m.el));
    expect((store.getQueue()[0] as AddOp).name).toBe("Oat");
  });

  it("does not offer Add when the typed text is an existing item", async () => {
    const { m } = await openAdd(REGULARS);
    await type(searchInput(m.el), "milk");
    expect(addRowButton(m.el)).toBeNull();
  });

  it("Enter takes the exact match when there is one", async () => {
    const { m, store } = await openAdd(REGULARS);
    await type(searchInput(m.el), "eggs");
    await key(searchInput(m.el), { key: "Enter" });
    expect(queueTypes(store)).toEqual(["add"]);
    expect((store.getQueue()[0] as AddOp).itemId).toBe(idOf("Eggs"));
    expect(searchInput(m.el).value).toBe("");
  });

  it("Enter with no exact match takes the first result shown", async () => {
    const { m, store } = await openAdd(REGULARS);
    await type(searchInput(m.el), "Oat");
    await key(searchInput(m.el), { key: "Enter" });
    expect(queueTypes(store)).toEqual(["add"]);
    expect((store.getQueue()[0] as AddOp).itemId).toBe(idOf("Oat milk"));
    expect((store.getQueue()[0] as AddOp).name).toBeUndefined();
  });

  it("Enter with no results adds the typed text as a new item", async () => {
    const { m, store } = await openAdd(REGULARS);
    await type(searchInput(m.el), "Zucchini");
    await key(searchInput(m.el), { key: "Enter" });
    expect((store.getQueue()[0] as AddOp).name).toBe("Zucchini");
  });

  it("shows the limit inline for a name that is too long and adds nothing", async () => {
    const { m, store } = await openAdd(REGULARS);
    await type(searchInput(m.el), "x".repeat(130));
    await click(addRowButton(m.el));
    expect(text(m.el)).toContain("too long (most 120 characters)");
    expect(store.getQueue()).toEqual([]);
    expect(searchInput(m.el).value).toHaveLength(130);
  });

  it("a search result opens details from its trailing control", async () => {
    const { m } = await openAdd(REGULARS);
    await type(searchInput(m.el), "oat");
    await click(button(m.el, "Details for Oat milk"));
    expect(detailName(m.el)).toBe("Oat milk");
  });
});

describe("pasting into the box", () => {
  it("a single line goes into the box, not the review sheet", async () => {
    const { m } = await openAdd(REGULARS);
    const event = await paste(searchInput(m.el), "just one line");
    expect(event.defaultPrevented).toBe(false);
    expect(dialogOf(m.el)).toBeNull();
  });
});

describe("long press and the other ways to details", () => {
  it("a long press opens item details and does not add", async () => {
    const { m, store } = await openAdd(REGULARS);
    const milk = tile(m.el, "Milk");
    await pointer(milk, "pointerdown");
    await wait(LONG_PRESS_MS + 60);
    expect(detailName(m.el)).toBe("Milk");
    await pointer(milk, "pointerup");
    await click(milk); // the click that follows the lift
    expect(queueTypes(store)).toEqual([]);
  });

  it("a short press is a tap, and a press that moves is not a long press", async () => {
    const { m, store } = await openAdd(REGULARS);
    const eggs = tile(m.el, "Eggs");
    await pointer(eggs, "pointerdown");
    await pointer(eggs, "pointermove", { x: 10, y: 60 });
    await wait(LONG_PRESS_MS + 60);
    expect(dialogOf(m.el)).toBeNull();
    await pointer(eggs, "pointerup");
    await click(eggs);
    expect(queueTypes(store)).toEqual(["add"]);
  });

  it("tiles carry the classes that keep the browser's selection and callout away", async () => {
    const { m } = await openAdd(REGULARS);
    const cls = tile(m.el, "Milk").className;
    expect(cls).toContain("select-none");
    expect(cls).toContain("touch-manipulation");
  });

  it("the Details button on a tile opens details", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Bread"));
    expect(detailName(m.el)).toBe("Bread");
    expect(queueTypes(store)).toEqual([]);
  });

  it("the context-menu key and Shift+F10 open details", async () => {
    const { m } = await openAdd(REGULARS);
    await key(tile(m.el, "Eggs"), { key: "ContextMenu" });
    expect(dialogOf(m.el)).not.toBeNull();
    await click(button(dialogOf(m.el) as HTMLElement, "Close"));
    expect(dialogOf(m.el)).toBeNull();
    await key(tile(m.el, "Eggs"), { key: "F10", shiftKey: true });
    expect(dialogOf(m.el)).not.toBeNull();
  });
});

describe("states", () => {
  it("with no history it shows the search box and a hint, and no grid frame", async () => {
    const { m } = await openAdd([]);
    expect(text(m.el)).toContain(
      "Type an item to add it. Your regulars will appear here as you shop.",
    );
    expect(searchInput(m.el)).not.toBeNull();
    expect(m.el.querySelector("ul")).toBeNull();
  });

  it("a fresh, set-up list: typing offers the item and adds it, with no tiles", async () => {
    const { m, store } = await openAdd([]);
    expect(tiles(m.el)).toHaveLength(0);
    await type(searchInput(m.el), "oat milk");
    expect(addRowButton(m.el)?.textContent).toContain("oat milk");
    await click(addRowButton(m.el));
    expect(openLine(store, "oat milk")).toBeDefined();
    expect(queueTypes(store)).toContain("add");
    expect(announced(m.el)).toContain("Added oat milk");
  });

  it("on a server nobody has set up, it shows the hint instead of loading and typing adds an item that waits on this phone", async () => {
    const { m, app, store } = await openAdd([], false);
    expect(text(m.el)).toContain("Loading");
    await act(async () => app.engine.set({ state: "server-problem", problemReason: "empty" }));
    expect(text(m.el)).not.toContain("Loading");
    expect(text(m.el)).toContain("Type an item to add it");
    await type(searchInput(m.el), "oat milk");
    await click(addRowButton(m.el));
    expect(openLine(store, "oat milk")).toBeDefined();
    expect(queueTypes(store)).toContain("add");
  });

  it("on a phone that has synced before, 'empty' changes nothing on the add screen", async () => {
    const { m, app } = await openAdd(REGULARS);
    await act(async () => app.engine.set({ state: "server-problem", problemReason: "empty" }));
    expect(gridNames(m.el)).toContain("Milk");
    expect(text(m.el)).toContain("Server problem");
    expect(text(m.el)).not.toContain("Not set up");
  });

  it("before the first pull it says it is loading, not the hint", async () => {
    const { m } = await openAdd(REGULARS, false);
    expect(text(m.el)).toContain("Loading");
    expect(text(m.el)).not.toContain("Type an item to add it");
    expect(m.el.querySelector("ul")).toBeNull();
  });
});

describe("rendering", () => {
  it("no element has a style attribute, with a sheet open", async () => {
    const { m } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Milk"));
    expect(m.el.querySelectorAll("[style]")).toHaveLength(0);
  });

  it("a name containing <b> renders as text", async () => {
    const { m } = await openAdd([{ name: "<b>bold</b> beans", days: 3 }, "Milk"]);
    expect(m.el.querySelector("b")).toBeNull();
    expect(gridNames(m.el)).toContain("<b>bold</b> beans");
  });

  it("tiles stay readable at the largest text size: a minimum height, wrapping, no truncation", async () => {
    const { m } = await openAdd([
      { name: "Extra long name for a very large bag of rolled oats", days: 3 },
    ]);
    const cls = tiles(m.el)[0]?.className ?? "";
    expect(cls).toMatch(/\bmin-h-(1[4-9]|[2-9]\d)\b/); // at least 56px
    expect(cls).toContain("break-words");
    expect(m.el.innerHTML).not.toContain("truncate");
    expect(m.el.querySelector(".truncate")).toBeNull();
  });
});
