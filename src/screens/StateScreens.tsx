import { APP_NAME } from "../config.ts";
import type { StoreError } from "../data/db.ts";
import { Button } from "../ui/Button.tsx";
import { SpinnerIcon } from "../ui/icons.tsx";
import { Screen } from "../ui/Screen.tsx";

/** Shown while the store opens and the session is checked: never an empty list. */
export function LoadingScreen({ label = "Loading" }: { label?: string }) {
  return (
    <Screen>
      <div
        role="status"
        aria-live="polite"
        className="flex h-full flex-col items-center justify-center gap-3 text-muted"
      >
        <SpinnerIcon width={32} height={32} />
        <p>{label}</p>
      </div>
    </Screen>
  );
}

/** The phone's storage could not be opened. Nothing was deleted; trying again is safe. */
export function StoreErrorScreen({ error, onRetry }: { error: StoreError; onRetry: () => void }) {
  const newer = error.code === "newer-schema";
  return (
    <Screen
      bottomBar={
        <Button className="w-full" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      <div className="flex flex-col gap-4 pt-6" role="alert">
        <h1 className="text-2xl font-semibold">{newer ? "Update the app" : "Storage problem"}</h1>
        {newer ? (
          <p>
            The list on this phone was saved by a newer version of {APP_NAME}. Update the app, then
            try again. Nothing has been deleted.
          </p>
        ) : (
          <p>
            {APP_NAME} could not open its storage on this phone. Nothing has been deleted. Try
            again; if it keeps happening, close and reopen the app.
          </p>
        )}
      </div>
    </Screen>
  );
}

/** A sign-out that could not reach the server finishes before anything else runs. */
export function FinishingSignOutScreen({
  offline,
  onRetry,
}: {
  offline: boolean;
  onRetry: () => void;
}) {
  return (
    <Screen
      bottomBar={
        offline ? (
          <Button className="w-full" onClick={onRetry}>
            Try again
          </Button>
        ) : null
      }
    >
      <div className="flex flex-col gap-4 pt-6" role="status" aria-live="polite">
        <h1 className="text-2xl font-semibold">Signing out</h1>
        <p className="text-muted">
          {offline
            ? "Needs a connection to finish signing out. This phone's copy of the list is already cleared."
            : "Finishing signing out…"}
        </p>
      </div>
    </Screen>
  );
}
