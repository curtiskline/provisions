// Settings → Connect Claude: the signed-in person's own key for letting Claude add to the list. Built
// like the Household view: an inner view with Back, one heading that takes focus, one live region.
//
// Everything needs a connection and nothing about the key is kept: whether there is a key, and when
// it was made and last used, are read each time the view opens and live only in this component. The
// key itself exists only in `shown`, set when the server hands it over and gone when the person taps
// Done, goes Back or closes Settings (the component unmounts): never IndexedDB, never localStorage.
//
// Making or replacing a key needs a recent sign-in. When the server answers `confirm`, the view asks
// for a code sent to the person's OWN address, signs in again through the auth client (a new session
// cookie, nothing else) and asks once more. That never goes through the session controller, so the
// list, the unsent changes and the sync engine are left exactly as they were.
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useServices, useSession } from "../app-context.tsx";
import { CODE_LENGTH } from "../auth/client.ts";
import type { ConnectorKeyView, KeyCreateResult } from "../auth/household.ts";
import { MESSAGES } from "../screens/SignInScreen.tsx";
import { Button } from "../ui/Button.tsx";
import { TextField } from "../ui/TextField.tsx";
import { ConfirmCodeForm, codeMessage } from "./ConfirmCodeForm.tsx";
import {
  COPIED,
  COPY_REFUSED,
  connectorAddress,
  dayText,
  KEY_LIMIT,
  KEY_MADE,
  KEY_ONCE,
  KEY_REPLACED,
  KEY_REVOKED,
  NEEDS_CONNECTION,
  SOMETHING_WENT_WRONG,
  STATE_NOT_REFRESHED,
} from "./connectClaudeForms.ts";
import { type BackRef, useInnerBack } from "./StorePicker.tsx";

type Load =
  | { kind: "loading" }
  | { kind: "offline" }
  | { kind: "problem" }
  | { kind: "ready"; key: ConnectorKeyView };

/** The open question or form, if any. `replacing`: a key exists, so making one replaces it. */
type Step =
  | { kind: "none" }
  | { kind: "replace" }
  | { kind: "revoke" }
  | { kind: "code"; replacing: boolean };

/** The key as the server handed it over, held only while it is on screen. */
interface Shown {
  key: string;
}

const sameStep = (a: Step, b: Step) =>
  a.kind === b.kind && (a.kind !== "code" || (b.kind === "code" && a.replacing === b.replacing));

export function ConnectClaude({ onBack, backRef }: { onBack: () => void; backRef: BackRef }) {
  const { household: api, auth, session } = useServices();
  const { email } = useSession();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [step, setStepState] = useState<Step>({ kind: "none" });
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [said, setSaid] = useState<ReactNode>("");
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<Shown | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);
  // The step as it is now, for calls that finish later (the state a closure holds may be old).
  const stepNow = useRef<Step>({ kind: "none" });
  const haveView = useRef(false);

  const setStep = (next: Step) => {
    stepNow.current = next;
    setStepState(next);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  useEffect(() => {
    // Not while a call is out: the buttons are disabled then and cannot take focus.
    if (focus === null || busy) return;
    const target = [...(root.current?.querySelectorAll<HTMLElement>("[data-focus]") ?? [])].find(
      (element) => element.dataset.focus === focus,
    );
    target?.focus();
    setFocus(null);
  }, [focus, busy]);

  /** The session is gone: the app's own signed-out handling takes over (as from a sync 401). */
  const signedOut = () => {
    if (alive.current) session.sessionExpired();
  };

  const closeStep = (focusOn: string | null) => {
    setStep({ kind: "none" });
    setCode("");
    setCodeError(null);
    setProblem(null);
    if (focusOn !== null) setFocus(focusOn);
  };

  /**
   * Reads the key's state afresh. The first read failing is the full-view message. A read that fails
   * after the view was showing keeps that view (and what was announced) with one quiet line.
   */
  async function refresh(): Promise<void> {
    const result = await api.readConnectorKey();
    if (!alive.current) return;
    if (result.kind === "signed-out") return signedOut();
    if (result.kind !== "ok") {
      if (haveView.current) return setRefreshFailed(true);
      return setLoad({ kind: result.kind === "failed" ? "offline" : "problem" });
    }
    haveView.current = true;
    setRefreshFailed(false);
    setLoad({ kind: "ready", key: result.key });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on open
  useEffect(() => {
    void refresh();
  }, []);

  /** One request at a time: a second tap while one is out does nothing. */
  async function exclusive(work: () => Promise<void>): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  /** A call could not be made: the view says so and offers a retry. */
  const failed = () => {
    if (!alive.current) return;
    setStep({ kind: "none" });
    setShown(null);
    haveView.current = false;
    setRefreshFailed(false);
    setLoad({ kind: "offline" });
  };

  /** An answer that is none of the expected ones (see src/auth/household.ts). */
  const trouble = (result: "failed" | "signed-out" | "problem", where: (text: string) => void) => {
    if (result === "signed-out") return signedOut();
    if (result === "failed") return failed();
    where(SOMETHING_WENT_WRONG);
  };

  // Back and Escape close an open question or code form first, then leave the view.
  useInnerBack(backRef, () => {
    if (step.kind === "replace" || step.kind === "revoke" || step.kind === "code") {
      closeStep(step.kind === "revoke" ? "revoke" : "make");
      return true;
    }
    return false;
  });

  /** A key was made: show it (once), say so, and read the dates again. */
  const made = async (result: Extract<KeyCreateResult, { kind: "ok" }>) => {
    closeStep(null);
    setShown({ key: result.key });
    setSaid(result.replaced ? KEY_REPLACED : KEY_MADE);
    setFocus("new-key");
    setLoad({
      kind: "ready",
      key: { exists: true, createdAt: result.createdAt, lastUsedAt: null },
    });
    haveView.current = true;
    await refresh();
  };

  /** Emails a sign-in code to the signed-in person's OWN address. */
  async function sendCode(): Promise<void> {
    if (email === null) return setCodeError(MESSAGES.problem);
    const result = await auth.sendCode(email);
    if (!alive.current) return;
    setCodeError(result === "sent" ? null : codeMessage(result));
  }

  const make = (replacing: boolean) =>
    void exclusive(async () => {
      setProblem(null);
      // The step this call was started from: if it is closed or changed by the time the server
      // answers, a request for a code is not wanted any more.
      const startedFrom = stepNow.current;
      const result = await api.createConnectorKey();
      if (!alive.current) return;
      switch (result.kind) {
        case "failed":
        case "signed-out":
        case "problem":
          return trouble(result.kind, setProblem);
        case "limit":
          return setProblem(KEY_LIMIT);
        case "ok":
          return made(result);
        case "confirm":
          if (!sameStep(startedFrom, stepNow.current)) return;
          setCode("");
          setCodeError(null);
          setStep({ kind: "code", replacing });
          return sendCode();
      }
    });

  const confirmWithCode = (event: FormEvent) => {
    event.preventDefault();
    if (code.length !== CODE_LENGTH) return setCodeError(MESSAGES.shortCode);
    setCodeError(null);
    void exclusive(async () => {
      if (email === null) return setCodeError(MESSAGES.problem);
      // Signs in again in place: a new session cookie. Nothing on this phone changes.
      const signedIn = await auth.verifyCode(email, code);
      if (!alive.current) return;
      if (signedIn !== "ok") return setCodeError(codeMessage(signedIn));
      const result = await api.createConnectorKey();
      if (!alive.current) return;
      switch (result.kind) {
        case "ok":
          return made(result);
        case "failed":
        case "signed-out":
        case "problem":
          return trouble(result.kind, setCodeError);
        case "limit":
          return setCodeError(KEY_LIMIT);
        case "confirm":
          return setCodeError(MESSAGES.problem);
      }
    });
  };

  const revoke = () =>
    void exclusive(async () => {
      setProblem(null);
      const result = await api.revokeConnectorKey();
      if (!alive.current) return;
      if (result !== "ok") return trouble(result, setProblem);
      closeStep(null);
      setShown(null);
      setSaid(KEY_REVOKED);
      setFocus("make");
      await refresh();
    });

  /** Copies the key; when the phone refuses, the text is selected for a hand copy and the view says so. */
  const copy = async () => {
    if (shown === null) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(shown.key);
      if (alive.current) setSaid(COPIED);
    } catch {
      if (!alive.current) return;
      setSaid(COPY_REFUSED);
      const field = root.current?.querySelector<HTMLInputElement>("[data-key-field]");
      field?.focus();
      field?.select();
    }
  };

  const header = (
    <div className="flex items-center gap-2">
      <Button variant="quiet" className="-ml-2" onClick={onBack}>
        Back
      </Button>
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        Connect Claude
      </h3>
    </div>
  );

  if (load.kind !== "ready") {
    return (
      <div ref={root} className="flex flex-col gap-4">
        {header}
        {load.kind === "loading" ? (
          <p role="status" className="text-muted">
            Loading.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <p role="status">{load.kind === "problem" ? SOMETHING_WENT_WRONG : NEEDS_CONNECTION}</p>
            <Button
              variant="secondary"
              loading={busy}
              onClick={() =>
                void exclusive(async () => {
                  haveView.current = false;
                  setLoad({ kind: "loading" });
                  await refresh();
                })
              }
            >
              Try again
            </Button>
          </div>
        )}
      </div>
    );
  }

  const { key: state } = load;
  const address = typeof window === "undefined" ? "" : connectorAddress(window.location.origin);

  return (
    <div ref={root} className="flex flex-col gap-4">
      {header}

      <section aria-labelledby="claude-key" className="flex flex-col gap-3">
        <h4 id="claude-key" className="font-semibold">
          Your key
        </h4>
        <p className="text-sm text-muted">
          A key lets Claude add to this list and read it. It is yours alone, and it stops working if
          you are removed from the household.
        </p>
        <div className="flex flex-col gap-3 rounded-xl border border-border p-3">
          {state.exists && state.createdAt !== null ? (
            <div className="min-w-0">
              <p>You have a key.</p>
              <p className="text-sm text-muted">Made {dayText(state.createdAt)}</p>
              <p className="text-sm text-muted">
                {state.lastUsedAt === null
                  ? "Never used"
                  : `Last used ${dayText(state.lastUsedAt)}`}
              </p>
            </div>
          ) : (
            <p>You don't have a key.</p>
          )}

          {step.kind === "replace" ? (
            <div role="alert" className="flex flex-col gap-3 rounded-xl border border-danger p-3">
              <p>
                Make a new key? The old one stops working at once, so Claude needs the new one to
                keep adding to the list.
              </p>
              <p aria-live="polite" className="min-h-[1.5em] text-danger">
                {problem ?? ""}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  className="flex-1"
                  autoFocus
                  onClick={() => closeStep("make")}
                >
                  Cancel
                </Button>
                <Button className="flex-1" loading={busy} onClick={() => make(true)}>
                  Replace key
                </Button>
              </div>
            </div>
          ) : step.kind === "revoke" ? (
            <div role="alert" className="flex flex-col gap-3 rounded-xl border border-danger p-3">
              <p>Revoke your key? Claude stops being able to use this list at once.</p>
              <p aria-live="polite" className="min-h-[1.5em] text-danger">
                {problem ?? ""}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  className="flex-1"
                  autoFocus
                  onClick={() => closeStep("revoke")}
                >
                  Cancel
                </Button>
                <Button variant="danger" className="flex-1" loading={busy} onClick={revoke}>
                  Revoke
                </Button>
              </div>
            </div>
          ) : step.kind === "code" ? (
            <ConfirmCodeForm
              intro={
                <>
                  To make a key, confirm it's you. We'll email a code to <bdi>{email ?? ""}</bdi>.
                </>
              }
              submitLabel="Confirm and make key"
              code={code}
              error={codeError}
              busy={busy}
              onCode={setCode}
              onSubmit={confirmWithCode}
              onCancel={() => closeStep("make")}
              onResend={() => void exclusive(sendCode)}
            />
          ) : (
            <>
              <p aria-live="polite" className="min-h-[1.5em] text-danger">
                {problem ?? ""}
              </p>
              <div className="flex flex-wrap gap-3">
                <Button
                  data-focus="make"
                  loading={busy}
                  onClick={() => {
                    if (state.exists) {
                      setProblem(null);
                      setStep({ kind: "replace" });
                    } else {
                      make(false);
                    }
                  }}
                >
                  {state.exists ? "Replace key" : "Create key"}
                </Button>
                {state.exists ? (
                  <Button
                    variant="quietDanger"
                    data-focus="revoke"
                    onClick={() => {
                      setProblem(null);
                      setStep({ kind: "revoke" });
                    }}
                  >
                    Revoke
                  </Button>
                ) : null}
              </div>
            </>
          )}
        </div>
      </section>

      {shown !== null ? (
        <section
          aria-labelledby="claude-new-key"
          className="flex flex-col gap-3 rounded-xl border border-accent p-3"
        >
          <h4
            id="claude-new-key"
            // Focus lands here when the key appears, so a screen reader reads it first.
            data-focus="new-key"
            tabIndex={-1}
            className="font-semibold"
          >
            Your new key
          </h4>
          <TextField
            label="Key"
            data-key-field=""
            value={shown.key}
            readOnly
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-sm"
            onFocus={(event) => event.currentTarget.select()}
          />
          <p className="font-semibold">{KEY_ONCE}</p>
          <Button variant="secondary" onClick={() => void copy()}>
            Copy key
          </Button>
          <div className="min-w-0">
            <p className="text-sm text-muted">Connector address</p>
            <p dir="ltr" className="break-all select-all">
              {address}
            </p>
          </div>
          <p className="text-sm text-muted">
            In Claude, open Settings, then Connectors, and add a custom connector. Paste the address
            above, choose the sign-in method "API key" and paste the key.
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              setShown(null);
              setSaid("");
              setFocus("make");
            }}
          >
            Done
          </Button>
        </section>
      ) : null}

      <p role="status" aria-live="polite" className="min-h-[1.5em] text-sm text-muted">
        {said}
        {refreshFailed ? <span className="block">{STATE_NOT_REFRESHED}</span> : null}
      </p>
      {refreshFailed ? (
        <div>
          <Button variant="secondary" loading={busy} onClick={() => void exclusive(refresh)}>
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}
