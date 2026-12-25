import { afterEach, describe, expect, it, vi } from "vitest";
import { pendingSignOut } from "../../src/auth/pending.ts";
import { LocalStore } from "../../src/data/store.ts";
import { createSyncEngine } from "../../src/data/sync.ts";
import {
  button,
  channelBus,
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
import { dbName, testClock } from "./helpers.ts";

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

const FLAG = "provisions.sign-out-pending";

async function openSettings(m: { el: HTMLElement }) {
  await click(button(m.el, "Settings"));
  await settle();
}

describe("sign-out", () => {
  it("with nothing waiting it clears the local database and returns to sign-in", async () => {
    const name = dbName();
    const store = new LocalStore({ name, clock: testClock() });
    await store.open();
    store.transaction(() => store.setInitialised(true));
    await store.whenPersisted();
    await store.close();
    const app = makeApp({ store });
    const m = await renderApp(app);
    expect(text(m.el)).toContain("Add items");
    await openSettings(m);
    await click(button(m.el, "Sign out"));
    await settle();
    expect(app.auth.signOut).toHaveBeenCalledTimes(1);
    expect(app.destroySpy).toHaveBeenCalledTimes(1);
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
    expect(app.storage.data.has(FLAG)).toBe(false);
    // The database really is gone.
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(name);
  });

  it("with changes waiting it asks first, naming the count, and signs out only when confirmed", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    await openSettings(m);
    await click(button(m.el, "Sign out"));
    expect(text(m.el)).toContain("1 change has not been sent yet and will be lost");
    expect(app.auth.signOut).not.toHaveBeenCalled();
    expect(app.destroySpy).not.toHaveBeenCalled();

    // Cancelling changes nothing.
    await click(button(m.el, "Cancel"));
    expect(app.auth.signOut).not.toHaveBeenCalled();
    expect(button(m.el, "Sign out")).not.toBeNull();

    await click(button(m.el, "Sign out"));
    await click(button(m.el, "Sign out anyway"));
    await settle();
    expect(app.auth.signOut).toHaveBeenCalledTimes(1);
    expect(app.destroySpy).toHaveBeenCalledTimes(1);
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
  });

  it("happens in order: stop syncing, tell other tabs, end the session, delete local data, clear caches", async () => {
    const app = makeApp({ store: await seededStore() });
    await renderApp(app);
    app.calls.length = 0;
    await app.session.signOut();
    expect(app.calls).toEqual([
      "engine.stop",
      "channel.post",
      "auth.signOut",
      "store.destroy",
      "caches.clear",
    ]);
    expect(app.session.getSnapshot().phase.kind).toBe("sign-in");
    expect(app.session.getSnapshot().email).toBeNull();
  });

  it("offline: still clears local data and records a pending sign-out (a boolean and nothing else)", async () => {
    const app = makeApp({ store: await seededStore() });
    app.auth.signOut.mockResolvedValue("offline");
    await renderApp(app);
    await app.session.signOut();
    expect(app.destroySpy).toHaveBeenCalledTimes(1);
    expect(app.storage.data.get(FLAG)).toBe("1");
    expect([...app.storage.data.keys()].filter((k) => k.includes("sign-out"))).toEqual([FLAG]);
    expect(app.session.getSnapshot().phase).toEqual({ kind: "finishing-sign-out", offline: true });
  });

  it("a second tab that hears the broadcast shows sign-in and never deletes the database", async () => {
    const bus = channelBus();
    const store = await seededStore();
    const a = makeApp({ store, bus, tabId: "tab-a" });
    const b = makeApp({
      store: new LocalStore({ name: dbName(), clock: testClock() }),
      bus,
      tabId: "tab-b",
    });
    await a.session.start();
    await b.session.start();
    expect(b.session.getSnapshot().phase.kind).toBe("ready");
    b.calls.length = 0;

    await a.session.signOut();
    await settle();

    expect(b.session.getSnapshot().phase.kind).toBe("sign-in");
    expect(b.calls).toContain("engine.stop");
    expect(b.destroySpy).not.toHaveBeenCalled();
    expect(b.auth.signOut).not.toHaveBeenCalled();
    expect(a.destroySpy).toHaveBeenCalledTimes(1);
  });
});

describe("a pending sign-out", () => {
  it("is finished before anything else: no session check and no sync until the server has ended the session", async () => {
    const calls: string[] = [];
    const store = await seededStore();
    const requests: string[] = [];
    // The REAL sync engine, with a recording fetch: nothing may reach /api/sync.
    const engine = createSyncEngine(store, {
      env: {
        fetch: async (url) => {
          requests.push(url);
          return {
            status: 200,
            headers: { get: () => "application/json" },
            text: async () => "{}",
          };
        },
        createChannel: () => null,
      },
    });
    const auth = fakeAuth(calls);
    // The cookie is still valid, so a session check would succeed: it must not even be asked.
    auth.signOut.mockImplementationOnce(async () => {
      calls.push("auth.signOut");
      return "offline";
    });
    const storage = memoryStorage({ [FLAG]: "1" });
    const app = makeApp({ store, auth, calls, storage, engine });
    await app.session.start();

    // Launch with the flag and no connection: stuck on the finishing screen. Changed for F10: the
    // local database is deleted first, so "already cleared" on that screen is true.
    expect(app.session.getSnapshot().phase).toEqual({ kind: "finishing-sign-out", offline: true });
    expect(calls).toEqual(["store.destroy", "auth.signOut"]);
    expect(requests).toEqual([]);
    expect(pendingSignOut.isSet(storage)).toBe(true);

    // Coming back to the foreground retries the sign-out request; only then is the flag cleared.
    app.wake();
    await settle();
    expect(calls).toEqual(["store.destroy", "auth.signOut", "auth.signOut", "caches.clear"]);
    expect(pendingSignOut.isSet(storage)).toBe(false);
    expect(app.session.getSnapshot().phase.kind).toBe("sign-in");
    expect(auth.session).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("the sign-out request is the first network call of the launch, ahead of /api/session", async () => {
    const calls: string[] = [];
    const storage = memoryStorage({ [FLAG]: "1" });
    const app = makeApp({ calls, storage });
    await app.session.start();
    // Changed for F10: the local delete (not a network call) comes first; the first call to the
    // server is still the sign-out.
    expect(calls.filter((c) => c.startsWith("auth."))[0]).toBe("auth.signOut");
    expect(calls).not.toContain("auth.session");
    expect(calls).not.toContain("engine.start");
    expect(app.session.getSnapshot().phase.kind).toBe("sign-in");
  });

  it("the finishing screen shows while offline and offers a retry", async () => {
    const auth = fakeAuth();
    auth.signOut.mockResolvedValueOnce("offline");
    const app = makeApp({ auth, storage: memoryStorage({ [FLAG]: "1" }) });
    const m = await renderApp(app);
    expect(text(m.el)).toContain("Needs a connection to finish signing out");
    expect(m.el.querySelector("input[type=email]")).toBeNull();
    await click(button(m.el, "Try again"));
    await settle();
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
  });
});
