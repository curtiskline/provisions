// Installing the app. Android and desktop Chrome offer a prompt (captured here, shown in settings
// on request, never pushed). iPhone and iPad have no prompt: a Safari TAB must be told to use
// Add to Home Screen, because storage is not shared between Safari and the installed app.

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
}

export interface InstallEnvironment {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  /** navigator.standalone (iOS) */
  navigatorStandalone: boolean;
  /** display-mode: standalone */
  displayStandalone: boolean;
}

export function currentEnvironment(): InstallEnvironment {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    userAgent: nav.userAgent,
    platform: nav.platform ?? "",
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    navigatorStandalone: nav.standalone === true,
    displayStandalone:
      typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches,
  };
}

export function isStandalone(env: InstallEnvironment): boolean {
  return env.navigatorStandalone || env.displayStandalone;
}

/** An iPhone or iPad. iPadOS reports a Mac user agent, so a touch screen gives it away. */
export function isIos(env: InstallEnvironment): boolean {
  if (/iPhone|iPad|iPod/.test(env.userAgent)) return true;
  return /Macintosh/.test(env.userAgent) && env.maxTouchPoints > 1;
}

/** True in a browser tab on iPhone or iPad: show the Add to Home Screen steps first. */
export function needsInstallHint(env: InstallEnvironment): boolean {
  return isIos(env) && !isStandalone(env);
}

export interface InstallPrompt {
  getSnapshot(): boolean;
  subscribe(listener: () => void): () => void;
  /** Show the browser's install prompt. */
  prompt(): Promise<void>;
}

/** Listens for beforeinstallprompt from the moment it is called; call it at startup. */
export function captureInstallPrompt(target: Window = window): InstallPrompt {
  let event: BeforeInstallPromptEvent | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  target.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    event = e as BeforeInstallPromptEvent;
    emit();
  });
  target.addEventListener("appinstalled", () => {
    event = null;
    emit();
  });
  return {
    getSnapshot: () => event !== null,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt() {
      const pending = event;
      if (pending === null) return;
      event = null;
      emit();
      await pending.prompt();
    },
  };
}
