// Service worker wiring (F16): a fake registration and container, no browser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyValue } from "../../src/auth/pending.ts";
import { APP_BUILD } from "../../src/config.ts";
import {
  clearRuntimeCaches,
  RELOAD_WAIT_MS,
  setUpServiceWorker,
  tabStorage,
} from "../../src/pwa/register.ts";
import { memoryStorage } from "./app-helpers.tsx";
import { dbName, gatedDisk, openStore } from "./helpers.ts";

class Events {
  private listeners = new Map<string, Array<() => void>>();
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

class FakeWorker extends Events {
  state: string;
  posted: unknown[] = [];
  constructor(state = "installing") {
    super();
    this.state = state;
  }
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  become(state: string): void {
    this.state = state;
    this.fire("statechange");
  }
}

class FakeRegistration extends Events {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  updates = 0;
  async update(): Promise<void> {
    this.updates += 1;
  }
}

class FakeContainer extends Events {
  controller: object | null;
  registration = new FakeRegistration();
  registered: string[] = [];
  constructor(controlled: boolean) {
    super();
    this.controller = controlled ? {} : null;
  }
  async register(url: string): Promise<FakeRegistration> {
    this.registered.push(url);
    return this.registration;
  }
}

const nodeImmediate = (globalThis as unknown as { setImmediate(callback: () => void): void })
  .setImmediate;

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

interface Rig {
  container: FakeContainer;
  storage: ReturnType<typeof memoryStorage>;
  reloads: number;
  persisted: { promise: Promise<void>; resolve(): void };
  updater: ReturnType<typeof setUpServiceWorker>;
}

function rig(options: { controlled: boolean; stuck?: boolean }): Rig {
  const container = new FakeContainer(options.controlled);
  const storage = memoryStorage();
  let resolve!: () => void;
  const promise = options.stuck
    ? new Promise<void>(() => undefined)
    : new Promise<void>((r) => {
        resolve = r;
      });
  const result: Rig = {
    container,
    storage,
    reloads: 0,
    persisted: { promise, resolve },
    updater: undefined as never,
  };
  result.updater = setUpServiceWorker({
    enabled: true,
    container: container as unknown as ServiceWorkerContainer,
    storage: storage as KeyValue,
    whenPersisted: () => promise,
    reloadPage: () => {
      result.reloads += 1;
    },
  });
  return result;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
});

describe("a new version being found", () => {
  it("an updatefound event followed by 'installed' marks a version waiting (and applies nothing)", async () => {
    const r = rig({ controlled: true });
    await flush();
    expect(r.container.registered).toEqual(["/sw.js"]);
    const worker = new FakeWorker();
    r.container.registration.installing = worker;
    r.container.registration.fire("updatefound");
    expect(r.updater.getSnapshot().waiting).toBe(false);
    worker.become("installed");
    expect(r.updater.getSnapshot()).toMatchObject({ waiting: true, applying: false });
  });

  it("a worker already installing when register() answers is tracked without waiting for updatefound", async () => {
    const container = new FakeContainer(true);
    const worker = new FakeWorker();
    container.registration.installing = worker;
    const updater = setUpServiceWorker({
      enabled: true,
      container: container as unknown as ServiceWorkerContainer,
      storage: memoryStorage(),
    });
    await flush();
    worker.become("installed");
    expect(updater.getSnapshot().waiting).toBe(true);
  });

  it("a worker that finished installing before it was seen is waiting at once", async () => {
    const container = new FakeContainer(true);
    container.registration.installing = new FakeWorker("installed");
    const updater = setUpServiceWorker({
      enabled: true,
      container: container as unknown as ServiceWorkerContainer,
      storage: memoryStorage(),
    });
    await flush();
    expect(updater.getSnapshot().waiting).toBe(true);
  });

  it("a worker already waiting at launch is applied once: it is told to skip waiting", async () => {
    const container = new FakeContainer(true);
    const waiting = new FakeWorker("installed");
    container.registration.waiting = waiting;
    const storage = memoryStorage();
    const updater = setUpServiceWorker({
      enabled: true,
      container: container as unknown as ServiceWorkerContainer,
      storage,
    });
    await flush();
    expect(updater.getSnapshot().waiting).toBe(true);
    expect(waiting.posted).toEqual([{ type: "SKIP_WAITING" }]);
  });

  it("a first install (no controller yet) is not an update", async () => {
    const r = rig({ controlled: false });
    await flush();
    const worker = new FakeWorker();
    r.container.registration.installing = worker;
    r.container.registration.fire("updatefound");
    worker.become("installed");
    expect(r.updater.getSnapshot().waiting).toBe(false);
    r.container.fire("controllerchange"); // the worker claims the page for the first time
    await flush();
    expect(r.reloads).toBe(0);
  });
});

describe("reloading when the worker changes under the page", () => {
  it("waits for pending commits, then reloads", async () => {
    const r = rig({ controlled: true });
    await flush();
    r.container.fire("controllerchange"); // another tab switched versions
    await flush();
    expect(r.reloads).toBe(0);
    r.persisted.resolve();
    await flush();
    expect(r.reloads).toBe(1);
  });

  it("never waits longer than two seconds for a commit that does not settle", async () => {
    vi.useFakeTimers();
    const r = rig({ controlled: true, stuck: true });
    await vi.advanceTimersByTimeAsync(0);
    r.container.fire("controllerchange");
    await vi.advanceTimersByTimeAsync(RELOAD_WAIT_MS - 1);
    expect(r.reloads).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.reloads).toBe(1);
  });

  it("a commit queued after the reload was requested lands before the page reloads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const gate = gatedDisk();
    const store = await openStore(dbName(), { openDisk: gate.open });
    const container = new FakeContainer(true);
    let reloads = 0;
    setUpServiceWorker({
      enabled: true,
      container: container as unknown as ServiceWorkerContainer,
      storage: memoryStorage(),
      whenPersisted: () => store.whenSettled(),
      reloadPage: () => {
        reloads += 1;
      },
    });
    await flush();
    gate.holding = true;
    store.addText("milk"); // commit 1, held
    container.fire("controllerchange"); // the reload waits for what is queued now
    store.addText("eggs"); // a tap a moment later: commit 2 queues behind it
    const tick = () => new Promise<void>((resolve) => nodeImmediate(resolve));
    await tick();
    gate.releaseOne(); // commit 1 lands
    for (let i = 0; i < 10; i++) await tick();
    expect(gate.pending()).toBe(1); // commit 2 is open on the disk
    expect(reloads).toBe(0);
    gate.holding = false;
    gate.releaseOne();
    for (let i = 0; i < 10; i++) await tick();
    expect(reloads).toBe(1);
    expect(store.getQueue()).toHaveLength(2);
  });

  it("a commit that fails does not stop the reload", async () => {
    const container = new FakeContainer(true);
    let reloads = 0;
    setUpServiceWorker({
      enabled: true,
      container: container as unknown as ServiceWorkerContainer,
      storage: memoryStorage(),
      whenPersisted: () => Promise.reject(new Error("commit failed")),
      reloadPage: () => {
        reloads += 1;
      },
    });
    await flush();
    container.fire("controllerchange");
    await flush();
    expect(reloads).toBe(1);
  });

  it("the one-reload guard lives in each tab's own session storage, so a second tab still reloads", async () => {
    // Two tabs: separate session storage, one shared local storage.
    const tabA = memoryStorage();
    const tabB = memoryStorage();
    const make = (storage: KeyValue) => {
      const container = new FakeContainer(true);
      let reloads = 0;
      setUpServiceWorker({
        enabled: true,
        container: container as unknown as ServiceWorkerContainer,
        storage,
        reloadPage: () => {
          reloads += 1;
        },
      });
      return { container, reloads: () => reloads };
    };
    const a = make(tabA);
    const b = make(tabB);
    await flush();
    a.container.fire("controllerchange");
    b.container.fire("controllerchange");
    await flush();
    expect(a.reloads()).toBe(1);
    expect(b.reloads()).toBe(1);
    expect(tabA.data.get("provisions.reloaded-from")).toBe(APP_BUILD);
  });

  it("by default the guard is kept in sessionStorage, not localStorage", async () => {
    sessionStorage.clear();
    localStorage.clear();
    const container = new FakeContainer(true);
    setUpServiceWorker({
      enabled: true,
      container: container as unknown as ServiceWorkerContainer,
      reloadPage: () => undefined,
    });
    await flush();
    container.fire("controllerchange");
    await flush();
    expect(sessionStorage.getItem("provisions.reloaded-from")).toBe(APP_BUILD);
    expect(localStorage.getItem("provisions.reloaded-from")).toBeNull();
    expect(tabStorage()).toBe(sessionStorage);
  });
});

describe("clearRuntimeCaches", () => {
  it("deletes run-time caches and never a workbox-precache one", async () => {
    const names = ["workbox-precache-v2-https://x.example", "runtime-1", "workbox-precache-other"];
    const deleted: string[] = [];
    vi.stubGlobal("caches", {
      keys: async () => names,
      delete: async (name: string) => {
        deleted.push(name);
        return true;
      },
    });
    await clearRuntimeCaches();
    expect(deleted).toEqual(["runtime-1"]);
  });

  it("does nothing, and does not throw, where caches is unavailable or fails", async () => {
    vi.stubGlobal("caches", {
      keys: async () => {
        throw new Error("private mode");
      },
    });
    await expect(clearRuntimeCaches()).resolves.toBeUndefined();
  });
});
