// Code-review fixes in the screens: taps that land after the screen moved, the overnight timer,
// questions that close themselves, and notices that wait for the disk.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatStamp } from "../../shared/clock.ts";
import { AppProvider } from "../../src/app-context.tsx";
import { SearchBox } from "../../src/components/SearchBox.tsx";
import { nextClearBoundary, useSteadyList } from "../../src/components/useSteadyList.ts";
import { Sheet } from "../../src/ui/Sheet.tsx";
import {
  announced,
  detailName,
  dialogOf,
  idOf,
  openAdd,
  openLine,
  otherPhoneAdds,
  pointerTap,
  queueTypes,
  resultRow,
  searchInput,
  tile,
} from "./add-helpers.tsx";
import {
  button,
  cleanupMounted,
  click,
  makeApp,
  mount,
  settle,
  text,
  type,
} from "./app-helpers.tsx";
import { addRow, gatedDisk, START, testClock } from "./helpers.ts";
import { FakeTimers, renderList, rowButton, seedStore } from "./list-helpers.tsx";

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

describe("a second tap while the list moves under the finger (F3)", () => {
  it("on the list: a pointer tap 150 ms after a check is ignored, one at 400 ms is honoured", async () => {
    const { app, m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
      s.addText("Eggs");
    });
    const checks = () => store.getQueue().filter((op) => op.type === "check").length;
    await pointerTap(rowButton(m.el, "Milk"));
    expect(checks()).toBe(1);
    app.clock.ms += 150;
    await pointerTap(rowButton(m.el, "Hummus"));
    expect(checks()).toBe(1);
    app.clock.ms += 250; // 400 ms after the first
    await pointerTap(rowButton(m.el, "Hummus"));
    expect(checks()).toBe(2);
  });

  it("on the list: a quick tap somewhere else is a different row and is honoured", async () => {
    const { app, m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
      s.addText("Eggs");
    });
    const checks = () => store.getQueue().filter((op) => op.type === "check").length;
    const downAt = (x: number, y: number) =>
      window.dispatchEvent(new MouseEvent("pointerdown", { clientX: x, clientY: y }));
    downAt(100, 100);
    await pointerTap(rowButton(m.el, "Milk"));
    expect(checks()).toBe(1);
    app.clock.ms += 150;
    downAt(100, 230); // two rows further down
    await pointerTap(rowButton(m.el, "Eggs"));
    expect(checks()).toBe(2);
    app.clock.ms += 50;
    downAt(104, 236); // the same spot again, straight away: a double tap
    await pointerTap(rowButton(m.el, "Hummus"));
    expect(checks()).toBe(2);
  });

  it("on the list: a keyboard activation is never held back", async () => {
    const { app, m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
    });
    await pointerTap(rowButton(m.el, "Milk"));
    app.clock.ms += 10;
    await click(rowButton(m.el, "Hummus")); // detail 0: Enter or Space on a focused row
    expect(store.getQueue().filter((op) => op.type === "check")).toHaveLength(2);
  });

  it("on Add: choosing a search result, then a tap on the grid that replaced it", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await type(searchInput(m.el), "milk");
    await pointerTap(resultRow(m.el, "Milk"));
    expect(queueTypes(store)).toEqual(["add"]);
    expect(searchInput(m.el).value).toBe("");

    app.clock.ms += 150;
    await pointerTap(tile(m.el, "Hummus"));
    expect(queueTypes(store)).toEqual(["add"]); // the second tap was meant for the result row
    expect(tile(m.el, "Hummus").getAttribute("aria-pressed")).toBe("false");

    app.clock.ms += 250;
    await pointerTap(tile(m.el, "Hummus"));
    expect(queueTypes(store)).toEqual(["add", "add"]);
  });

  it("on Add: a second tap on a SELECTED tile does not silently remove it", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await click(tile(m.el, "Bread"));
    await type(searchInput(m.el), "milk");
    await pointerTap(resultRow(m.el, "Milk"));
    app.clock.ms += 100;
    await pointerTap(tile(m.el, "Bread"));
    expect(queueTypes(store)).toEqual(["add", "add"]);
    expect(tile(m.el, "Bread").getAttribute("aria-pressed")).toBe("true");
  });

  it("on Add: tapping tile after tile is not held back (the grid does not move)", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await pointerTap(tile(m.el, "Milk"));
    app.clock.ms += 100;
    await pointerTap(tile(m.el, "Eggs"));
    expect(queueTypes(store)).toEqual(["add", "add"]);
  });
});

describe("a tile the other phone just cleared (F15)", () => {
  it("a tap within a second is ignored, and after a second it adds", async () => {
    const { m, store, app } = await openAdd(REGULARS);
    await act(async () => otherPhoneAdds(store, idOf("Hummus")));
    await settle(3);
    app.clock.ms += 5000; // not recent any more
    expect(tile(m.el, "Hummus").getAttribute("aria-pressed")).toBe("true");

    // The other phone removes it.
    await act(async () => {
      store.transaction(() =>
        store.putAdd(
          addRow("other-add", idOf("Hummus"), { removedStamp: formatStamp(START + 1, 0, "other") }),
        ),
      );
    });
    await settle(3);
    expect(tile(m.el, "Hummus").getAttribute("aria-pressed")).toBe("false");
    const before = queueTypes(store);

    app.clock.ms += 300;
    await click(tile(m.el, "Hummus")); // meant to remove it: must not add it back
    expect(queueTypes(store)).toEqual(before);
    expect(tile(m.el, "Hummus").getAttribute("aria-pressed")).toBe("false");

    app.clock.ms += 800; // 1,100 ms after
    await click(tile(m.el, "Hummus"));
    expect(queueTypes(store)).toEqual([...before, "add"]);
  });
});

describe("a question that closed itself (F14)", () => {
  it("does not come back when the item is added again", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(tile(m.el, "Milk"));
    await inActEdit(store);
    await click(tile(m.el, "Milk"));
    expect(text(dialogOf(m.el) as HTMLElement)).toContain("Remove Milk");

    // The line vanishes (the other phone removed it): the question closes.
    await act(async () => void store.removeLine(openLine(store, "Milk") as never));
    await settle(3);
    expect(dialogOf(m.el)).toBeNull();

    // Added again: it must not ask a question nobody asked.
    await act(async () => void store.addItem(idOf("Milk"), { note: "2" }));
    await settle(3);
    expect(dialogOf(m.el)).toBeNull();
  });
});

async function inActEdit(store: Awaited<ReturnType<typeof openAdd>>["store"]) {
  await act(async () => void store.editLine(openLine(store, "Milk") as never, { urgent: true }));
  await settle(3);
}

describe("notices wait for the disk (F19)", () => {
  it("'Added N items' after a paste shows only once the items are saved", async () => {
    const gate = gatedDisk();
    const { m, store } = await openAdd(REGULARS, true, { openDisk: gate.open });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => "flour\nrice" } });
    await act(async () => void searchInput(m.el).dispatchEvent(event));
    gate.holding = true;
    await click(button(dialogOf(m.el) as HTMLElement, "Add 2 items"));
    expect(store.getQueue()).toHaveLength(2);
    expect(announced(m.el)).not.toContain("Added 2 items");
    gate.holding = false;
    await act(async () => gate.releaseOne());
    await settle(5);
    expect(announced(m.el)).toContain("Added 2 items");
  });

  it("'Renamed to ...' from the details sheet shows only once the rename is saved", async () => {
    const gate = gatedDisk();
    const { m } = await openAdd(REGULARS, true, { openDisk: gate.open });
    await click(button(m.el, "Details for Milk"));
    const field = dialogOf(m.el)?.querySelector("input:not([role='switch'])") as HTMLInputElement;
    await type(field, "Whole milk");
    gate.holding = true;
    await click(button(dialogOf(m.el) as HTMLElement, "Save"));
    expect(announced(m.el)).not.toContain("Renamed");
    gate.holding = false;
    await act(async () => gate.releaseOne());
    await settle(5);
    expect(announced(m.el)).toContain("Renamed to Whole milk");
  });
});

describe("a name with nothing in it (F18)", () => {
  it("the details sheet says so and does not claim a rename", async () => {
    const { m, store } = await openAdd(REGULARS);
    await click(button(m.el, "Details for Milk"));
    const field = dialogOf(m.el)?.querySelector("input:not([role='switch'])") as HTMLInputElement;
    await type(field, "!!!");
    await click(button(dialogOf(m.el) as HTMLElement, "Save"));
    expect(queueTypes(store)).toEqual([]);
    expect(dialogOf(m.el)).not.toBeNull();
    expect(text(dialogOf(m.el) as HTMLElement)).toMatch(/letter or number/i);
    expect(detailName(m.el)).toBe("!!!");
    expect(announced(m.el)).not.toContain("Renamed");
  });
});

function TimerProbe({ timers }: { timers: FakeTimers }) {
  useSteadyList({ timers });
  return null;
}

describe("the overnight timer when clocks change (F13)", () => {
  // Berlin, 2026: clocks go back on 25 Oct (01:00 UTC) and forward on 29 Mar (01:00 UTC).
  const FALL_BACK = Date.UTC(2026, 9, 25, 1);
  const SPRING_FORWARD = Date.UTC(2026, 2, 29, 1);
  const fallBack = (ms: number) => (ms >= FALL_BACK ? 60 : 120);
  const springForward = (ms: number) => (ms >= SPRING_FORWARD ? 120 : 60);

  it("finds 04:00 local across a fall-back and a spring-forward", () => {
    // 24 Oct 14:00 local (12:00 UTC): the next 04:00 is 04:00 CET = 03:00 UTC on 25 Oct (15 h away).
    expect(
      nextClearBoundary({ nowMs: Date.UTC(2026, 9, 24, 12), utcOffsetMinutes: fallBack }),
    ).toBe(Date.UTC(2026, 9, 25, 3));
    // 28 Mar 13:00 local: the next 04:00 is 04:00 CEST = 02:00 UTC on 29 Mar (13 h away).
    expect(
      nextClearBoundary({ nowMs: Date.UTC(2026, 2, 28, 12), utcOffsetMinutes: springForward }),
    ).toBe(Date.UTC(2026, 2, 29, 2));
    // Just after a boundary the next one is the day after, never the one just passed.
    const after = Date.UTC(2026, 9, 25, 3, 0, 1);
    expect(nextClearBoundary({ nowMs: after, utcOffsetMinutes: fallBack })).toBe(
      Date.UTC(2026, 9, 26, 3),
    );
    // Exactly on it: strictly later.
    const on = Date.UTC(2026, 9, 25, 3);
    expect(nextClearBoundary({ nowMs: on, utcOffsetMinutes: fallBack })).toBe(
      Date.UTC(2026, 9, 26, 3),
    );
  });

  it("the hook sleeps until the real boundary, and after a fire never sets a timer under a minute", async () => {
    const clock = testClock(Date.UTC(2026, 9, 24, 12));
    clock.utcOffsetMinutes = fallBack;
    const { store } = await seedStore((s) => void s.addText("Milk"), { clock });
    const app = makeApp({ store });
    await act(async () => void (await app.session.start()));
    const timers = new FakeTimers();
    await mount(
      <AppProvider services={app.services}>
        <TimerProbe timers={timers} />
      </AppProvider>,
    );
    const fifteenHours = 15 * 3_600_000;
    expect(timers.delays).toContain(fifteenHours);

    clock.ms += fifteenHours;
    await timers.advance(fifteenHours);
    const after = timers.delays.slice(timers.delays.indexOf(fifteenHours) + 1);
    expect(after.length).toBeGreaterThan(0);
    expect(Math.min(...after)).toBeGreaterThanOrEqual(60_000);
    // And it is the next 04:00 (a day later), not an hour away.
    expect(after).toContain(24 * 3_600_000);
  });
});

describe("the sheet (missing tests)", () => {
  it("takes a history entry while open: the back gesture closes it", async () => {
    const onClose = vi.fn();
    const before = history.length;
    await mount(
      <Sheet open onClose={onClose} title="A sheet">
        <p>Hello</p>
      </Sheet>,
    );
    expect(history.length).toBe(before + 1);
    expect(history.state).toMatchObject({ sheet: expect.any(Number) });
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(dialog.open).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a tap on the backdrop closes it, a tap inside does not", async () => {
    const onClose = vi.fn();
    await mount(
      <Sheet open onClose={onClose} title="A sheet">
        <p>Hello</p>
      </Sheet>,
    );
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    await click(dialog.querySelector("p"));
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
    await click(dialog); // the click lands on the dialog element itself: the backdrop
    expect(dialog.open).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Enter in the search box (missing test)", () => {
  it("does not submit while an input method is composing", async () => {
    const onEnter = vi.fn();
    const m = await mount(
      <SearchBox
        value="mi"
        onChange={() => undefined}
        onEnter={onEnter}
        onPasteLines={() => undefined}
        inputRef={{ current: null }}
      />,
    );
    const input = m.el.querySelector("input") as HTMLInputElement;
    const press = (init: KeyboardEventInit) =>
      act(async () => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
        );
      });
    await press({ isComposing: true });
    expect(onEnter).not.toHaveBeenCalled();
    await press({});
    expect(onEnter).toHaveBeenCalledTimes(1);
  });
});
