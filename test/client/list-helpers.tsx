// Helpers for the list screen tests: a seeded store, pointer gestures, row lookup, queue reading.
import { act } from "react";
import type { Op } from "../../shared/ops.ts";
import type { ListLine } from "../../shared/views.ts";
import type { SteadyTimers } from "../../src/components/useSteadyList.ts";
import { LocalStore } from "../../src/data/store.ts";
import { type Mounted, makeApp, renderApp, settle, type TestApp } from "./app-helpers.tsx";
import { dbName, type TestClock, testClock } from "./helpers.ts";

export interface ListApp {
  app: TestApp;
  m: Mounted;
  store: LocalStore;
  clock: TestClock;
}

/**
 * A store with a finished first pull and whatever `seed` does to it, closed again so start-up
 * opens it. `initialised: false` leaves the first pull undone.
 */
export async function seedStore(
  seed: (store: LocalStore) => void,
  options: { initialised?: boolean; clock?: TestClock } = {},
): Promise<{ store: LocalStore; clock: TestClock }> {
  const clock = options.clock ?? testClock();
  const store = new LocalStore({ name: dbName(), clock });
  await store.open();
  if (options.initialised !== false) store.transaction(() => store.setInitialised(true));
  seed(store);
  await store.whenPersisted();
  await store.close();
  return { store, clock };
}

export async function renderList(
  seed: (store: LocalStore) => void,
  options: { initialised?: boolean } = {},
): Promise<ListApp> {
  history.replaceState(null, "", "/");
  const { store, clock } = await seedStore(seed, options);
  const app = makeApp({ store });
  const m = await renderApp(app);
  return { app, m, store, clock };
}

/** The queued operations of one type. */
export function opsOf<T extends Op["type"]>(
  store: LocalStore,
  type: T,
): Extract<Op, { type: T }>[] {
  return store.getQueue().filter((op): op is Extract<Op, { type: T }> => op.type === type);
}

export function lineOf(store: LocalStore, name: string): ListLine {
  const line = store.getList().find((l) => l.name === name);
  if (line === undefined) throw new Error(`no line ${name}`);
  return line;
}

/** The row's main (check) button, by item name. */
export function rowButton(root: ParentNode, name: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("li > button")].find((b) => {
    const label = b.getAttribute("aria-label") ?? "";
    return label.startsWith(`${name}.`) || label.startsWith(`${name},`);
  });
  if (found === undefined) throw new Error(`no row ${name}`);
  return found as HTMLButtonElement;
}

export const editButton = (root: ParentNode, name: string): HTMLButtonElement | null =>
  root.querySelector(`button[aria-label="Edit ${name}"]`);

/** The names of the rows in a list, top to bottom, open rows then checked ones. */
export function rowNames(root: ParentNode): string[] {
  return [...root.querySelectorAll("li > button[aria-label]")]
    .filter((b) => /\. (Check off|Checked)/.test(b.getAttribute("aria-label") ?? ""))
    .map((b) => b.querySelector("span span")?.textContent ?? "");
}

export async function fire(el: Element | Window | Document, type: string): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
  });
}

/** A tap: pointer down, pointer up, then the click the browser sends. */
export async function tap(el: Element): Promise<void> {
  await fire(el, "pointerdown");
  await fire(el, "pointerup");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle(3);
}

/** Timers that only move when told: `advance(ms)` runs what has come due. */
export class FakeTimers implements SteadyTimers {
  now = 0;
  delays: number[] = [];
  private next = 1;
  private jobs = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.delays.push(ms);
    this.jobs.set(id, { at: this.now + ms, fn });
    return id;
  };
  clear = (handle: unknown) => void this.jobs.delete(handle as number);
  get pending(): number {
    return this.jobs.size;
  }
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    await act(async () => {
      for (;;) {
        const due = [...this.jobs.entries()]
          .filter(([, job]) => job.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        this.jobs.delete(due[0]);
        this.now = Math.max(this.now, due[1].at);
        due[1].fn();
      }
      this.now = until;
    });
  }
}

/** The edit sheet's dialog element. */
export const editDialog = (root: ParentNode): HTMLDialogElement | null =>
  root.querySelector('dialog[aria-label="Edit item"]');

/** An item by exact name, whether or not it is on the list (through search). */
export const itemNamed = (store: LocalStore, name: string) =>
  store.search(name).results.find((r) => r.item.name === name);
