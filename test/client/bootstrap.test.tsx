import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app.tsx";
import { type OpenDisk, openDisk, StoreError } from "../../src/data/db.ts";
import { LocalStore } from "../../src/data/store.ts";
import {
  button,
  cleanupMounted,
  click,
  makeApp,
  memoryStorage,
  mount,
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

describe("start-up", () => {
  it("a valid session: starts syncing and shows the list", async () => {
    const app = makeApp({ store: await seededStore() });
    const m = await renderApp(app);
    // Changed for F4: syncing starts first; the session check only learns the address afterwards.
    expect(app.calls).toEqual(["engine.start", "auth.session"]);
    expect(app.session.getSnapshot()).toMatchObject({
      phase: { kind: "ready" },
      email: "alex@example.com",
    });
    expect(text(m.el)).toContain("Add items");
  });

  it("a JSON 401 with local data still shows the list, keeps the queue, and starts syncing (F4)", async () => {
    // Changed for F4: the list on the phone is not held back by the session check. An expired
    // session shows itself as the engine's own "Sign in to sync" (see review-session.test.tsx).
    const app = makeApp({ store: await seededStore() });
    app.auth.session.mockResolvedValue({ kind: "signed-out" });
    const m = await renderApp(app);
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(text(m.el)).toContain("Add items");
    expect(app.destroySpy).not.toHaveBeenCalled();
    expect(app.store.getSnapshot().queueLength).toBe(1);
    expect(app.store.getSnapshot().initialised).toBe(true);
    expect(app.calls).toContain("engine.start");
  });

  it("signing in again after a 401 resumes the same store without reopening it from scratch", async () => {
    const app = makeApp({ store: await seededStore() });
    app.auth.session.mockResolvedValue({ kind: "signed-out" });
    await renderApp(app);
    await act(async () => app.session.signedIn("alex@example.com"));
    expect(app.store.getSnapshot().queueLength).toBe(1);
    expect(app.calls.slice(-3)).toEqual(["persist", "engine.start", "engine.resume"]);
  });

  it("offline with data on the phone: the list, and the engine reports the offline state", async () => {
    const app = makeApp({ store: await seededStore() });
    app.auth.session.mockResolvedValue({ kind: "offline" });
    const m = await renderApp(app);
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(app.calls).toContain("engine.start");
    expect(text(m.el)).toContain("Add items");
  });

  it("a phone that knows it is offline does not even ask the server", async () => {
    const app = makeApp({ store: await seededStore(), online: false });
    await renderApp(app);
    expect(app.auth.session).not.toHaveBeenCalled();
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
  });

  it("offline with no data: sign-in with a 'needs a connection' note", async () => {
    const app = makeApp();
    app.auth.session.mockResolvedValue({ kind: "offline" });
    const m = await renderApp(app);
    expect(app.session.getSnapshot().phase).toEqual({
      kind: "sign-in",
      needsConnection: true,
      canCancel: false,
    });
    expect(text(m.el)).toContain("Needs a connection");
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
    expect(app.calls).not.toContain("engine.start");
  });

  it("offline before the first full pull finished: a signed-in phone still shows what it has", async () => {
    // Signed in, added something while the first pull was still running, then lost the connection
    // and reopened the app: the change waiting on the phone must not hide behind a sign-in form.
    const store = new LocalStore({ name: dbName(), clock: testClock() });
    await store.open();
    store.addText("Oat milk");
    await store.whenPersisted();
    await store.close();
    const storage = memoryStorage({ "provisions.account": "person@example.com" });
    const app = makeApp({ store, storage });
    app.auth.session.mockResolvedValue({ kind: "offline" });
    const m = await renderApp(app);
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(app.calls).toContain("engine.start");
    expect(text(m.el)).toContain("Oat milk");
    expect(text(m.el)).not.toContain("Needs a connection");
  });

  it("the same phone, known to be offline, does not ask the server either", async () => {
    const store = new LocalStore({ name: dbName(), clock: testClock() });
    const storage = memoryStorage({ "provisions.account": "person@example.com" });
    const app = makeApp({ store, storage, online: false });
    await renderApp(app);
    expect(app.auth.session).not.toHaveBeenCalled();
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
  });

  it("shows a loading state, never an empty list, while the store opens", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: OpenDisk = async (name, handlers) => {
      await gate;
      return openDisk(name, handlers);
    };
    const store = new LocalStore({ name: dbName(), clock: testClock(), openDisk: slow });
    const app = makeApp({ store });
    const m = await mount(<App services={app.services} />);
    void app.session.start();
    await settle();
    expect(text(m.el)).toContain("Loading");
    expect(text(m.el)).not.toContain("Add items");
    expect(app.auth.session).not.toHaveBeenCalled();
    await act(async () => release());
    await settle();
    expect(text(m.el)).toContain("Add items");
  });
});

describe("store errors", () => {
  it("an error screen with a retry; nothing is deleted; retrying reopens", async () => {
    let failing = true;
    const flaky: OpenDisk = async (name, handlers) => {
      if (failing) throw new Error("disk unavailable");
      return openDisk(name, handlers);
    };
    const store = new LocalStore({ name: dbName(), clock: testClock(), openDisk: flaky });
    const app = makeApp({ store });
    const m = await renderApp(app);
    expect(app.session.getSnapshot().phase.kind).toBe("store-error");
    expect(text(m.el)).toContain("Storage problem");
    expect(text(m.el)).toContain("Nothing has been deleted");
    expect(app.destroySpy).not.toHaveBeenCalled();
    expect(app.auth.session).not.toHaveBeenCalled();
    expect(app.calls).not.toContain("engine.start");

    failing = false;
    await click(button(m.el, "Try again"));
    await settle();
    expect(app.session.getSnapshot().phase.kind).toBe("ready"); // the session answered
  });

  it("a database from a newer version says to update the app, and deletes nothing", async () => {
    const newer: OpenDisk = async () => {
      throw new StoreError("newer-schema");
    };
    const store = new LocalStore({ name: dbName(), clock: testClock(), openDisk: newer });
    const app = makeApp({ store });
    const m = await renderApp(app);
    expect(text(m.el)).toContain("Update the app");
    expect(text(m.el)).toContain("saved by a newer version");
    expect(app.destroySpy).not.toHaveBeenCalled();
    expect(app.calls).not.toContain("engine.start");
  });
});
