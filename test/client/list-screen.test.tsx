import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../src/app-context.tsx";
import { LineRow, sameLine } from "../../src/components/LineRow.tsx";
import { useSteadyList } from "../../src/components/useSteadyList.ts";
import { StoreError } from "../../src/data/store.ts";
import { button, cleanupMounted, click, makeApp, mount, settle, text } from "./app-helpers.tsx";
import {
  editButton,
  editDialog,
  FakeTimers,
  fire,
  lineOf,
  opsOf,
  renderList,
  rowButton,
  rowNames,
  seedStore,
  tap,
} from "./list-helpers.tsx";

beforeEach(() => {
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

describe("a list nobody has set up yet", () => {
  const notSetUp = { state: "server-problem", problemReason: "empty" } as const;

  it("says so plainly, names the command and promises nothing is lost, instead of loading forever", async () => {
    const { m, app } = await renderList(() => undefined, { initialised: false });
    expect(text(m.el)).toContain("Loading the list");
    await act(async () => app.engine.set(notSetUp));
    expect(text(m.el)).toContain("This list is not set up yet");
    expect(text(m.el)).toContain("node scripts/admin.ts init");
    expect(text(m.el)).toContain("kept on this phone and sent once it is set up");
    expect(text(m.el)).not.toContain("Loading the list");
    expect(text(m.el)).toContain("Not set up");
    expect(text(m.el)).not.toContain("Server problem");
    expect(m.el.querySelector("footer a[href='/add']")?.textContent).toBe("Add items");
  });

  it("a phone that has synced before hears 'empty' as an ordinary server problem, with no panel and its list kept", async () => {
    const { m, app } = await renderList((s) => void s.addText("Milk"));
    await act(async () => app.engine.set(notSetUp));
    expect(text(m.el)).toContain("Server problem");
    expect(text(m.el)).not.toContain("Not set up");
    expect(text(m.el)).not.toContain("not set up yet");
    expect(text(m.el)).not.toContain("admin.ts init");
    expect(rowNames(m.el)).toEqual(["Milk"]);
  });

  it("other server problems keep the old wording and no panel", async () => {
    const { m, app } = await renderList(() => undefined);
    await act(async () =>
      app.engine.set({ state: "server-problem", problemReason: "unavailable" }),
    );
    expect(text(m.el)).toContain("Server problem");
    expect(text(m.el)).not.toContain("not set up yet");
  });

  it("adding and checking items still work and queue, with the panel above the lines", async () => {
    const { m, app, store } = await renderList((s) => void s.addText("Milk"), {
      initialised: false,
    });
    await act(async () => app.engine.set(notSetUp));
    expect(rowNames(m.el)).toEqual(["Milk"]);
    expect(text(m.el)).toContain("This list is not set up yet");
    await tap(rowButton(m.el, "Milk"));
    expect(opsOf(store, "check")).toHaveLength(1);
    expect(opsOf(store, "add")).toHaveLength(1);
  });

  it("the panel goes away when a later sync answers ok", async () => {
    const { m, app } = await renderList(() => undefined, { initialised: false });
    await act(async () => app.engine.set(notSetUp));
    expect(text(m.el)).toContain("not set up yet");
    await act(async () => app.engine.set({ state: "idle", problemReason: null }));
    expect(text(m.el)).not.toContain("not set up yet");
  });
});

describe("what the list shows", () => {
  it("lines render in view order with urgent first", async () => {
    const { m } = await renderList((store) => {
      store.addText("Milk");
      store.addText("Hummus");
      store.addText("Chips", { urgent: true });
    });
    expect(rowNames(m.el)[0]).toBe("Chips");
    expect(rowNames(m.el)).toHaveLength(3);
  });

  it("shows the app name, the status area, settings and an always-visible Add link", async () => {
    const { m } = await renderList((store) => void store.addText("Milk"));
    expect(m.el.querySelector("h1")?.textContent).toBe("Provisions");
    expect(m.el.querySelector("footer a[href='/add']")?.textContent).toBe("Add items");
    expect(button(m.el, /^Settings/)).not.toBeNull();
  });

  it("the urgent state is announced and visible without colour", async () => {
    const { m } = await renderList((store) => {
      store.addText("Milk");
      store.editLine(lineOf(store, "Milk") as never, { note: "2 litres", urgent: true });
    });
    const label = rowButton(m.el, "Milk").getAttribute("aria-label");
    expect(label).toBe("Milk, urgent, 2 litres. Check off");
    expect(rowButton(m.el, "Milk").textContent).toContain("Urgent");
    expect(rowButton(m.el, "Milk").querySelector("svg")).not.toBeNull();
  });

  it("with no lines the empty message and an Add route show", async () => {
    const { m } = await renderList(() => undefined);
    expect(text(m.el)).toContain("Nothing on the list");
    expect(m.el.querySelectorAll("a[href='/add']").length).toBe(2);
    expect(text(m.el)).not.toContain("Loading the list");
  });

  it("only checked lines: shows them with an All done note", async () => {
    const { m } = await renderList((store) => {
      store.addText("Milk");
      store.checkLine(lineOf(store, "Milk") as never);
    });
    expect(text(m.el)).toContain("All done");
    expect(text(m.el)).toContain("Checked");
    expect(rowNames(m.el)).toEqual(["Milk"]);
    expect(text(m.el)).not.toContain("Nothing on the list");
  });

  it("does not flash empty before the first pull or while catching up", async () => {
    const first = await renderList(() => undefined, { initialised: false });
    expect(text(first.m.el)).toContain("Loading the list");
    expect(text(first.m.el)).not.toContain("Nothing on the list");
    await cleanupMounted();

    const { store } = await seedStore(() => undefined);
    const app = makeApp({ store });
    app.engine.set({ catchingUp: true });
    const { renderApp } = await import("./app-helpers.tsx");
    const m = await renderApp(app);
    expect(text(m.el)).toContain("Loading the list");
    expect(text(m.el)).not.toContain("Nothing on the list");
    app.engine.set({ catchingUp: false });
    await settle();
    expect(text(m.el)).toContain("Nothing on the list");
  });

  it("the chip shows Offline and the waiting count", async () => {
    const { m, app, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
    });
    const waiting = store.getSnapshot().queueLength;
    expect(waiting).toBe(2);
    await act(async () => app.engine.set({ state: "offline", online: false }));
    expect(m.el.querySelector("header [role=status]")?.textContent).toBe(
      "Offline · 2 changes waiting",
    );
  });

  it("signed out: a Sign in to sync banner calls the session's sign-in", async () => {
    const { m, app } = await renderList((s) => void s.addText("Milk"));
    const show = vi.spyOn(app.session, "showSignIn").mockImplementation(() => undefined);
    expect(m.el.querySelector("main button")?.textContent).not.toBe("Sign in to sync");
    await act(async () => app.engine.set({ state: "signed-out" }));
    const banner = [...m.el.querySelectorAll("main button")].find(
      (b) => b.textContent === "Sign in to sync",
    );
    await click(banner ?? null);
    expect(show).toHaveBeenCalledTimes(1);
  });
});

describe("checking off", () => {
  it("tapping a row moves it to the checked section; tapping it there returns it", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
    });
    await tap(rowButton(m.el, "Milk"));
    expect(opsOf(store, "check")).toHaveLength(1);
    const sections = m.el.querySelectorAll("ul");
    expect(sections).toHaveLength(2);
    expect(rowNames(sections[0] as HTMLElement)).toEqual(["Hummus"]);
    expect(rowNames(sections[1] as HTMLElement)).toEqual(["Milk"]);
    expect(rowButton(m.el, "Milk").className).not.toBe("");
    expect(rowButton(m.el, "Milk").querySelector(".line-through")).not.toBeNull();

    await tap(rowButton(m.el, "Milk"));
    expect(opsOf(store, "uncheck")).toHaveLength(1);
    expect(store.getList().every((l) => l.kind === "open")).toBe(true);
    expect(m.el.querySelectorAll("ul")).toHaveLength(1);
  });

  it("checking a line made of two adds queues one check with both add IDs", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Milk");
    });
    const shown = lineOf(store, "Milk");
    expect(shown.addIds).toHaveLength(2);
    await tap(rowButton(m.el, "Milk"));
    const checks = opsOf(store, "check");
    expect(checks).toHaveLength(1);
    expect([...(checks[0]?.addIds ?? [])].sort()).toEqual([...shown.addIds].sort());
  });

  it("a second add arriving mid-touch is not swept up by the check", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    const original = lineOf(store, "Milk").addIds;
    const milk = rowButton(m.el, "Milk");

    await fire(milk, "pointerdown");
    // The other phone's add lands while the finger is down: the screen must not have moved.
    await act(async () => {
      store.addItem(lineOf(store, "Milk").itemId);
      await store.whenPersisted();
    });
    expect(lineOf(store, "Milk").addIds).toHaveLength(2);
    expect(rowNames(m.el)).toEqual(["Milk"]);
    await fire(milk, "pointerup");
    await act(async () => {
      milk.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle(3);

    const checks = opsOf(store, "check");
    expect(checks).toHaveLength(1);
    expect(checks[0]?.addIds).toEqual(original);
    // The new add stays as a line of its own: the item is still open, with one add.
    const after = store.getList();
    const open = after.find((l) => l.kind === "open" && l.name === "Milk");
    expect(open?.addIds).toHaveLength(1);
    expect(open?.addIds).not.toContain(original[0]);
    expect(m.el.querySelectorAll("ul")).toHaveLength(2);
  });

  it("un-checking sends exactly the checks that were showing", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Milk");
      s.checkLine(lineOf(s, "Milk") as never);
    });
    const shown = lineOf(store, "Milk");
    expect(shown.kind).toBe("checked");
    await tap(rowButton(m.el, "Milk"));
    const unchecks = opsOf(store, "uncheck");
    expect(unchecks).toHaveLength(1);
    if (shown.kind !== "checked") throw new Error("unreachable");
    expect(unchecks[0]?.targets).toEqual(shown.checks);
    expect(shown.checks).toHaveLength(2);
  });

  it("a checked row offers no edit control; an open one does, apart from the check button", async () => {
    const { m, store } = await renderList((s) => {
      s.addText("Milk");
      s.addText("Hummus");
      s.checkLine(lineOf(s, "Hummus") as never);
    });
    expect(editButton(m.el, "Hummus")).toBeNull();
    const edit = editButton(m.el, "Milk");
    expect(edit).not.toBeNull();
    expect(edit?.className).toContain("min-h-12");
    expect(edit?.className).toContain("min-w-12");
    expect(edit?.closest("li")?.className).toContain("gap-3");
    // Tapping the row never opens the sheet; the edit control never checks.
    await tap(rowButton(m.el, "Milk"));
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(false);
    await tap(rowButton(m.el, "Milk"));
    await click(editButton(m.el, "Milk"));
    expect(editDialog(m.el)?.hasAttribute("open")).toBe(true);
    expect(opsOf(store, "check")).toHaveLength(2); // Hummus's seed + Milk's one tap
  });

  it("a store error shows a small line and does not crash", async () => {
    const { m, store } = await renderList((s) => void s.addText("Milk"));
    vi.spyOn(store, "checkLine").mockImplementation(() => {
      throw new StoreError("commit-failed");
    });
    await tap(rowButton(m.el, "Milk"));
    expect(m.el.querySelector("[role=alert]")?.textContent).toBe("Couldn't save that. Try again.");
    expect(rowNames(m.el)).toEqual(["Milk"]);
  });
});

describe("safe rendering", () => {
  it("no element has a style attribute, with or without the sheet open", async () => {
    const { m } = await renderList((s) => {
      s.addText("Milk", { urgent: true });
      s.addText("Hummus");
    });
    expect(m.el.querySelectorAll("[style]")).toHaveLength(0);
    await click(editButton(m.el, "Milk"));
    expect(m.el.querySelectorAll("[style]")).toHaveLength(0);
  });

  it("names and notes with markup are literal text", async () => {
    const { m } = await renderList((s) => {
      s.addText("<b>Chips</b>");
      s.addText("Milk");
      s.editLine(lineOf(s, "Milk") as never, { note: "<i>2 litres</i>" });
    });
    expect(m.el.querySelector("b, i")).toBeNull();
    expect(text(m.el)).toContain("<b>Chips</b>");
    expect(text(m.el)).toContain("<i>2 litres</i>");
  });

  it("at large text sizes rows wrap and have a minimum, not fixed, height", async () => {
    const { m } = await renderList((s) => {
      s.addText(`${"Avocado ".repeat(10)}`.trim());
      s.addText("Milk");
    });
    for (const li of m.el.querySelectorAll("li")) {
      const row = li.querySelector("button") as HTMLElement;
      expect(row.className).toMatch(/\bmin-h-14\b/);
      expect(row.className).not.toMatch(/(^|\s)h-\d|truncate|overflow-hidden|line-clamp/);
      for (const span of row.querySelectorAll("span")) {
        expect(span.className).not.toContain("truncate");
      }
    }
    const nameSpan = m.el.querySelector("li button span span");
    expect(nameSpan?.className).toContain("break-words");
    expect(m.el.querySelector("h1")?.className).not.toContain("truncate");
  });
});

describe("rows are memoised", () => {
  it("an equal line object does not redraw the row; a changed one does", async () => {
    const { store } = await seedStore((s) => void s.addText("Milk"));
    await store.open();
    const line = lineOf(store, "Milk");
    if (line.kind !== "open") throw new Error("unreachable");
    const noop = () => undefined;
    const props = { line, onCheck: noop, onUncheck: noop, onEdit: noop };
    const same = (LineRow as unknown as { compare: (a: object, b: object) => boolean }).compare;
    // A fresh but equal line object (what a no-change re-read produces): no redraw.
    const copy = { ...line, addIds: [...line.addIds] };
    expect(sameLine(line, copy)).toBe(true);
    expect(same(props, { ...props, line: copy })).toBe(true);
    // Anything drawn or acted on differs: redraw.
    expect(same(props, { ...props, line: { ...line, urgent: true } })).toBe(false);
    expect(same(props, { ...props, line: { ...line, note: "2 litres" } })).toBe(false);
    expect(same(props, { ...props, line: { ...line, addIds: [...line.addIds, "x"] } })).toBe(false);
    expect(same(props, { ...props, onCheck: () => undefined })).toBe(false);
    await store.close();
  });
});

function Probe({ probe }: { probe: { timers: FakeTimers; local: () => void } }) {
  const steady = useSteadyList({ timers: probe.timers, graceMs: 300 });
  probe.local = steady.localAction;
  return (
    <div data-testid="area" {...steady.touchProps}>
      {steady.lines.map((l) => (
        <p key={`${l.kind}:${l.itemId}`}>{`${l.kind}:${l.name}`}</p>
      ))}
    </div>
  );
}

describe("useSteadyList", () => {
  async function harness() {
    const { store, clock } = await seedStore((s) => {
      s.addText("Milk");
      s.addText("Hummus");
    });
    const app = makeApp({ store });
    await act(async () => void (await app.session.start()));
    const timers = new FakeTimers();
    const probe: { timers: FakeTimers; local: () => void } = { timers, local: () => undefined };
    const m = await mount(
      <AppProvider services={app.services}>
        <Probe probe={probe} />
      </AppProvider>,
    );
    const names = () => [...m.el.querySelectorAll("p")].map((p) => p.textContent).sort();
    return { app, store, clock, timers, m, names, local: () => probe.local() };
  }

  it("a change during a touch is applied only after the touch ends and the grace passes", async () => {
    const { store, timers, m, names } = await harness();
    const area = m.el.querySelector("[data-testid=area]") as HTMLElement;
    expect(names()).toEqual(["open:Hummus", "open:Milk"]);

    await fire(area, "pointerdown");
    await act(async () => {
      store.addText("Avocado");
      await store.whenPersisted();
    });
    expect(names()).toEqual(["open:Hummus", "open:Milk"]);

    await fire(area, "pointerup");
    await act(async () => {
      store.addText("Flour");
      await store.whenPersisted();
    });
    await timers.advance(299);
    expect(names()).toEqual(["open:Hummus", "open:Milk"]);
    await timers.advance(1);
    expect(names()).toEqual(["open:Avocado", "open:Flour", "open:Hummus", "open:Milk"]);
  });

  it("a cancelled pointer ends the touch too, and a new touch restarts the grace", async () => {
    const { store, timers, m, names } = await harness();
    const area = m.el.querySelector("[data-testid=area]") as HTMLElement;
    await fire(area, "pointerdown");
    await fire(area, "pointercancel");
    await timers.advance(200);
    await fire(area, "pointerdown");
    await timers.advance(1000);
    await act(async () => {
      store.addText("Avocado");
      await store.whenPersisted();
    });
    expect(names()).toHaveLength(2);
    await fire(area, "pointerup");
    await timers.advance(300);
    expect(names()).toHaveLength(3);
  });

  it("the person's own action shows as soon as it is saved, even inside the grace period", async () => {
    const { store, m, names, local } = await harness();
    const area = m.el.querySelector("[data-testid=area]") as HTMLElement;
    await fire(area, "pointerdown");
    await fire(area, "pointerup");
    await act(async () => {
      store.checkLine(lineOf(store, "Milk") as never);
      local();
      await store.whenPersisted();
    });
    expect(names()).toEqual(["checked:Milk", "open:Hummus"]);
  });

  it("holds the list while the engine is catching up, then applies it", async () => {
    const { app, store, names } = await harness();
    await act(async () => app.engine.set({ catchingUp: true }));
    await act(async () => {
      store.addText("Avocado");
      await store.whenPersisted();
    });
    expect(names()).toEqual(["open:Hummus", "open:Milk"]);
    await act(async () => app.engine.set({ catchingUp: false }));
    expect(names()).toEqual(["open:Avocado", "open:Hummus", "open:Milk"]);
  });

  it("clears checked lines overnight: a timer to the next 04:00 and on becoming visible", async () => {
    const { store, clock, timers, m, names } = await harness();
    await act(async () => {
      store.checkLine(lineOf(store, "Milk") as never);
      await store.whenPersisted();
    });
    expect(names()).toContain("checked:Milk");
    // The clock starts at 08:00 UTC, so 04:00 is 20 hours away.
    const twentyHours = 20 * 3_600_000;
    expect(timers.delays).toContain(twentyHours);

    clock.ms += twentyHours + 1000;
    await timers.advance(twentyHours);
    expect(names()).toEqual(["open:Hummus"]);
    expect(m.el.textContent).not.toContain("Milk");

    // Visibility: the clock moves while hidden, the page is shown again.
    await act(async () => {
      store.checkLine(lineOf(store, "Hummus") as never);
      await store.whenPersisted();
    });
    expect(names()).toEqual(["checked:Hummus"]);
    clock.ms += 24 * 3_600_000;
    await fire(document, "visibilitychange");
    expect(names()).toEqual([]);
  });
});
