// Bootstraps the app: builds the services, starts the session and renders. Nothing else lives here.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import type { AppServices } from "./app-context.tsx";
import { createAuthClient } from "./auth/client.ts";
import { createHouseholdClient } from "./auth/household.ts";
import { createJoinClient } from "./auth/join.ts";
import { defaultStorage } from "./auth/pending.ts";
import { requestPersistence } from "./data/device.ts";
import { LocalStore } from "./data/store.ts";
import { type ChannelLike, createSyncEngine } from "./data/sync.ts";
import { captureInstallPrompt, currentEnvironment } from "./pwa/install.ts";
import { clearRuntimeCaches, setUpServiceWorker } from "./pwa/register.ts";
import { followUpdateRequired } from "./pwa/update.ts";
import { SessionController } from "./session.ts";
import "./styles.css";

const root = document.getElementById("root");
if (root) {
  const storage = defaultStorage();
  const auth = createAuthClient();
  const store = new LocalStore();
  const engine = createSyncEngine(store);
  const updater = setUpServiceWorker({
    enabled: import.meta.env.PROD,
    whenPersisted: () => store.whenSettled(),
  });
  followUpdateRequired(engine, updater);

  const session = new SessionController({
    store,
    engine,
    auth,
    storage,
    createChannel: (name) =>
      typeof BroadcastChannel === "undefined" ? null : (new BroadcastChannel(name) as ChannelLike),
    clearRuntimeCaches,
    requestPersistence,
    isOnline: () => navigator.onLine !== false,
    isVisible: () => document.visibilityState === "visible",
    onWake: (callback) => {
      const onVisible = () => {
        if (document.visibilityState === "visible") callback();
      };
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("online", callback);
      window.addEventListener("pageshow", callback);
      return () => {
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("online", callback);
        window.removeEventListener("pageshow", callback);
      };
    },
  });

  const services: AppServices = {
    session,
    updater,
    install: captureInstallPrompt(),
    auth,
    household: createHouseholdClient(),
    join: createJoinClient(),
    storage,
    now: () => Date.now(),
    environment: currentEnvironment,
  };

  void session.start();
  createRoot(root).render(
    <StrictMode>
      <App services={services} />
    </StrictMode>,
  );
}
