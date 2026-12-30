// What every screen can reach: the store and sync engine (through the session), the update state
// and the install prompt, plus small hooks that subscribe to them.
import { createContext, type ReactNode, useContext, useSyncExternalStore } from "react";
import type { LiveStore } from "../shared/stores.ts";
import type { AuthClient } from "./auth/client.ts";
import type { HouseholdClient } from "./auth/household.ts";
import type { JoinClient } from "./auth/join.ts";
import type { KeyValue } from "./auth/pending.ts";
import { deriveStatus, type StatusChip } from "./data/status.ts";
import type { LocalStore, StoreSnapshot } from "./data/store.ts";
import type { SyncEngine, SyncSnapshot } from "./data/sync.ts";
import type { InstallEnvironment, InstallPrompt } from "./pwa/install.ts";
import type { Updater, UpdateState } from "./pwa/update.ts";
import type { SessionController, SessionSnapshot } from "./session.ts";

export interface AppServices {
  session: SessionController;
  updater: Updater;
  install: InstallPrompt;
  auth: AuthClient;
  /** The household's own routes (people, invitations, name). Nothing it returns is kept. */
  household: HouseholdClient;
  /** The invite-link routes (/join/<token>). */
  join: JoinClient;
  storage: KeyValue;
  /** Device time in ms. */
  now(): number;
  environment(): InstallEnvironment;
}

const Context = createContext<AppServices | null>(null);

export function AppProvider({
  services,
  children,
}: {
  services: AppServices;
  children: ReactNode;
}) {
  return <Context.Provider value={services}>{children}</Context.Provider>;
}

export function useServices(): AppServices {
  const services = useContext(Context);
  if (services === null) throw new Error("AppProvider is missing");
  return services;
}

/** The local store. Screens read `useStoreSnapshot()` and call the store's actions. */
export function useStore(): LocalStore {
  return useServices().session.store;
}

export function useEngine(): SyncEngine {
  return useServices().session.engine;
}

export function useSession(): SessionSnapshot {
  const { session } = useServices();
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}

export function useStoreSnapshot(): StoreSnapshot {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useEngineSnapshot(): SyncSnapshot {
  const engine = useEngine();
  return useSyncExternalStore(engine.subscribe, engine.getSnapshot);
}

/** What the status chip says, from the store and the engine. */
export function useStatus(): StatusChip {
  return deriveStatus(useStoreSnapshot(), useEngineSnapshot());
}

export function useUpdateState(): UpdateState {
  const { updater } = useServices();
  return useSyncExternalStore(updater.subscribe, updater.getSnapshot);
}

/** True while the browser has an install prompt to offer. */
export function useInstallAvailable(): boolean {
  const { install } = useServices();
  return useSyncExternalStore(install.subscribe, install.getSnapshot);
}

/**
 * The household's stores, default first, from the store's current data (the same view
 * `storeIdOfItem` reads, not the disk-confirmed one, so the two never disagree). The same array
 * until the data changes, so a component can pass it down or depend on it without recomputing.
 */
export function useLiveStores(): readonly LiveStore[] {
  const store = useStore();
  useStoreSnapshot(); // re-render on every change
  return store.getLiveStores();
}
