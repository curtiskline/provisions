// Code-review fixes in the session: start-up ordering, an expired session, a sign-out that does
// not finish, and the flag that remembers one.
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pendingSignOut } from "../../src/auth/pending.ts";
import { type OpenDisk, type OpenHandlers, openDisk } from "../../src/data/db.ts";
import { deriveStatus } from "../../src/data/status.ts";
import { LocalStore } from "../../src/data/store.ts";
import { createSyncEngine, type SyncEngine, type SyncEnvironment } from "../../src/data/sync.ts";
import {
  button,
  cleanupMounted,
  click,
  fakeAuth,
  makeApp,
  memoryStorage,
  renderApp,
  seededStore,
  settle,
  text,
} from "./app-helpers.tsx";
import { dbName, flakyDisk, gatedDisk, testClock } from "./helpers.ts";

const FLAG = "provisions.sign-out-pending";
const ACCOUNT = "provisions.account";

const engines: SyncEngine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
  await cleanupMounted();
  vi.restoreAllMocks();
});

/** The real engine over a fetch that answers a JSON 401 (an expired cookie) and counts requests. */
function expiredSessionEngine(store: LocalStore, env: Partial<SyncEnvironment> = {}) {
  const requests: string[] = [];
  const engine = createSyncEngine(store, {
    env: {
      fetch: async (url) => {
        requests.push(url);
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      },
      createChannel: () => null,
      locks: null,
      ...env,
    },
  });
  engines.push(engine);
  return { engine, requests };
}

describe("an expired session (F1, F4)", () => {
  it("with a list on the phone the list shows and syncing starts before the session is checked", async () => {
    const app = makeApp({ store: await seededStore() });
    let answer!: () => void;
    app.auth.session.mockImplementation(async () => {
      app.calls.push("auth.session");
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return { kind: "signed-in", email: "alex@example.com", householdId: null } as const;
    });
    const started = app.session.start();
    await settle();
    // The check has not answered, and the list is already showing with the engine running.
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(app.calls.indexOf("engine.start")).toBeLessThan(app.calls.indexOf("auth.session"));
    expect(app.session.getSnapshot().email).toBeNull();
    answer();
    await started;
    await settle();
    expect(app.session.getSnapshot().email).toBe("alex@example.com");
    expect(app.storage.data.get(ACCOUNT)).toBe("alex@example.com");
  });

  it("an expired session with local data: the list shows and the REAL engine reports 'Sign in to sync'", async () => {
    const store = await seededStore();
    const { engine, requests } = expiredSessionEngine(store);
    const app = makeApp({ store, engine });
    app.auth.session.mockResolvedValue({ kind: "signed-out" });
    const m = await renderApp(app);
    await settle();
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(requests).toEqual(["/api/sync"]);
    expect(engine.getSnapshot().state).toBe("signed-out");
    expect(deriveStatus(store.getSnapshot(), engine.getSnapshot()).text).toBe("Sign in to sync");
    expect(text(m.el)).toContain("Sign in to sync");
    expect(store.getSnapshot().queueLength).toBe(1);
  });

  it("a phone with no data still waits for the session check", async () => {
    const app = makeApp();
    app.auth.session.mockResolvedValue({ kind: "signed-out" });
    await renderApp(app);
    expect(app.session.getSnapshot().phase).toEqual({
      kind: "sign-in",
      needsConnection: false,
      canCancel: false,
    });
    expect(app.calls).not.toContain("engine.start");
  });

  it("'Back to the list' from the sign-in form starts the engine; its 401 shows the banner", async () => {
    const store = await seededStore();
    const { engine, requests } = expiredSessionEngine(store);
    const app = makeApp({ store, engine });
    await store.open();
    app.session.showSignIn(); // the form, reached with the engine never started
    expect(engine.getSnapshot().state).toBe("idle");
    app.session.cancelSignIn();
    await settle();
    await engine.whenIdle();
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(requests).toEqual(["/api/sync"]);
    expect(engine.getSnapshot().state).toBe("signed-out");
    expect(deriveStatus(store.getSnapshot(), engine.getSnapshot()).kind).toBe("sign-in");
  });

  it("cancelSignIn does nothing when the form has no way back", async () => {
    const app = makeApp();
    app.auth.session.mockResolvedValue({ kind: "offline" });
    await renderApp(app);
    expect(app.session.getSnapshot().phase).toMatchObject({ kind: "sign-in", canCancel: false });
    app.session.cancelSignIn();
    expect(app.session.getSnapshot().phase.kind).toBe("sign-in");
    expect(app.calls).not.toContain("engine.start");
  });
});

describe("the sync engine starts once (idempotent)", () => {
  it("start() twice subscribes once and makes one first request", async () => {
    const store = await seededStore();
    await store.open();
    let subscriptions = 0;
    const { engine, requests } = expiredSessionEngine(store, {
      onVisibilityChange: () => {
        subscriptions += 1;
        return () => undefined;
      },
    });
    engine.start();
    engine.start();
    await settle();
    await engine.whenIdle();
    expect(subscriptions).toBe(1);
    expect(requests).toHaveLength(1);
  });
});

describe("a pending sign-out and a new sign-in (F7)", () => {
  it("a sign-in clears the flag, so the next launch keeps the new session and its changes", async () => {
    const storage = memoryStorage({ [FLAG]: "1" });
    const store = await seededStore();
    const first = makeApp({ store, storage });
    await first.session.start();
    // The first launch is stuck finishing the sign-out; another tab signs in meanwhile.
    pendingSignOut.set(storage);
    await first.session.signedIn("new@example.com");
    expect(storage.data.has(FLAG)).toBe(false);
    first.session.dispose();

    const calls: string[] = [];
    const relaunch = makeApp({ store: await seededStore(), storage, calls });
    await relaunch.session.start();
    await settle();
    expect(calls).not.toContain("auth.signOut");
    expect(calls).not.toContain("store.destroy");
    expect(relaunch.session.getSnapshot().phase.kind).toBe("ready");
    expect(relaunch.store.getSnapshot().queueLength).toBe(1);
  });
});

describe("signing out (F9, F10 and what was missing)", () => {
  it("records the pending flag BEFORE the sign-out request is made", async () => {
    const app = makeApp({ store: await seededStore() });
    let flagDuringRequest: string | undefined;
    app.auth.signOut.mockImplementation(async () => {
      flagDuringRequest = app.storage.data.get(FLAG);
      return "done" as const;
    });
    await renderApp(app);
    await app.session.signOut();
    expect(flagDuringRequest).toBe("1");
    expect(app.storage.data.has(FLAG)).toBe(false);
  });

  it("two sign-out calls at once are one sign-out", async () => {
    const app = makeApp({ store: await seededStore() });
    await renderApp(app);
    await Promise.all([app.session.signOut(), app.session.signOut()]);
    expect(app.auth.signOut).toHaveBeenCalledTimes(1);
    expect(app.destroySpy).toHaveBeenCalledTimes(1);
  });

  it("clears the remembered address", async () => {
    const app = makeApp({ store: await seededStore() });
    await renderApp(app);
    await settle();
    expect(app.storage.data.get(ACCOUNT)).toBe("alex@example.com");
    await app.session.signOut();
    expect(app.storage.data.has(ACCOUNT)).toBe(false);
    expect(app.session.getSnapshot().email).toBeNull();
  });

  it("a delete that rejects does not leave 'Signing out' for good: Retry and waking finish it", async () => {
    const app = makeApp({ store: await seededStore() });
    await renderApp(app);
    let failing = true;
    const original = LocalStore.prototype.destroy.bind(app.store);
    app.destroySpy.mockImplementation(async () => {
      app.calls.push("store.destroy");
      if (failing) throw new Error("blocked");
      await original();
    });
    await app.session.signOut();
    expect(app.session.getSnapshot().phase).toEqual({ kind: "finishing-sign-out", offline: true });
    expect(app.storage.data.get(FLAG)).toBe("1"); // the job is not done

    failing = false;
    app.wake();
    await settle();
    expect(app.session.getSnapshot().phase.kind).toBe("sign-in");
    expect(app.storage.data.has(FLAG)).toBe(false);
  });

  it("an interrupted sign-out deletes the previous person's data BEFORE the request, and the screen is true", async () => {
    const calls: string[] = [];
    const store = await seededStore();
    const before = (await indexedDB.databases()).map((d) => d.name);
    expect(before.length).toBeGreaterThan(0);
    const auth = fakeAuth(calls);
    auth.signOut.mockImplementation(async () => {
      calls.push("auth.signOut");
      return "offline" as const;
    });
    const app = makeApp({ store, auth, calls, storage: memoryStorage({ [FLAG]: "1" }) });
    const m = await renderApp(app);
    expect(calls.indexOf("store.destroy")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("store.destroy")).toBeLessThan(calls.indexOf("auth.signOut"));
    expect(store.getQueue()).toHaveLength(0);
    expect(store.getList()).toHaveLength(0);
    expect(store.isInitialised()).toBe(false);
    expect(text(m.el)).toContain("already cleared");
    expect(app.storage.data.get(FLAG)).toBe("1");
    // The database really is gone, not just empty in memory.
    const after = (await indexedDB.databases()).map((d) => d.name);
    expect(after).toHaveLength(before.length - 1);
    // Retrying does not delete again, and finishes when the server answers.
    auth.signOut.mockResolvedValue("done");
    await click(button(m.el, "Try again"));
    await settle();
    expect(app.session.getSnapshot().phase.kind).toBe("sign-in");
    expect(app.storage.data.has(FLAG)).toBe(false);
  });
});

describe("signing in again reopens a closed store", () => {
  it("signedIn() opens a store another tab or a sign-out closed, then starts syncing", async () => {
    const store = new LocalStore({ name: dbName(), clock: testClock() });
    const app = makeApp({ store });
    await store.open();
    await store.close();
    expect(store.getSnapshot().phase).toBe("error");
    await app.session.signedIn("alex@example.com");
    expect(store.getSnapshot().phase).not.toBe("error");
    expect(store.getSnapshot().error).toBeNull();
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(app.calls).toContain("engine.start");
  });
});

describe("the app comes back after the browser closed the storage connection", () => {
  /** A store whose disk the test can close from outside, as the browser does in the background. */
  async function storeWithClosableDisk(inner: OpenDisk = openDisk) {
    const seen = { opens: 0, handlers: null as OpenHandlers | null };
    const open: OpenDisk = (name, handlers) => {
      seen.opens += 1;
      seen.handlers = handlers;
      return inner(name, handlers);
    };
    const store = new LocalStore({ name: dbName(), clock: testClock(), openDisk: open });
    await store.open();
    store.transaction(() => store.setInitialised(true));
    store.addText("Oat milk");
    await store.whenPersisted();
    await store.close();
    seen.opens = 0;
    return { store, seen };
  }

  it("a closed connection is reopened on wake and the list is back without a tap", async () => {
    const { store, seen } = await storeWithClosableDisk();
    const app = makeApp({ store });
    const m = await renderApp(app);
    expect(text(m.el)).toContain("Oat milk");
    expect(seen.opens).toBe(1);

    await act(async () => {
      seen.handlers?.onClose(); // the browser closed it while the app was away
    });
    await settle();
    expect(text(m.el)).not.toContain("Oat milk");
    expect(store.getSnapshot().error?.code).toBe("closed");

    await act(async () => {
      app.wake();
    });
    await settle();
    expect(seen.opens).toBe(2);
    expect(store.getSnapshot().error).toBeNull();
    expect(text(m.el)).toContain("Oat milk");
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
  });

  it("a wake while the reopen is still running does not start another", async () => {
    const gate = gatedDisk();
    const { store, seen } = await storeWithClosableDisk(gate.open);
    const app = makeApp({ store });
    await renderApp(app);
    await act(async () => {
      seen.handlers?.onClose();
    });
    await settle();
    gate.holdingReads = true;
    await act(async () => {
      app.wake();
    });
    await settle();
    await act(async () => {
      app.wake();
      app.wake();
    });
    await settle();
    expect(seen.opens).toBe(2); // one reopen, however many wakes
    gate.holdingReads = false;
    gate.releaseRead();
    await settle();
    expect(store.getSnapshot().error).toBeNull();
    expect(seen.opens).toBe(2);
  });

  it("a write that failed and could not be re-read is reopened on wake", async () => {
    const broken = { on: false };
    const failing: OpenDisk = async (name, handlers) => {
      const disk = await openDisk(name, handlers);
      return {
        ...disk,
        commit: (writes) => (broken.on ? Promise.reject(new Error("gone")) : disk.commit(writes)),
        readAll: () => (broken.on ? Promise.reject(new Error("gone")) : disk.readAll()),
      };
    };
    const { store, seen } = await storeWithClosableDisk(failing);
    const app = makeApp({ store });
    const m = await renderApp(app);
    broken.on = true;
    store.addText("Flour");
    await settle();
    expect(store.getSnapshot().error?.code).toBe("commit-failed");
    expect(store.getSnapshot().error?.reloadFailed).toBe(true);
    broken.on = false;
    await act(async () => {
      app.wake();
    });
    await settle();
    expect(seen.opens).toBe(2);
    expect(store.getSnapshot().error).toBeNull();
    expect(text(m.el)).toContain("Oat milk");
  });

  it("a hidden page does not reopen", async () => {
    const { store, seen } = await storeWithClosableDisk();
    let visible = false;
    const app = makeApp({ store, visible: () => visible });
    await renderApp(app);
    await act(async () => {
      seen.handlers?.onClose();
    });
    await settle();
    await act(async () => {
      app.wake();
    });
    await settle();
    expect(seen.opens).toBe(1);
    visible = true;
    await act(async () => {
      app.wake();
    });
    await settle();
    expect(seen.opens).toBe(2);
    expect(store.getSnapshot().error).toBeNull();
  });

  it("a database newer than this version is not retried on wake", async () => {
    const name = dbName();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 99);
      req.onupgradeneeded = () => req.result.createObjectStore("future", { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    let opens = 0;
    const store = new LocalStore({
      name,
      clock: testClock(),
      openDisk: (n, h) => {
        opens += 1;
        return openDisk(n, h);
      },
    });
    const app = makeApp({ store });
    await renderApp(app);
    expect(app.session.getSnapshot().phase.kind).toBe("store-error");
    expect(opens).toBe(1);
    await act(async () => {
      app.wake();
    });
    await settle();
    expect(opens).toBe(1);
  });

  it("a write that failed but could be re-read from disk is left to the person's tap", async () => {
    const flaky = flakyDisk();
    const { store, seen } = await storeWithClosableDisk(flaky.open);
    const app = makeApp({ store });
    await renderApp(app);
    flaky.failAt.add(flaky.attempts() + 1);
    store.addText("Flour");
    await settle();
    expect(store.getSnapshot().error?.code).toBe("commit-failed");
    expect(store.getSnapshot().error?.reloadFailed).toBe(false);
    await act(async () => {
      app.wake();
    });
    await settle();
    expect(seen.opens).toBe(1);
    expect(store.getSnapshot().error?.code).toBe("commit-failed");
  });
});
