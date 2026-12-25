// Helpers for the Add screen tests: a store seeded with items and purchases, the screen rendered
// at /add, and small ways to press, paste and read tiles.
import { act } from "react";
import type { Op } from "../../shared/ops.ts";
import { LocalStore, type StoreOptions } from "../../src/data/store.ts";
import { button, makeApp, renderApp, settle, type TestApp } from "./app-helpers.tsx";
import { addRow, dbName, itemRow, testClock } from "./helpers.ts";

export interface SeedItem {
  name: string;
  /** Days bought in the past year (default 1). More days rank higher, so earlier is first. */
  days?: number;
  dontSuggest?: boolean;
}

const slug = (name: string) => `item-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
export const idOf = slug;

/** A date a given number of days before 2027-01-01, as YYYY-MM-DD. */
function daysBefore(n: number): string {
  return new Date(Date.UTC(2027, 0, 1) - n * 86_400_000).toISOString().slice(0, 10);
}

/** Items and their purchase days, written the way a pull writes them, then closed for start-up. */
export async function seededAddStore(
  items: Array<string | SeedItem>,
  initialised = true,
  storeOptions: StoreOptions = {},
): Promise<LocalStore> {
  const store = new LocalStore({ name: dbName(), clock: testClock(), ...storeOptions });
  await store.open();
  store.transaction(() => {
    store.setInitialised(initialised);
    for (const entry of items) {
      const {
        name,
        days = 1,
        dontSuggest = false,
      } = typeof entry === "string" ? { name: entry } : entry;
      const id = slug(name);
      // An empty name stamp: any real operation's stamp is later, as for an imported item.
      store.putItem({ ...itemRow(id, name), nameStamp: "", dontSuggest });
      for (let d = 1; d <= days; d++) {
        store.putPurchase({ id: `${id}-${d}`, itemId: id, date: daysBefore(d) });
      }
    }
  });
  await store.whenPersisted();
  await store.close();
  return store;
}

/** `count` items named "Item 01"... with strictly decreasing rank. */
export function manyItems(count: number): SeedItem[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `Item ${String(i + 1).padStart(2, "0")}`,
    days: count - i,
  }));
}

export async function openAdd(
  items: Array<string | SeedItem>,
  initialised = true,
  storeOptions: StoreOptions = {},
) {
  history.replaceState(null, "", "/add");
  const store = await seededAddStore(items, initialised, storeOptions);
  const app = makeApp({ store });
  const m = await renderApp(app);
  return { app, m, store: app.store };
}

export type Opened = Awaited<ReturnType<typeof openAdd>>;

// ---------------------------------------------------------------- reading

export function tiles(root: ParentNode): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>("ul button[aria-pressed]")].filter(
    (b) => !b.getAttribute("aria-label"),
  );
}

export const tileName = (b: Element) => b.querySelector("span")?.textContent ?? "";
export const gridNames = (root: ParentNode) => tiles(root).map(tileName);

export function tile(root: ParentNode, name: string): HTMLButtonElement {
  const found = tiles(root).find((b) => tileName(b) === name);
  if (found === undefined) throw new Error(`no tile ${name}`);
  return found;
}

export const queueOps = (store: LocalStore): Op[] => store.getQueue();
export const queueTypes = (store: LocalStore) => store.getQueue().map((op) => op.type);

/** The open line for an item, or undefined. */
export function openLine(store: LocalStore, name: string) {
  const line = store.getList().find((l) => l.name === name && l.kind === "open");
  return line?.kind === "open" ? line : undefined;
}

export const searchInput = (root: ParentNode) =>
  root.querySelector("input[type='search']") as HTMLInputElement;

/** The buttons in the result list (not the grid), by their visible text. */
export function resultRow(root: ParentNode, name: string): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>("ul button[aria-pressed]")].find((b) =>
    b.textContent?.startsWith(name),
  );
  if (found === undefined) throw new Error(`no result ${name}`);
  return found;
}

export const addRowButton = (root: ParentNode) => button(root, /^Add .+/);

// ---------------------------------------------------------------- acting

export async function pointer(
  el: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  at = { x: 10, y: 10 },
): Promise<void> {
  await act(async () => {
    el.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: "touch",
        clientX: at.x,
        clientY: at.y,
      }),
    );
  });
}

/** Wait in real time, inside act. */
export async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** Paste text into an input; resolves to the event, so a test can see whether it was cancelled. */
export async function paste(input: Element, pasted: string): Promise<Event> {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => pasted } });
  await act(async () => {
    input.dispatchEvent(event);
  });
  return event;
}

export async function key(el: Element, init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

/** What the other phone does: an add row arrives in a pull. */
export function otherPhoneAdds(
  store: LocalStore,
  itemId: string,
  id = "other-add",
  note = "",
): void {
  store.transaction(() => store.putAdd(addRow(id, itemId, { note })));
}

export function dialogOf(root: ParentNode): HTMLDialogElement | null {
  return [...root.querySelectorAll("dialog")].find((d) => d.open) ?? null;
}

export type { TestApp };

/** Run changes to the store the way a pull would, inside act so the screen updates. */
export async function inAct(change: () => void): Promise<void> {
  await act(async () => {
    change();
  });
  // A change is shown once it is on disk (a few ticks of the test database).
  await settle(3);
}

/** The text of every polite live region on screen. */
export const announced = (root: ParentNode) =>
  [...root.querySelectorAll("[role='status']")].map((el) => el.textContent).join(" | ");

/** The name field of the open details sheet. */
export function detailName(root: ParentNode): string | undefined {
  return dialogOf(root)?.querySelector<HTMLInputElement>("input[type='text'], input:not([type])")
    ?.value;
}

/**
 * A tap as a finger makes it: the click carries a detail of 1 (a keyboard activation has 0, and
 * so do the other helpers' clicks, which therefore are never held back by the double-tap guard).
 */
export async function pointerTap(el: Element | null): Promise<void> {
  if (el === null) throw new Error("nothing to tap");
  await act(async () => {
    el.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 }),
    );
  });
  await settle(3);
}
