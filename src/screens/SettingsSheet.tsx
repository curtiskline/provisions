import { type ReactNode, useRef, useState } from "react";
import {
  useEngineSnapshot,
  useInstallAvailable,
  useLiveStores,
  useServices,
  useSession,
  useStatus,
  useStore,
  useStoreSnapshot,
  useUpdateState,
} from "../app-context.tsx";
import { ConnectClaude } from "../components/ConnectClaude.tsx";
import { HouseholdSettings } from "../components/HouseholdSettings.tsx";
import { StatusChip } from "../components/StatusChip.tsx";
import { type BackRef, useReturnFocus } from "../components/StorePicker.tsx";
import { StoresSettings } from "../components/StoresSettings.tsx";
import { STORE_LIMIT, USE_ANOTHER_NAME } from "../components/storeForms.ts";
import { APP_NAME, APP_VERSION } from "../config.ts";
import { isOffline } from "../data/status.ts";
import { type MarkNotice, StoreError } from "../data/store.ts";
import { Button } from "../ui/Button.tsx";
import { SettingsIcon } from "../ui/icons.tsx";
import { Sheet } from "../ui/Sheet.tsx";

const bdi = (text: string) => <bdi>{text}</bdi>;

/** What a change that could not be saved was trying to do, as a plain sentence start. */
function actionText(notice: MarkNotice): ReactNode {
  const name = notice.itemName ?? "an item";
  const store = bdi(notice.storeName ?? "a store");
  switch (notice.mark.op.type) {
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
    case "set-store":
      return (
        <>
          Move {name} to {bdi(notice.storeName ?? "another store")}
        </>
      );
    case "store-add":
      return <>Add the store {store}</>;
    case "store-rename":
      return (
        <>
          Rename the store {store} to {bdi(notice.requestedName ?? "a new name")}
        </>
      );
    case "store-remove":
      return <>Remove the store {store}</>;
  }
}

/** The "Move them to" button shows only for a refused new store whose owner is live. */
const canMove = (notice: MarkNotice): boolean =>
  notice.movableItemIds.length > 0 && notice.ownerStoreLive && notice.ownerName !== null;

function reasonText(notice: MarkNotice): ReactNode {
  const { mark } = notice;
  if (mark.outcome !== "not-applied") return "The server could not apply this change.";
  // Marks saved before store names were checked have no reason: they are item names.
  if (!("reason" in mark)) return `The name ${notice.ownerName ?? "you chose"} was already in use.`;
  if (mark.reason === "store-name-taken") {
    return (
      <>
        There is already a store called {bdi(notice.ownerName ?? notice.requestedName ?? "that")}.
        {canMove(notice) ? "" : ` ${USE_ANOTHER_NAME}`}
      </>
    );
  }
  return mark.limit === "rows"
    ? "This list has had too many different stores over time to add another. Rename a store you no longer use instead."
    : STORE_LIMIT;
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
  // The privacy page is written by the server and is not kept on the phone, so offline it is only text.
  const offline = isOffline(engine);
  const update = useUpdateState();
  const canInstall = useInstallAvailable();
  const stores = useLiveStores();
  const [confirming, setConfirming] = useState(false);
  const [viewing, setViewing] = useState<"settings" | "stores" | "household" | "claude">(
    "settings",
  );
  const storesRow = useReturnFocus<HTMLButtonElement>(viewing === "stores");
  const householdRow = useReturnFocus<HTMLButtonElement>(viewing === "household");
  const storesBack: BackRef = useRef(null);
  const householdBack: BackRef = useRef(null);
  const claudeRow = useReturnFocus<HTMLButtonElement>(viewing === "claude");
  const claudeBack: BackRef = useRef(null);
  // Asked by the sheet's Close button and backdrop: true while Connect Claude shows a key.
  const claudeClose: BackRef = useRef(null);

  // Back and Escape leave an inner view (after an open rename or confirmation inside it) before
  // they close settings.
  const back = (): boolean => {
    if (viewing === "settings") return false;
    const inner =
      viewing === "stores" ? storesBack : viewing === "household" ? householdBack : claudeBack;
    if (!inner.current?.()) setViewing("settings");
    return true;
  };

  // Drops the notice quietly when it cannot be acted on any more (gone, or nothing left to move).
  const move = (opId: string) => {
    try {
      store.moveItemsToOwnerStore(opId);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      try {
        store.dismissMark(opId);
      } catch (again) {
        if (!(again instanceof StoreError)) throw again;
      }
    }
  };

  const close = () => {
    setConfirming(false);
    setViewing("settings");
    onClose();
  };

  return (
    <Sheet
      open={open}
      onClose={close}
      title="Settings"
      onBack={back}
      onCloseAttempt={() => viewing === "claude" && (claudeClose.current?.() ?? false)}
    >
      {viewing === "stores" ? (
        <StoresSettings onBack={() => setViewing("settings")} backRef={storesBack} />
      ) : null}
      {viewing === "household" ? (
        <HouseholdSettings onBack={() => setViewing("settings")} backRef={householdBack} />
      ) : null}
      {viewing === "claude" ? (
        <ConnectClaude
          onBack={() => setViewing("settings")}
          backRef={claudeBack}
          closeRef={claudeClose}
        />
      ) : null}
      <div hidden={viewing !== "settings"} className="contents">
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

        <button
          type="button"
          ref={storesRow}
          aria-label={`Stores: ${stores.length}`}
          onClick={() => setViewing("stores")}
          className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 text-left"
        >
          <span className="font-medium">Stores</span>
          <span className="text-accent">{stores.length}</span>
        </button>

        <button
          type="button"
          ref={householdRow}
          aria-label="Household"
          onClick={() => setViewing("household")}
          className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 text-left"
        >
          <span className="font-medium">Household</span>
        </button>
        {offline ? (
          <div className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3">
            <span className="font-medium">Privacy</span>
            <span className="text-muted">Needs a connection</span>
          </div>
        ) : (
          <a
            href="/privacy"
            className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3"
          >
            <span className="font-medium">Privacy</span>
            <span className="text-muted" aria-hidden="true">
              Read
            </span>
          </a>
        )}

        <button
          type="button"
          ref={claudeRow}
          aria-label="Connect Claude"
          onClick={() => setViewing("claude")}
          className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 text-left"
        >
          <span className="font-medium">Connect Claude</span>
        </button>

        {marks.length > 0 ? (
          <section aria-labelledby="unsaved-heading" className="flex flex-col gap-2">
            <h3 id="unsaved-heading" className="font-semibold">
              Could not be saved
            </h3>
            <ul className="flex flex-col gap-2">
              {marks.map((notice) => (
                <li
                  key={notice.mark.opId}
                  className="flex flex-col gap-3 rounded-xl border border-border p-3"
                >
                  <div className="min-w-0">
                    <p className="break-words">{actionText(notice)}</p>
                    <p className="text-sm break-words text-muted">{reasonText(notice)}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {canMove(notice) ? (
                      <Button variant="secondary" onClick={() => move(notice.mark.opId)}>
                        Move them to {bdi(notice.ownerName ?? "")}
                      </Button>
                    ) : null}
                    <Button variant="secondary" onClick={() => store.dismissMark(notice.mark.opId)}>
                      Dismiss
                    </Button>
                  </div>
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
      </div>
    </Sheet>
  );
}
