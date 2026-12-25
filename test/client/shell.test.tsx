import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Op } from "../../shared/ops.ts";
import { LocalStore } from "../../src/data/store.ts";
import { createUpdater } from "../../src/pwa/update.ts";
import { navigate, routeFor } from "../../src/router.tsx";
import {
  button,
  cleanupMounted,
  click,
  fakeInstall,
  fakeUpdateDeps,
  makeApp,
  renderApp,
  seededStore,
  settle,
  text,
} from "./app-helpers.tsx";
import { dbName, quarantined, testClock } from "./helpers.ts";

beforeEach(() => {
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

const heading = (el: HTMLElement) => el.querySelector("h1")?.textContent;

/** A store with one change that the server refused, named with the given text. */
async function storeWithMark(name: string): Promise<LocalStore> {
  const store = new LocalStore({ name: dbName(), clock: testClock() });
  await store.open();
  store.transaction(() => store.setInitialised(true));
  store.addText(name);
  store.transaction(() => {
    const op = store.getQueue()[0] as Op;
    store.removeFromQueue([op.id]);
    store.putMark(quarantined(op));
  });
  await store.whenPersisted();
  await store.close();
  return store;
}

describe("routes", () => {
  it("shows the list at / and Add at /add; links are real anchors", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    expect(heading(m.el)).toBe("Provisions");
    const link = m.el.querySelector("a[href='/add']");
    expect(link).not.toBeNull();

    await click(link);
    expect(window.location.pathname).toBe("/add");
    expect(heading(m.el)).toBe("Add");
  });

  it("an unknown path shows the list", async () => {
    history.replaceState(null, "", "/some/other/place");
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    expect(heading(m.el)).toBe("Provisions");
    expect(routeFor("/some/other/place")).toBe("/");
  });

  it("navigating to Add and going back returns to the list", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    const before = history.length;
    await click(m.el.querySelector("a[href='/add']"));
    expect(history.length).toBe(before + 1); // a pushed entry: the back gesture has somewhere to go
    expect(heading(m.el)).toBe("Add");

    await act(async () => {
      history.back();
      await vi.waitFor(() => expect(window.location.pathname).toBe("/"));
    });
    expect(window.location.pathname).toBe("/");
    expect(heading(m.el)).toBe("Provisions");
  });

  it("the back control on Add returns to the list", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    await click(m.el.querySelector("a[href='/add']"));
    await act(async () => {
      button(m.el, "Back to the list")?.click();
      await vi.waitFor(() => expect(window.location.pathname).toBe("/"));
    });
    expect(heading(m.el)).toBe("Provisions");
  });

  it("opening /add directly and tapping back replaces it with the list", async () => {
    history.replaceState(null, "", "/add");
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    expect(heading(m.el)).toBe("Add");
    const before = history.length;
    await click(button(m.el, "Back to the list"));
    expect(window.location.pathname).toBe("/");
    expect(history.length).toBe(before);
    expect(heading(m.el)).toBe("Provisions");
  });

  it("a modified click is left to the browser", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    const link = m.el.querySelector("a[href='/add']") as HTMLAnchorElement;
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    await act(async () => {
      link.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
  });

  it("navigate() to the current route does nothing", () => {
    const before = history.length;
    navigate("/");
    expect(history.length).toBe(before);
  });
});

describe("layout", () => {
  it("keeps content in a centred phone-width column (the classes: happy-dom does not lay out)", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    const column = m.el.querySelector("main")?.parentElement;
    expect(column?.className).toContain("mx-auto");
    expect(column?.className).toContain("max-w-[30rem]");
    expect(column?.className).toContain("w-full");
    expect(column?.className).toContain("h-full");
  });

  it("no element in the rendered tree has a style attribute (the policy blocks them)", async () => {
    const app = makeApp({ store: await storeWithMark("Plain milk") });
    const m = await renderApp(app);
    expect(m.el.querySelectorAll("[style]")).toHaveLength(0);
    await click(button(m.el, "Settings, 1 could not be saved"));
    await settle();
    expect(m.el.querySelector("dialog")?.hasAttribute("open")).toBe(true);
    expect(document.querySelectorAll("[style]")).toHaveLength(0);
  });
});

describe("settings sheet", () => {
  it("shows the address, the version and the status, and lists changes that could not be saved", async () => {
    const app = makeApp({ store: await storeWithMark("Plain milk") });
    const m = await renderApp(app);
    await click(button(m.el, /^Settings/));
    await settle();
    const dialog = m.el.querySelector("dialog") as HTMLElement;
    expect(text(dialog)).toContain("alex@example.com");
    expect(text(dialog)).toContain("Provisions dev");
    expect(text(dialog)).toContain("Up to date");
    expect(text(dialog)).toContain("Could not be saved");
    expect(dialog.querySelectorAll("li")).toHaveLength(1);
    expect(text(dialog)).toContain("Add Plain milk");
  });

  it("dismissing a change removes it from the list and from the store", async () => {
    const app = makeApp({ store: await storeWithMark("Plain milk") });
    const m = await renderApp(app);
    await click(button(m.el, /^Settings/));
    await settle();
    expect(app.store.getSnapshot().marks).toHaveLength(1);
    await click(button(m.el, "Dismiss"));
    await settle();
    expect(app.store.getSnapshot().marks).toHaveLength(0);
    expect(m.el.querySelector("dialog")?.querySelectorAll("li")).toHaveLength(0);
    expect(text(m.el)).not.toContain("Could not be saved");
  });

  it("renders a note or name containing markup as literal text", async () => {
    const hostile = `<img src=x onerror="alert(1)"> <b>bold</b>`;
    const app = makeApp({ store: await storeWithMark(hostile) });
    const m = await renderApp(app);
    await click(button(m.el, /^Settings/));
    await settle();
    const dialog = m.el.querySelector("dialog") as HTMLElement;
    expect(dialog.querySelector("img")).toBeNull();
    expect(dialog.querySelector("li b")).toBeNull();
    expect(text(dialog)).toContain("<b>bold</b>");
    expect(text(dialog)).toContain("<img src=x");
  });

  it("closes with the Close button and with Escape", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    await click(button(m.el, "Settings"));
    await settle();
    const dialog = m.el.querySelector("dialog") as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    await click(button(dialog, "Close"));
    await settle();
    expect(dialog.open).toBe(false);
    expect(text(dialog)).toBe("");

    await click(button(m.el, "Settings"));
    await settle();
    expect(dialog.open).toBe(true);
    await act(async () => {
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      dialog.close();
    });
    await settle();
    expect(dialog.open).toBe(false);
  });

  it("offers Install app only when the browser has a prompt, and shows it when tapped", async () => {
    const without = makeApp({ store: await seededStore() });
    const a = await renderApp(without);
    await click(button(a.el, "Settings"));
    await settle();
    expect(button(a.el, "Install app")).toBeNull();
    await cleanupMounted();

    const install = fakeInstall(true);
    const app = makeApp({ store: await seededStore(), install });
    const m = await renderApp(app);
    await click(button(m.el, "Settings"));
    await settle();
    await click(button(m.el, "Install app"));
    expect(install.prompted).toBe(1);
  });

  it("offers Update now when a version is waiting, and applies it", async () => {
    const skipWaiting = vi.fn();
    const updater = createUpdater(fakeUpdateDeps({ skipWaiting }));
    const app = makeApp({ store: await seededStore(), updater });
    const m = await renderApp(app);
    expect(button(m.el, "Update")).toBeNull();
    await act(async () => updater.versionWaiting(false));
    // The banner and the sheet both offer it.
    expect(text(m.el)).toContain("A new version is ready.");
    await click(button(m.el, "Settings"));
    await settle();
    await click(button(m.el, "Update now"));
    expect(skipWaiting).toHaveBeenCalledTimes(1);
  });

  it("says to close and reopen when an update is required and none is waiting", async () => {
    const updater = createUpdater(fakeUpdateDeps());
    const app = makeApp({ store: await seededStore(), updater });
    const m = await renderApp(app);
    await act(async () => updater.setUpdateRequired(true));
    expect(text(m.el)).toContain("Update needed: close and reopen the app.");
  });

  it("offers 'Sign in to sync' when the engine is signed out, and shows the form with a way back", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    await act(async () => app.engine.set({ state: "signed-out" }));
    await click(button(m.el, "Settings"));
    await settle();
    await click(button(m.el, "Sign in to sync"));
    await settle();
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
    await click(button(m.el, "Back to the list"));
    expect(heading(m.el)).toBe("Provisions");
  });
});

describe("status chip", () => {
  it("is a polite live region that says Offline and the waiting count", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    const region = m.el.querySelector("header [role=status]") as HTMLElement;
    expect(region.getAttribute("aria-live")).toBe("polite");
    await act(async () => app.engine.set({ state: "offline", online: false }));
    expect(text(region)).toBe("Offline \u00b7 1 change waiting");
  });
});
