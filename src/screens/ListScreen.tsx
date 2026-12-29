import { useCallback, useState } from "react";
import type { CheckedLine, OpenLine } from "../../shared/views.ts";
import { useEngineSnapshot, useServices, useStore, useStoreSnapshot } from "../app-context.tsx";
import { LineEditSheet } from "../components/LineEditSheet.tsx";
import { LineRow } from "../components/LineRow.tsx";
import { StatusChip } from "../components/StatusChip.tsx";
import { useTapGuard } from "../components/tapGuard.ts";
import { useSteadyList } from "../components/useSteadyList.ts";
import { APP_NAME } from "../config.ts";
import { StoreError } from "../data/store.ts";
import { Link } from "../router.tsx";
import { Button } from "../ui/Button.tsx";
import { PlusIcon } from "../ui/icons.tsx";
import { Screen } from "../ui/Screen.tsx";
import { SettingsButton } from "./SettingsSheet.tsx";

const ADD_LINK =
  "flex min-h-14 items-center justify-center gap-2 rounded-xl bg-accent px-4 text-lg font-semibold text-accent-contrast";

/** Shown while the server has not been set up: what happened, what to run, and that nothing is lost. */
function NotSetUp({ withAdd }: { withAdd: boolean }) {
  return (
    <div
      className={`flex flex-col items-center gap-4 px-4 text-center ${
        withAdd ? "py-12" : "rounded-xl border border-urgent py-3"
      }`}
    >
      <h2 className="text-xl font-semibold">This list is not set up yet</h2>
      <p className="text-muted">
        Whoever runs this copy needs to finish the setup by running{" "}
        <code className="font-mono">node scripts/admin.ts init</code>.
      </p>
      <p className="text-muted">
        Things you add now are kept on this phone and sent once it is set up.
      </p>
      {withAdd ? (
        <Link to="/add" className={`${ADD_LINK} w-full`}>
          <PlusIcon />
          Add items
        </Link>
      ) : null}
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-4 px-4 py-12 text-center">
      <h2 className="text-xl font-semibold">Nothing on the list</h2>
      <p className="text-muted">Add what you need and it shows up here for both of you.</p>
      <Link to="/add" className={`${ADD_LINK} w-full`}>
        <PlusIcon />
        Add items
      </Link>
    </div>
  );
}

export function ListScreen() {
  const store = useStore();
  const { session, now } = useServices();
  const { initialised } = useStoreSnapshot();
  const { state, catchingUp, problemReason } = useEngineSnapshot();
  // Only a phone that has never synced is told the list is not set up. One that has synced and
  // now hears "empty" shows the ordinary server problem and keeps its local list.
  const notSetUp = state === "server-problem" && problemReason === "empty" && !initialised;
  const steady = useSteadyList();
  // After the person's own action the list re-flows under their finger: a quick second tap is
  // ignored, never applied to whatever moved into place.
  const guard = useTapGuard(now);
  const [editing, setEditing] = useState<OpenLine | null>(null);
  const [failed, setFailed] = useState(false);

  // Each action gets the exact line its row drew, never a fresh lookup by item.
  const act = useCallback(
    (run: () => unknown) => {
      guard.mark();
      try {
        run();
        setFailed(false);
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        setFailed(true);
      }
      steady.localAction();
    },
    [steady.localAction, guard.mark],
  );
  const onCheck = useCallback(
    (line: OpenLine, pointer: boolean) => {
      if (!guard.blocked(pointer)) act(() => store.checkLine(line));
    },
    [act, store, guard.blocked],
  );
  const onUncheck = useCallback(
    (line: CheckedLine, pointer: boolean) => {
      if (!guard.blocked(pointer)) act(() => store.uncheckLine(line));
    },
    [act, store, guard.blocked],
  );
  const onApplied = useCallback(() => {
    guard.mark();
    steady.localAction();
  }, [guard.mark, steady.localAction]);
  const onEdit = useCallback((line: OpenLine) => setEditing(line), []);
  const closeEdit = useCallback(() => setEditing(null), []);

  const { sections, showTitles } = steady.grouped;
  const open = steady.lines.filter((line): line is OpenLine => line.kind === "open");
  const checked = steady.lines.filter((line): line is CheckedLine => line.kind === "checked");
  const loading = steady.lines.length === 0 && (!initialised || catchingUp) && !notSetUp;

  let body: React.ReactNode;
  if (loading) {
    body = (
      <p role="status" className="py-12 text-center text-muted">
        Loading the list…
      </p>
    );
  } else if (steady.lines.length === 0) {
    body = notSetUp ? <NotSetUp withAdd /> : <EmptyState />;
  } else {
    body = (
      <div className="flex flex-col gap-6">
        {notSetUp ? <NotSetUp withAdd={false} /> : null}
        {showTitles ? (
          // More than one store has something to get: a titled section for each store. Within a
          // section the order is the list's own (urgent first, checked lines last).
          sections.map((section) => (
            <section
              key={section.store.id}
              aria-labelledby={`store-heading-${section.store.id}`}
              className="flex flex-col gap-2"
            >
              <h2
                id={`store-heading-${section.store.id}`}
                dir="auto"
                className="text-sm font-semibold tracking-wide break-words text-muted uppercase"
              >
                {section.store.name}
              </h2>
              <ul className="flex flex-col gap-2">
                {section.lines.map((line) => (
                  <LineRow
                    key={`${line.kind}:${line.itemId}`}
                    line={line}
                    onCheck={onCheck}
                    onUncheck={onUncheck}
                    onEdit={onEdit}
                  />
                ))}
              </ul>
            </section>
          ))
        ) : (
          <>
            {open.length === 0 ? (
              <p className="rounded-xl bg-surface px-4 py-3 text-center font-medium">
                All done. Nothing left to get.
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {open.map((line) => (
                  <LineRow
                    key={`open:${line.itemId}`}
                    line={line}
                    onCheck={onCheck}
                    onUncheck={onUncheck}
                    onEdit={onEdit}
                  />
                ))}
              </ul>
            )}
            {checked.length > 0 ? (
              <section aria-labelledby="checked-heading" className="flex flex-col gap-2">
                <h2
                  id="checked-heading"
                  className="text-sm font-semibold tracking-wide text-muted uppercase"
                >
                  Checked
                </h2>
                <ul className="flex flex-col gap-2">
                  {checked.map((line) => (
                    <LineRow
                      key={`checked:${line.itemId}`}
                      line={line}
                      onCheck={onCheck}
                      onUncheck={onUncheck}
                      onEdit={onEdit}
                    />
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <Screen
      header={
        <>
          <h1 className="shrink-0 text-xl font-semibold">{APP_NAME}</h1>
          <div className="flex min-w-0 flex-1 justify-end">
            <StatusChip />
          </div>
          <SettingsButton />
        </>
      }
      bottomBar={
        <Link to="/add" className={ADD_LINK}>
          <PlusIcon />
          Add items
        </Link>
      }
    >
      <div {...steady.touchProps} className="flex min-h-full flex-col gap-4">
        {failed ? (
          <p role="alert" className="rounded-xl border border-danger px-3 py-2 text-danger">
            Couldn't save that. Try again.
          </p>
        ) : null}
        {state === "signed-out" ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-urgent px-3 py-2">
            <span className="min-w-0 break-words">Sign in to sync with the other phone.</span>
            <Button variant="secondary" onClick={() => session.showSignIn()}>
              Sign in to sync
            </Button>
          </div>
        ) : null}
        {body}
      </div>
      <LineEditSheet line={editing} onClose={closeEdit} onApplied={onApplied} />
    </Screen>
  );
}
