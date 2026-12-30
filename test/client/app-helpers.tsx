// Helpers for rendering the app shell: mount with react-dom + act, small DOM actions, and a
// fully wired set of services whose edges (network, sync engine, install, update) are fakes.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { App } from "../../src/app.tsx";
import type { AppServices } from "../../src/app-context.tsx";
import type { AuthClient } from "../../src/auth/client.ts";
import type {
  CancelResult,
  ConnectorKeyView,
  HouseholdClient,
  HouseholdView,
  InviteResult,
  KeyCreateResult,
  KeyReadResult,
  KeyRevokeResult,
  RemoveResult,
  RenameResult,
} from "../../src/auth/household.ts";
import type { JoinClient } from "../../src/auth/join.ts";
import type { KeyValue } from "../../src/auth/pending.ts";
import { LocalStore } from "../../src/data/store.ts";
import type { ChannelLike, SyncEngine, SyncSnapshot } from "../../src/data/sync.ts";
import type { InstallEnvironment, InstallPrompt } from "../../src/pwa/install.ts";
import { createUpdater, type UpdateDeps, type Updater } from "../../src/pwa/update.ts";
import { SessionController } from "../../src/session.ts";
import { dbName, isHeld, isIdle, registerStoreIdle, testClock } from "./helpers.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------- DOM

export interface Mounted {
  el: HTMLElement;
  root: Root;
  unmount(): Promise<void>;
}

const mounted: Mounted[] = [];

export async function mount(node: ReactNode): Promise<Mounted> {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(node);
  });
  const m: Mounted = {
    el,
    root,
    async unmount() {
      await act(async () => root.unmount());
      el.remove();
    },
  };
  mounted.push(m);
  return m;
}

export async function cleanupMounted(): Promise<void> {
  for (const m of mounted.splice(0)) await m.unmount().catch(() => undefined);
  // Sheets and the router touch the history and the body.
  document.body.replaceChildren();
}

const MIN_TURNS = 3;
const MAX_TURNS = 3000;

const turn = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/**
 * Wait until the app under test is idle: a few turns for promises and timers, then as many more as
 * it takes for every registered store to have its queued writes on the disk double (see
 * `registerIdle` in helpers.ts), React flushed inside act each time. While a disk double is
 * deliberately holding writes back, nothing can become idle, so only the few turns are run and the
 * test goes on to assert the "not yet" state. Fails loudly if idleness is never reached.
 */
export async function settle(): Promise<void> {
  for (let i = 0; i < MIN_TURNS; i++) await turn();
  for (let i = 0; !isHeld() && !isIdle(); i++) {
    if (i >= MAX_TURNS) throw new Error(`settle: the app was still busy after ${MAX_TURNS} turns`);
    await turn();
  }
}

/**
 * Settles until `ready` is true, for an outcome that does not come from a store write (a timer in
 * the code under test). Fails loudly instead of letting a later assertion report the old state.
 */
export async function settleUntil(ready: () => boolean, turns = 400): Promise<void> {
  for (let i = 0; !ready(); i++) {
    if (i >= turns)
      throw new Error(`settleUntil: the condition was still false after ${turns} turns`);
    await settle();
  }
}

export async function click(el: Element | null): Promise<void> {
  if (el === null) throw new Error("nothing to click");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  // What an action changes is shown once it is on disk.
  await settle();
}

export async function type(input: Element | null, value: string): Promise<void> {
  if (!(input instanceof HTMLInputElement)) throw new Error("not an input");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function button(root: ParentNode, name: string | RegExp): HTMLButtonElement | null {
  const match = (text: string) =>
    typeof name === "string" ? text.trim() === name : name.test(text);
  return (
    ([...root.querySelectorAll("button")].find(
      (b) => match(b.textContent ?? "") || match(b.getAttribute("aria-label") ?? ""),
    ) as HTMLButtonElement | undefined) ?? null
  );
}

export const text = (root: ParentNode) => root.textContent ?? "";

// ---------------------------------------------------------------- fakes

export function memoryStorage(initial: Record<string, string> = {}): KeyValue & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

export const idleSnapshot: SyncSnapshot = {
  state: "idle",
  catchingUp: false,
  updateRequired: false,
  online: true,
  visible: true,
  attention: 0,
  problemReason: null,
  storeError: null,
};

export class FakeEngine {
  calls: string[];
  private snap: SyncSnapshot = idleSnapshot;
  private readonly listeners = new Set<() => void>();
  constructor(calls: string[] = []) {
    this.calls = calls;
  }
  start = () => void this.calls.push("engine.start");
  stop = async () => void this.calls.push("engine.stop");
  resume = async () => void this.calls.push("engine.resume");
  noteSignedOut = () => {
    this.calls.push("engine.noteSignedOut");
    this.set({ state: "signed-out" });
  };
  learnHousehold = async (id: string) => {
    this.calls.push(`engine.learnHousehold ${id}`);
    return "same" as const;
  };
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };
  getSnapshot = () => this.snap;
  set(patch: Partial<SyncSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    for (const l of [...this.listeners]) l();
  }
}

export function fakeAuth(calls: string[] = []): AuthClient & {
  [K in keyof AuthClient]: ReturnType<typeof vi.fn>;
} {
  return {
    session: vi.fn(async () => {
      calls.push("auth.session");
      return { kind: "signed-in", email: "alex@example.com", householdId: null } as const;
    }),
    sendCode: vi.fn(async () => {
      calls.push("auth.sendCode");
      return "sent" as const;
    }),
    verifyCode: vi.fn(async () => {
      calls.push("auth.verifyCode");
      return "ok" as const;
    }),
    signOut: vi.fn(async () => {
      calls.push("auth.signOut");
      return "done" as const;
    }),
  };
}

/**
 * The household routes as a test double: `view` is what the server holds (change it between calls
 * to play the server's side), and every call is recorded in `calls`. By default nothing needs a
 * recent sign-in and every call succeeds.
 */
export function fakeHousehold(initial?: Partial<HouseholdView>) {
  const state = {
    view: {
      id: "household-a",
      name: "Alder Family",
      role: "owner",
      you: "alex@example.com",
      members: [
        { email: "alex@example.com", role: "owner", you: true },
        { email: "sam@example.com", role: "member", you: false },
      ],
      invitations: [],
      ...initial,
    } as HouseholdView,
    /** What the server holds about the signed-in person's connector key (never its text). */
    key: { exists: false, createdAt: null, lastUsedAt: null } as ConnectorKeyView,
    /** The key text the next successful create hands over. */
    keyText: `pvc_${"abcdefghij".repeat(4)}_-A`,
    calls: [] as string[],
    /** Answers to give next, per method (consumed in order); otherwise the default behaviour. */
    next: {
      readKey: [] as ("failed" | "problem" | "signed-out" | "ok")[],
      createKey: [] as KeyCreateResult["kind"][],
      revokeKey: [] as KeyRevokeResult[],
      read: [] as ("failed" | "problem" | "signed-out" | "ok")[],
      invite: [] as InviteResult[],
      cancelInvite: [] as CancelResult[],
      removeMember: [] as RemoveResult[],
      rename: [] as RenameResult[],
    },
    /** What `removeMember` does for an `ok`: the real server would remove the person. */
    removeOnOk: true,
  };
  const client: HouseholdClient = {
    read: vi.fn(async () => {
      state.calls.push("read");
      const answer = state.next.read.shift() ?? "ok";
      if (answer !== "ok") return { kind: answer } as const;
      return { kind: "ok", household: structuredClone(state.view) } as const;
    }),
    invite: vi.fn(async (email: string) => {
      state.calls.push(`invite ${email}`);
      const answer = state.next.invite.shift() ?? "ok";
      if (answer === "ok") {
        state.view.invitations.push({
          id: `invite-${state.view.invitations.length + 1}`,
          email: email.toLowerCase(),
          expiresAt: null,
        });
      }
      return answer;
    }),
    cancelInvite: vi.fn(async (id: string) => {
      state.calls.push(`cancel ${id}`);
      const answer = state.next.cancelInvite.shift() ?? "ok";
      if (answer === "ok") {
        state.view.invitations = state.view.invitations.filter((i) => i.id !== id);
      }
      return answer;
    }),
    removeMember: vi.fn(async (email: string) => {
      state.calls.push(`remove ${email}`);
      const answer = state.next.removeMember.shift() ?? "ok";
      if (answer === "ok" && state.removeOnOk) {
        state.view.members = state.view.members.filter((m) => m.email !== email);
      }
      return answer;
    }),
    rename: vi.fn(async (name: string) => {
      state.calls.push(`rename ${name}`);
      const answer = state.next.rename.shift() ?? "ok";
      if (answer === "ok") state.view.name = name;
      return answer;
    }),
    readConnectorKey: vi.fn(async (): Promise<KeyReadResult> => {
      state.calls.push("readKey");
      const answer = state.next.readKey.shift() ?? "ok";
      if (answer !== "ok") return { kind: answer };
      return { kind: "ok", key: { ...state.key } };
    }),
    createConnectorKey: vi.fn(async (): Promise<KeyCreateResult> => {
      state.calls.push("createKey");
      const answer = state.next.createKey.shift() ?? "ok";
      if (answer !== "ok") return { kind: answer } as KeyCreateResult;
      const replaced = state.key.exists;
      state.key = { exists: true, createdAt: 1_800_000_000_000, lastUsedAt: null };
      return { kind: "ok", key: state.keyText, replaced, createdAt: 1_800_000_000_000 };
    }),
    revokeConnectorKey: vi.fn(async (): Promise<KeyRevokeResult> => {
      state.calls.push("revokeKey");
      const answer = state.next.revokeKey.shift() ?? "ok";
      if (answer === "ok") state.key = { exists: false, createdAt: null, lastUsedAt: null };
      return answer;
    }),
  };
  return Object.assign(client, { state }) as HouseholdClient & {
    [K in keyof HouseholdClient]: ReturnType<typeof vi.fn>;
  } & { state: typeof state };
}

/** The invite-link routes as a test double: valid links, a successful send. */
export function fakeJoin(): JoinClient & { [K in keyof JoinClient]: ReturnType<typeof vi.fn> } {
  return {
    checkLink: vi.fn(async () => ({ kind: "valid" }) as const),
    redeemLink: vi.fn(async () => ({ kind: "ok" }) as const),
  };
}

/** A broadcast bus: a message posted on one channel reaches every other channel of that name. */
export function channelBus() {
  const channels = new Set<ChannelLike & { id: number }>();
  let next = 0;
  return {
    create(): ChannelLike {
      const channel: ChannelLike & { id: number } = {
        id: next++,
        onmessage: null,
        close: () => void channels.delete(channel),
        postMessage: (message) => {
          for (const other of channels) {
            if (other !== channel) queueMicrotask(() => other.onmessage?.({ data: message }));
          }
        },
      };
      channels.add(channel);
      return channel;
    },
  };
}

export function fakeInstall(available = false): InstallPrompt & { prompted: number } {
  const install = {
    prompted: 0,
    getSnapshot: () => available,
    subscribe: () => () => undefined,
    prompt: async () => {
      install.prompted += 1;
    },
  };
  return install;
}

export const DESKTOP: InstallEnvironment = {
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130",
  platform: "Linux x86_64",
  maxTouchPoints: 0,
  navigatorStandalone: false,
  displayStandalone: false,
};
export const IPHONE_SAFARI_TAB: InstallEnvironment = {
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
  platform: "iPhone",
  maxTouchPoints: 5,
  navigatorStandalone: false,
  displayStandalone: false,
};

export function fakeUpdateDeps(overrides: Partial<UpdateDeps> = {}): UpdateDeps {
  return {
    currentBuild: "build-1",
    skipWaiting: () => undefined,
    checkForUpdate: () => undefined,
    reload: () => undefined,
    isEditing: () => false,
    onFocusChange: () => () => undefined,
    guard: { get: () => null, set: () => undefined },
    every: () => () => undefined,
    later: () => () => undefined,
    ...overrides,
  };
}

// ---------------------------------------------------------------- services

export interface TestApp {
  services: AppServices;
  session: SessionController;
  store: LocalStore;
  engine: FakeEngine;
  auth: ReturnType<typeof fakeAuth>;
  storage: ReturnType<typeof memoryStorage>;
  calls: string[];
  updater: Updater;
  clock: { ms: number };
  wake: () => void;
  clearedCaches: () => number;
  destroySpy: ReturnType<typeof vi.spyOn>;
}

export interface TestAppOptions {
  store?: LocalStore;
  storage?: ReturnType<typeof memoryStorage>;
  calls?: string[];
  auth?: ReturnType<typeof fakeAuth>;
  household?: HouseholdClient;
  join?: JoinClient;
  bus?: ReturnType<typeof channelBus>;
  environment?: InstallEnvironment;
  online?: boolean;
  /** Whether the page is in the foreground (default: yes). */
  visible?: () => boolean;
  updater?: Updater;
  install?: InstallPrompt;
  tabId?: string;
  /** Replace the fake engine (the pending sign-out test uses the real one). */
  engine?: SyncEngine;
}

export function makeApp(options: TestAppOptions = {}): TestApp {
  const calls = options.calls ?? [];
  const store = options.store ?? new LocalStore({ name: dbName(), clock: testClock() });
  registerStoreIdle(store);
  const original = store.destroy.bind(store);
  const destroySpy = vi.spyOn(store, "destroy");
  destroySpy.mockImplementation(async () => {
    calls.push("store.destroy");
    await original();
  });
  const engine = new FakeEngine(calls);
  const auth = options.auth ?? fakeAuth(calls);
  const storage = options.storage ?? memoryStorage();
  const clock = { ms: 1_800_000_000_000 };
  const bus = options.bus ?? channelBus();
  let wake: () => void = () => undefined;
  let cleared = 0;
  const session = new SessionController({
    store,
    engine: options.engine ?? (engine as unknown as SyncEngine),
    auth,
    storage,
    tabId: options.tabId,
    createChannel: () => {
      const channel = bus.create();
      const post = channel.postMessage.bind(channel);
      channel.postMessage = (message) => {
        calls.push("channel.post");
        post(message);
      };
      return channel;
    },
    clearRuntimeCaches: async () => {
      cleared += 1;
      calls.push("caches.clear");
    },
    requestPersistence: async () => {
      calls.push("persist");
      return true;
    },
    isOnline: () => options.online ?? true,
    ...(options.visible === undefined ? {} : { isVisible: options.visible }),
    onWake: (callback) => {
      wake = callback;
      return () => undefined;
    },
  });
  const updater = options.updater ?? createUpdater(fakeUpdateDeps());
  const services: AppServices = {
    session,
    updater,
    install: options.install ?? fakeInstall(),
    auth,
    household: options.household ?? fakeHousehold(),
    join: options.join ?? fakeJoin(),
    storage,
    now: () => clock.ms,
    environment: () => options.environment ?? DESKTOP,
  };
  return {
    services,
    session,
    store,
    engine,
    auth,
    storage,
    calls,
    updater,
    clock,
    wake: () => wake(),
    clearedCaches: () => cleared,
    destroySpy,
  };
}

/** Render the whole app and start its session. */
/** A store with a finished first pull and one waiting change, closed again so start-up opens it. */
export async function seededStore(): Promise<LocalStore> {
  const store = new LocalStore({ name: dbName(), clock: testClock() });
  await store.open();
  store.transaction(() => store.setInitialised(true));
  store.addText("Oat milk");
  await store.whenPersisted();
  await store.close();
  return store;
}

export async function renderApp(app: TestApp): Promise<Mounted> {
  const m = await mount(<App services={app.services} />);
  await act(async () => {
    await app.session.start();
  });
  await settle();
  return m;
}
