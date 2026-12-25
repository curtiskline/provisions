// Registers the service worker (production builds only) and connects it to the update machine.
// A module, never an inline script: the Content-Security-Policy forbids those.

import type { KeyValue } from "../auth/pending.ts";
import { APP_BUILD } from "../config.ts";
import { createUpdater, type Updater } from "./update.ts";

const GUARD_KEY = "provisions.reloaded-from";
const SW_URL = "/sw.js";
/** A stuck commit must not hold an update back for longer than this. */
export const RELOAD_WAIT_MS = 2000;

/**
 * sessionStorage, or an in-memory stand-in where it is blocked. The "already reloaded for this
 * build" guard is per tab: a second tab must still reload when the worker changes under it.
 */
export function tabStorage(): KeyValue {
  try {
    const probe = "provisions.probe";
    sessionStorage.setItem(probe, "1");
    sessionStorage.removeItem(probe);
    return sessionStorage;
  } catch {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
  }
}

/** The real browser dependencies of the update machine. */
export function browserUpdateDeps(
  registration: () => ServiceWorkerRegistration | null,
  storage: KeyValue = tabStorage(),
  /** Resolves when this page's pending changes are on disk. */
  whenPersisted: () => Promise<void> = () => Promise.resolve(),
  reloadPage: () => void = () => window.location.reload(),
) {
  return {
    currentBuild: APP_BUILD,
    skipWaiting: () => registration()?.waiting?.postMessage({ type: "SKIP_WAITING" }),
    checkForUpdate: () =>
      void registration()
        ?.update()
        .catch(() => undefined),
    // Reload only once what was just changed is on disk (never longer than RELOAD_WAIT_MS).
    reload: () => {
      const cap = new Promise<void>((resolve) => setTimeout(resolve, RELOAD_WAIT_MS));
      void Promise.race([whenPersisted().catch(() => undefined), cap]).finally(reloadPage);
    },
    isEditing: () => {
      const el = document.activeElement;
      if (!(el instanceof HTMLElement)) return false;
      return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
    },
    onFocusChange: (callback: () => void) => {
      // focusout fires before document.activeElement moves; look after it has.
      const handler = () => void setTimeout(callback, 0);
      document.addEventListener("focusout", handler);
      return () => document.removeEventListener("focusout", handler);
    },
    guard: {
      get: () => storage.getItem(GUARD_KEY),
      set: (build: string) => storage.setItem(GUARD_KEY, build),
    },
    every: (ms: number, fn: () => void) => {
      const handle = setInterval(fn, ms);
      return () => clearInterval(handle);
    },
    later: (ms: number, fn: () => void) => {
      const handle = setTimeout(fn, ms);
      return () => clearTimeout(handle);
    },
  };
}

export interface ServiceWorkerSetup {
  enabled: boolean;
  /** Resolves when this page's pending changes are on disk. */
  whenPersisted?: () => Promise<void>;
  /** For tests: the container, the "reloaded for" storage and the reload itself. */
  container?: ServiceWorkerContainer;
  storage?: KeyValue;
  reloadPage?: () => void;
}

/**
 * Create the updater and, in a production build with service worker support, register the worker
 * and report waiting versions to it. In development and tests only the updater is returned.
 */
export function setUpServiceWorker(options: ServiceWorkerSetup): Updater {
  let registration: ServiceWorkerRegistration | null = null;
  const updater = createUpdater(
    browserUpdateDeps(
      () => registration,
      options.storage,
      options.whenPersisted,
      options.reloadPage,
    ),
  );
  const container =
    options.container ?? ("serviceWorker" in navigator ? navigator.serviceWorker : null);
  if (!options.enabled || container === null) return updater;

  // Only a page that already had a worker can have a NEW version waiting; a first install is not one.
  const hadController = container.controller !== null;

  container.addEventListener("controllerchange", () => {
    if (hadController) updater.controllerChanged();
  });

  /** Follow a worker that is installing: once installed (with a page already controlled) it waits. */
  const track = (worker: ServiceWorker | null) => {
    if (worker === null) return;
    const check = () => {
      if (worker.state === "installed" && container.controller) updater.versionWaiting(false);
    };
    worker.addEventListener("statechange", check);
    check(); // it may have finished installing before it was seen
  };

  const watch = (reg: ServiceWorkerRegistration) => {
    reg.addEventListener("updatefound", () => track(reg.installing));
    // One that began installing before the listener existed.
    track(reg.installing);
  };

  const start = () => {
    container
      .register(SW_URL, { scope: "/" })
      .then((reg) => {
        registration = reg;
        watch(reg);
        if (reg.waiting && container.controller) updater.versionWaiting(true);
        // Look for a new version whenever the app comes back to the foreground.
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") void reg.update().catch(() => undefined);
        });
      })
      .catch(() => {
        // No service worker: the app still works online; there is nothing to report.
      });
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
  return updater;
}

/** Delete caches the app made at run time, keeping the precache (the offline app shell). */
export async function clearRuntimeCaches(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    for (const name of await caches.keys()) {
      if (!name.startsWith("workbox-precache")) await caches.delete(name);
    }
  } catch {
    // caches unavailable (private mode): nothing to clear
  }
}
