import { useEffect, useState } from "react";
import {
  AppProvider,
  type AppServices,
  useServices,
  useSession,
  useStoreSnapshot,
  useUpdateState,
} from "./app-context.tsx";
import { joinLinkFor, leaveJoinUrl, useRoute } from "./router.tsx";
import { AddScreen } from "./screens/AddScreen.tsx";
import { JoinScreen } from "./screens/JoinScreen.tsx";
import { ListScreen } from "./screens/ListScreen.tsx";
import { SignInScreen } from "./screens/SignInScreen.tsx";
import {
  FinishingSignOutScreen,
  LoadingScreen,
  StoreErrorScreen,
} from "./screens/StateScreens.tsx";
import { Button } from "./ui/Button.tsx";

/** A bar above the screens when a new version is ready (or required). */
function UpdateBanner() {
  const { updater } = useServices();
  const update = useUpdateState();
  if (!update.waiting && !update.needsRestart) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center justify-center gap-3 border-b border-border bg-surface px-4 pt-[env(safe-area-inset-top)]"
    >
      {update.waiting ? (
        <>
          <span>A new version is ready.</span>
          <Button variant="quiet" onClick={() => updater.applyNow()} loading={update.applying}>
            Update
          </Button>
        </>
      ) : (
        <span className="py-3">Update needed: close and reopen the app.</span>
      )}
    </div>
  );
}

function Ready() {
  const { session } = useServices();
  const store = useStoreSnapshot();
  const route = useRoute();
  // The store broke or was closed under a running screen (another tab signed out, a failed write).
  if (store.phase === "error" && store.error !== null) {
    return <StoreErrorScreen error={store.error} onRetry={() => void session.retryOpen()} />;
  }
  return route === "/add" ? <AddScreen /> : <ListScreen />;
}

function Current() {
  const { session } = useServices();
  const { phase } = useSession();
  // An invite link, read once; its token lives only here until the person is signed in (or
  // leaves for the ordinary sign-in), and then the address bar goes back to "/".
  const [join, setJoin] = useState(() => joinLinkFor(window.location.pathname));
  useEffect(() => {
    if (join !== null && phase.kind === "ready") {
      leaveJoinUrl();
      setJoin(null);
    }
  }, [join, phase.kind]);
  switch (phase.kind) {
    case "starting":
      return <LoadingScreen />;
    case "signing-out":
      return <LoadingScreen label="Signing out" />;
    case "store-error":
      return <StoreErrorScreen error={phase.error} onRetry={() => void session.retryOpen()} />;
    case "finishing-sign-out":
      return (
        <FinishingSignOutScreen
          offline={phase.offline}
          onRetry={() => void session.retryPendingSignOut()}
        />
      );
    case "sign-in":
      if (join !== null) {
        return (
          <JoinScreen
            token={join.token}
            onSignedIn={(email) => session.signedIn(email)}
            onLeave={() => {
              leaveJoinUrl();
              setJoin(null);
            }}
          />
        );
      }
      return (
        <SignInScreen
          needsConnection={phase.needsConnection}
          canCancel={phase.canCancel}
          onSignedIn={(email) => session.signedIn(email)}
          onCancel={() => session.cancelSignIn()}
        />
      );
    case "ready":
      return <Ready />;
  }
}

export function App({ services }: { services: AppServices }) {
  return (
    <AppProvider services={services}>
      <div className="flex h-dvh flex-col">
        <UpdateBanner />
        <div className="min-h-0 flex-1">
          <Current />
        </div>
      </div>
    </AppProvider>
  );
}
