// The half-finished sign-in and the pending sign-out, kept in localStorage so a reload (for
// example returning from the Mail app to an installed app) does not lose them.

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const SIGN_IN_KEY = "provisions.sign-in";
const SIGN_OUT_KEY = "provisions.sign-out-pending";
const ACCOUNT_KEY = "provisions.account";

/** How long a pending address waits on the code step. */
export const PENDING_TTL_MS = 15 * 60_000;

export interface PendingSignIn {
  email: string;
  step: "code";
  /** Device time the last code was requested. */
  at: number;
}

/** localStorage, or an in-memory stand-in where it is blocked (private modes, tests). */
export function defaultStorage(): KeyValue {
  try {
    const probe = "provisions.probe";
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
  }
}

function guarded<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export function loadPendingSignIn(storage: KeyValue, now: number): PendingSignIn | null {
  const raw = guarded(() => storage.getItem(SIGN_IN_KEY), null);
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingSignIn> | null;
    if (
      value !== null &&
      typeof value.email === "string" &&
      value.step === "code" &&
      typeof value.at === "number" &&
      now - value.at < PENDING_TTL_MS &&
      now >= value.at - PENDING_TTL_MS
    ) {
      return { email: value.email, step: "code", at: value.at };
    }
  } catch {
    // unreadable: fall through and remove it
  }
  clearPendingSignIn(storage);
  return null;
}

export function savePendingSignIn(storage: KeyValue, pending: PendingSignIn): void {
  guarded(() => storage.setItem(SIGN_IN_KEY, JSON.stringify(pending)), undefined);
}

export function clearPendingSignIn(storage: KeyValue): void {
  guarded(() => storage.removeItem(SIGN_IN_KEY), undefined);
}

/** The pending sign-out: a boolean and nothing else. */
export const pendingSignOut = {
  isSet: (storage: KeyValue): boolean =>
    guarded(() => storage.getItem(SIGN_OUT_KEY) === "1", false),
  set: (storage: KeyValue): void => guarded(() => storage.setItem(SIGN_OUT_KEY, "1"), undefined),
  clear: (storage: KeyValue): void => guarded(() => storage.removeItem(SIGN_OUT_KEY), undefined),
};

/** The address last signed in on this phone, for the settings sheet when offline. */
export const account = {
  get: (storage: KeyValue): string | null => guarded(() => storage.getItem(ACCOUNT_KEY), null),
  set: (storage: KeyValue, email: string): void =>
    guarded(() => storage.setItem(ACCOUNT_KEY, email), undefined),
  clear: (storage: KeyValue): void => guarded(() => storage.removeItem(ACCOUNT_KEY), undefined),
};
