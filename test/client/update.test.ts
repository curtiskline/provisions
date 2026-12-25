import { describe, expect, it, vi } from "vitest";
import {
  CHECK_EVERY_MS,
  createUpdater,
  followUpdateRequired,
  TAKEOVER_TIMEOUT_MS,
  type UpdateDeps,
} from "../../src/pwa/update.ts";

/** Deps with every effect recorded, a settable focus state and a manual clock. */
function harness(build = "build-1", stored: string | null = null) {
  const log: string[] = [];
  let editing = false;
  let focusCallbacks: Array<() => void> = [];
  const timers: Array<{ ms: number; fn: () => void; repeat: boolean; live: boolean }> = [];
  let guard = stored;
  const deps: UpdateDeps = {
    currentBuild: build,
    skipWaiting: () => void log.push("skipWaiting"),
    checkForUpdate: () => void log.push("check"),
    reload: () => void log.push("reload"),
    isEditing: () => editing,
    onFocusChange: (cb) => {
      focusCallbacks.push(cb);
      return () => {
        focusCallbacks = focusCallbacks.filter((c) => c !== cb);
      };
    },
    guard: {
      get: () => guard,
      set: (b) => {
        guard = b;
      },
    },
    every: (ms, fn) => {
      const t = { ms, fn, repeat: true, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
    later: (ms, fn) => {
      const t = { ms, fn, repeat: false, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
  };
  const updater = createUpdater(deps);
  return {
    updater,
    log,
    timers,
    guard: () => guard,
    setEditing(value: boolean) {
      editing = value;
    },
    /** Focus left a field: tell the listeners (after the field state is changed). */
    focusLeft() {
      editing = false;
      for (const cb of [...focusCallbacks]) cb();
    },
    fire(ms: number) {
      for (const t of timers.filter((x) => x.live && x.ms === ms)) {
        t.fn();
        if (!t.repeat) t.live = false;
      }
    },
  };
}

describe("update state machine", () => {
  it("starts with nothing waiting", () => {
    const h = harness();
    expect(h.updater.getSnapshot()).toEqual({
      waiting: false,
      applying: false,
      needsRestart: false,
    });
  });

  it("a version found while running only waits: it shows an Update prompt and applies nothing", () => {
    const h = harness();
    h.updater.versionWaiting(false);
    expect(h.updater.getSnapshot().waiting).toBe(true);
    expect(h.log).toEqual([]);
  });

  it("tapping Update tells the worker to take over, then reloads once it has", () => {
    const h = harness();
    h.updater.versionWaiting(false);
    h.updater.applyNow();
    expect(h.log).toEqual(["skipWaiting"]);
    expect(h.updater.getSnapshot().applying).toBe(true);
    h.updater.controllerChanged();
    expect(h.log).toEqual(["skipWaiting", "reload"]);
    // A repeated tap or event does not start another.
    h.updater.applyNow();
    expect(h.log).toEqual(["skipWaiting", "reload"]);
  });

  it("Update does nothing when no version is waiting", () => {
    const h = harness();
    h.updater.applyNow();
    expect(h.log).toEqual([]);
  });

  it("a tap applies even while a field has focus (the tap is the intent)", () => {
    const h = harness();
    h.setEditing(true);
    h.updater.versionWaiting(false);
    h.updater.applyNow();
    expect(h.log).toEqual(["skipWaiting"]);
  });

  it("a version already waiting at launch is applied at once", () => {
    const h = harness();
    h.updater.versionWaiting(true);
    expect(h.log).toEqual(["skipWaiting"]);
    h.updater.controllerChanged();
    expect(h.log).toEqual(["skipWaiting", "reload"]);
  });

  it("an automatic apply is not made while a field has focus, and is made when focus leaves", () => {
    const h = harness();
    h.setEditing(true);
    h.updater.versionWaiting(true);
    expect(h.log).toEqual([]);
    h.focusLeft();
    expect(h.log).toEqual(["skipWaiting"]);
    // Only once.
    h.focusLeft();
    expect(h.log).toEqual(["skipWaiting"]);
  });

  it("'update required' with a waiting version applies it and reloads exactly once", () => {
    const h = harness();
    h.updater.versionWaiting(false);
    h.updater.setUpdateRequired(true);
    expect(h.log).toEqual(["skipWaiting"]);
    h.updater.controllerChanged();
    expect(h.log).toEqual(["skipWaiting", "reload"]);
    h.updater.controllerChanged();
    expect(h.log.filter((x) => x === "reload")).toHaveLength(1);
  });

  it("'update required' before the version arrives applies it when it does", () => {
    const h = harness();
    h.updater.setUpdateRequired(true);
    expect(h.updater.getSnapshot().needsRestart).toBe(true);
    h.updater.versionWaiting(false);
    expect(h.log).toContain("skipWaiting");
    expect(h.updater.getSnapshot().needsRestart).toBe(false);
  });

  it("'update required' while a field has focus waits for focus to leave", () => {
    const h = harness();
    h.updater.versionWaiting(false);
    h.setEditing(true);
    h.updater.setUpdateRequired(true);
    expect(h.log).toEqual([]);
    h.focusLeft();
    expect(h.log).toEqual(["skipWaiting"]);
  });

  it("never loops: a second automatic apply from the same build is refused", () => {
    // First: the automatic apply from build-1 is made and recorded.
    const first = harness("build-1");
    first.updater.versionWaiting(true);
    expect(first.log).toEqual(["skipWaiting"]);
    expect(first.guard()).toBe("build-1");

    // The page reloaded but is still build-1 and a version is still waiting (the worker did not
    // take over): nothing automatic happens again.
    const second = harness("build-1", "build-1");
    second.updater.versionWaiting(true);
    second.updater.setUpdateRequired(true);
    expect(second.log).toEqual([]);
    // The person can still tap Update.
    second.updater.applyNow();
    expect(second.log).toEqual(["skipWaiting"]);
  });

  it("a later build may reload automatically once more", () => {
    const h = harness("build-2", "build-1");
    h.updater.versionWaiting(true);
    expect(h.log).toEqual(["skipWaiting"]);
    expect(h.guard()).toBe("build-2");
  });

  it("reloads anyway if the worker never takes over", () => {
    const h = harness();
    h.updater.versionWaiting(false);
    h.updater.applyNow();
    expect(h.log).toEqual(["skipWaiting"]);
    h.fire(TAKEOVER_TIMEOUT_MS);
    expect(h.log).toEqual(["skipWaiting", "reload"]);
  });

  it("does not reload twice when the takeover arrives before the timeout", () => {
    const h = harness();
    h.updater.versionWaiting(false);
    h.updater.applyNow();
    h.updater.controllerChanged();
    h.fire(TAKEOVER_TIMEOUT_MS);
    expect(h.log.filter((x) => x === "reload")).toHaveLength(1);
  });

  it("another tab switching versions reloads this one, subject to focus and the guard", () => {
    const h = harness();
    h.setEditing(true);
    h.updater.controllerChanged();
    expect(h.log).toEqual([]);
    h.focusLeft();
    expect(h.log).toEqual(["reload"]);

    const guarded = harness("build-1", "build-1");
    guarded.updater.controllerChanged();
    expect(guarded.log).toEqual([]);
  });

  it("'update required' with nothing waiting asks to close and reopen, and looks for a version periodically", () => {
    const h = harness();
    h.updater.setUpdateRequired(true);
    expect(h.updater.getSnapshot()).toEqual({
      waiting: false,
      applying: false,
      needsRestart: true,
    });
    expect(h.log).toEqual(["check"]);
    h.fire(CHECK_EVERY_MS);
    h.fire(CHECK_EVERY_MS);
    expect(h.log).toEqual(["check", "check", "check"]);
    // It stops when the flag clears.
    h.updater.setUpdateRequired(false);
    expect(h.updater.getSnapshot().needsRestart).toBe(false);
    h.fire(CHECK_EVERY_MS);
    expect(h.log).toHaveLength(3);
  });

  it("notifies subscribers only on a real change", () => {
    const h = harness();
    const listener = vi.fn();
    h.updater.subscribe(listener);
    h.updater.setUpdateRequired(false);
    expect(listener).not.toHaveBeenCalled();
    h.updater.versionWaiting(false);
    expect(listener).toHaveBeenCalledTimes(1);
    const snapshot = h.updater.getSnapshot();
    expect(h.updater.getSnapshot()).toBe(snapshot);
  });

  it("follows the sync engine's updateRequired flag", () => {
    const h = harness();
    let required = false;
    const listeners = new Set<() => void>();
    const engine = {
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
      getSnapshot: () => ({ updateRequired: required }),
    };
    h.updater.versionWaiting(false);
    const stop = followUpdateRequired(engine, h.updater);
    expect(h.log).toEqual([]);
    required = true;
    for (const l of listeners) l();
    expect(h.log).toEqual(["skipWaiting"]);
    stop();
    expect(listeners.size).toBe(0);
  });
});
