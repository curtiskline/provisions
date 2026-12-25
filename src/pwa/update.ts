// The update state machine. A new version of the app WAITS (the service worker has installed it
// but not taken over). It is applied (the waiting worker is told to take over, then the page
// reloads once) when:
//   - the person taps "Update"                         (always, at once)
//   - the app is launched and one is already waiting   (automatic)
//   - the server says "update required" and one waits  (automatic)
//   - another tab already switched to the new version  (automatic reload)
// Automatic applies NEVER happen while a field has focus (they wait until focus leaves) and happen
// at most once per running build, so a worker that fails to take over cannot cause a reload loop.
// Everything outside the machine is injected, so it is tested without a browser.

export interface UpdateState {
  /** A new version is installed and waiting to take over. */
  waiting: boolean;
  /** An apply is under way (the page is about to reload). */
  applying: boolean;
  /** The server needs a newer client and none is waiting: close and reopen the app. */
  needsRestart: boolean;
}

export interface UpdateDeps {
  /** Identifies the running build; the one-reload guard is keyed on it. */
  currentBuild: string;
  /** Tell the waiting worker to take over. */
  skipWaiting(): void;
  /** Ask the browser to look for a newer service worker now. */
  checkForUpdate(): void;
  reload(): void;
  /** True while an input, textarea, select or contenteditable element has focus. */
  isEditing(): boolean;
  /** Calls back after focus may have left a field. Returns the unsubscribe. */
  onFocusChange(callback: () => void): () => void;
  /** The build an automatic reload was last done from (survives the reload). */
  guard: { get(): string | null; set(build: string): void };
  /** Repeat `fn` every `ms`. Returns the cancel. */
  every(ms: number, fn: () => void): () => void;
  /** Run `fn` once after `ms`. Returns the cancel. */
  later(ms: number, fn: () => void): () => void;
}

/** How often a persisting "update required" with nothing waiting looks for a new version. */
export const CHECK_EVERY_MS = 5 * 60_000;
/** If the worker has not taken over this long after being told to, reload anyway. */
export const TAKEOVER_TIMEOUT_MS = 4000;

export interface Updater {
  getSnapshot(): UpdateState;
  subscribe(listener: () => void): () => void;
  /** A new version is installed. `atLaunch`: it was already waiting when the app opened. */
  versionWaiting(atLaunch: boolean): void;
  /** The server's "update required" flag changed. */
  setUpdateRequired(required: boolean): void;
  /** The person tapped "Update". */
  applyNow(): void;
  /** The page's controlling worker changed (it took over, here or from another tab). */
  controllerChanged(): void;
  dispose(): void;
}

type Pending = "apply" | "reload" | null;

export function createUpdater(deps: UpdateDeps): Updater {
  let state: UpdateState = { waiting: false, applying: false, needsRestart: false };
  let updateRequired = false;
  let pending: Pending = null;
  let reloading = false;
  const listeners = new Set<() => void>();
  let stopPolling: (() => void) | null = null;
  let cancelTakeover: (() => void) | null = null;
  let stopFocus: (() => void) | null = null;

  const set = (patch: Partial<UpdateState>) => {
    const next = { ...state, ...patch };
    if (
      next.waiting === state.waiting &&
      next.applying === state.applying &&
      next.needsRestart === state.needsRestart
    ) {
      return;
    }
    state = next;
    for (const listener of [...listeners]) listener();
  };

  const refreshNeedsRestart = () => {
    const needs = updateRequired && !state.waiting && !state.applying;
    set({ needsRestart: needs });
    if (needs && stopPolling === null) {
      deps.checkForUpdate();
      stopPolling = deps.every(CHECK_EVERY_MS, deps.checkForUpdate);
    } else if (!needs && stopPolling !== null) {
      stopPolling();
      stopPolling = null;
    }
  };

  const doReload = () => {
    if (reloading) return;
    reloading = true;
    cancelTakeover?.();
    cancelTakeover = null;
    set({ applying: true });
    deps.reload();
  };

  const doApply = () => {
    set({ applying: true });
    deps.skipWaiting();
    // Normally controllerChanged() reloads. If the worker never takes over, reload anyway.
    cancelTakeover?.();
    cancelTakeover = deps.later(TAKEOVER_TIMEOUT_MS, doReload);
  };

  /** Run the wanted automatic action if allowed: not while editing, once per build. */
  const flush = () => {
    if (pending === null || state.applying) return;
    if (deps.isEditing()) {
      // Wait: the focus listener calls flush again.
      stopFocus ??= deps.onFocusChange(flush);
      return;
    }
    const action = pending;
    pending = null;
    stopFocus?.();
    stopFocus = null;
    if (deps.guard.get() === deps.currentBuild) return; // already reloaded once from this build
    deps.guard.set(deps.currentBuild);
    if (action === "apply") doApply();
    else doReload();
  };

  const want = (action: Exclude<Pending, null>) => {
    // An apply outranks a plain reload.
    if (pending !== "apply") pending = action;
    flush();
  };

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    versionWaiting(atLaunch) {
      set({ waiting: true });
      refreshNeedsRestart();
      if (atLaunch || updateRequired) want("apply");
    },
    setUpdateRequired(required) {
      updateRequired = required;
      refreshNeedsRestart();
      if (required && state.waiting) want("apply");
    },
    applyNow() {
      if (!state.waiting || state.applying) return;
      doApply();
    },
    controllerChanged() {
      if (state.applying) {
        doReload();
        return;
      }
      // Another tab switched versions: this page is now out of step with its worker.
      want("reload");
    },
    dispose() {
      stopPolling?.();
      stopFocus?.();
      cancelTakeover?.();
      stopPolling = stopFocus = cancelTakeover = null;
      listeners.clear();
    },
  };
}

/** Feed the sync engine's "update required" flag to the updater. Returns the unsubscribe. */
export function followUpdateRequired(
  engine: { subscribe(l: () => void): () => void; getSnapshot(): { updateRequired: boolean } },
  updater: Pick<Updater, "setUpdateRequired">,
): () => void {
  const push = () => updater.setUpdateRequired(engine.getSnapshot().updateRequired);
  push();
  return engine.subscribe(push);
}
