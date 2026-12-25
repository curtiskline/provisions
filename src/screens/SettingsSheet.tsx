import { useState } from "react";
import {
  useEngineSnapshot,
  useInstallAvailable,
  useServices,
  useSession,
  useStatus,
  useStore,
  useStoreSnapshot,
  useUpdateState,
} from "../app-context.tsx";
import { StatusChip } from "../components/StatusChip.tsx";
import { APP_NAME, APP_VERSION } from "../config.ts";
import type { MarkNotice } from "../data/store.ts";
import { Button } from "../ui/Button.tsx";
import { SettingsIcon } from "../ui/icons.tsx";
import { Sheet } from "../ui/Sheet.tsx";

/** What a change that could not be saved was trying to do, as a plain sentence start. */
function actionText(notice: MarkNotice): string {
  const name = notice.itemName ?? "an item";
  switch (notice.opType) {
    case "add":
      return `Add ${name}`;
    case "edit":
      return `Change ${name}`;
    case "check":
      return `Check off ${name}`;
    case "uncheck":
      return `Un-check ${name}`;
    case "remove":
      return `Remove ${name}`;
    case "rename":
      return `Rename ${name} to ${notice.requestedName ?? "a new name"}`;
    case "combine":
      return `Combine ${name} with ${notice.requestedName ?? "another item"}`;
    case "dont-suggest":
      return `Stop suggesting ${name}`;
  }
}

function reasonText(notice: MarkNotice): string {
  return notice.mark.outcome === "not-applied"
    ? `The name ${notice.ownerName ?? "you chose"} was already in use.`
    : "The server could not apply this change.";
}

/** The header button that opens settings. Self-contained: it owns the sheet. */
export function SettingsButton() {
  const [open, setOpen] = useState(false);
  const attention = useStoreSnapshot().marks.length;
  return (
    <>
      <button
        type="button"
        aria-label={attention > 0 ? `Settings, ${attention} could not be saved` : "Settings"}
        onClick={() => setOpen(true)}
        className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-xl"
      >
        <SettingsIcon />
      </button>
      <SettingsSheet open={open} onClose={() => setOpen(false)} />
    </>
  );
}

export function SettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { session, updater, install } = useServices();
  const { email } = useSession();
  const store = useStore();
  const { marks, queueLength } = useStoreSnapshot();
  const engine = useEngineSnapshot();
  const status = useStatus();
  const update = useUpdateState();
  const canInstall = useInstallAvailable();
  const [confirming, setConfirming] = useState(false);

  const close = () => {
    setConfirming(false);
    onClose();
  };

  return (
    <Sheet open={open} onClose={close} title="Settings">
      <dl className="flex flex-col gap-3">
        <div>
          <dt className="text-sm text-muted">Signed in as</dt>
          <dd className="break-words">{email ?? "Not signed in"}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted">Sync</dt>
          <dd>{status.text === "" ? "Up to date" : <StatusChip />}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted">Version</dt>
          <dd>
            {APP_NAME} {APP_VERSION}
          </dd>
        </div>
      </dl>

      {marks.length > 0 ? (
        <section aria-labelledby="unsaved-heading" className="flex flex-col gap-2">
          <h3 id="unsaved-heading" className="font-semibold">
            Could not be saved
          </h3>
          <ul className="flex flex-col gap-2">
            {marks.map((notice) => (
              <li
                key={notice.mark.opId}
                className="flex items-center gap-3 rounded-xl border border-border p-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="break-words">{actionText(notice)}</p>
                  <p className="text-sm text-muted">{reasonText(notice)}</p>
                </div>
                <Button variant="secondary" onClick={() => store.dismissMark(notice.mark.opId)}>
                  Dismiss
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {update.waiting ? (
        <Button variant="secondary" onClick={() => updater.applyNow()} loading={update.applying}>
          Update now
        </Button>
      ) : null}
      {update.needsRestart ? <p role="status">Update needed: close and reopen the app.</p> : null}
      {canInstall ? (
        <Button variant="secondary" onClick={() => void install.prompt()}>
          Install app
        </Button>
      ) : null}
      {engine.state === "signed-out" ? (
        <Button
          variant="secondary"
          onClick={() => {
            close();
            session.showSignIn();
          }}
        >
          Sign in to sync
        </Button>
      ) : null}

      {confirming ? (
        <div role="alert" className="flex flex-col gap-3 rounded-xl border border-danger p-3">
          <p>
            {queueLength === 1
              ? "1 change has not been sent yet and will be lost if you sign out."
              : `${queueLength} changes have not been sent yet and will be lost if you sign out.`}
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" className="flex-1" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="danger" className="flex-1" onClick={() => void session.signOut()}>
              Sign out anyway
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="secondary"
          onClick={() => (queueLength > 0 ? setConfirming(true) : void session.signOut())}
        >
          Sign out
        </Button>
      )}
    </Sheet>
  );
}
