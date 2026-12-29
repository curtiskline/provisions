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
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useServices, useSession } from "../app-context.tsx";
import { CODE_LENGTH } from "../auth/client.ts";
import type { ConnectorKeyView, KeyCreateResult } from "../auth/household.ts";
import { MESSAGES } from "../screens/SignInScreen.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmCodeForm, codeMessage } from "./ConfirmCodeForm.tsx";
import {
  COPIED,
  COPY_REFUSED,
  connectorAddress,
  dayText,
  KEY_LEAVE_WARNING,
  KEY_LIMIT,
  KEY_MADE,
  KEY_ONCE,
  KEY_REPLACED,
  KEY_REREAD_NEW_KEY,
  KEY_REREAD_NO_NEW_KEY,
  KEY_REREAD_OLD_STILL_WORKS,
  KEY_REVOKED,
  KEY_UNCONFIRMED,
  NEEDS_CONNECTION,
  SOMETHING_WENT_WRONG,
  STATE_NOT_REFRESHED,
} from "./connectClaudeForms.ts";
import { type BackRef, useInnerBack } from "./StorePicker.tsx";
import { useStepTokens } from "./useStepTokens.ts";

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

/** What the key's state was: whether a key existed and when it was made. */
interface KeyBefore {
  exists: boolean;
  createdAt: number | null;
}

/** The key as the server handed it over, held only while it is on screen. */
interface Shown {
  key: string;
}

/**
 * The key, in a read-only textarea that wraps and is as tall as its text, so the whole key is
 * visible at any phone width without scrolling sideways, and can still be selected by hand when
 * the clipboard is refused. (A one-line input scrolls sideways.)
 */
function KeyField({ value, describedBy }: { value: string; describedBy: string }) {
  const id = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refits when the key text changes
  useLayoutEffect(() => {
    const sizeToText = () => {
      const el = area.current;
      if (!el) return;
      el.style.height = "auto";
      if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
    };
    sizeToText();
    window.addEventListener("resize", sizeToText);
    return () => window.removeEventListener("resize", sizeToText);
  }, [value]);
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="font-medium">
        Key
      </label>
      <textarea
        ref={area}
        id={id}
        data-key-field=""
        aria-describedby={describedBy}
        value={value}
        readOnly
        rows={3}
        wrap="soft"
        dir="ltr"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        className="w-full resize-none overflow-hidden break-all rounded-xl border border-border bg-surface p-3 font-mono text-sm text-text"
        onFocus={(event) => event.currentTarget.select()}
      />
    </div>
  );
}

export function ConnectClaude({
  onBack,
  backRef,
  closeRef,
}: {
  onBack: () => void;
  backRef: BackRef;
  /** What the sheet's own Close button and backdrop ask first: true when the key is still showing. */
  closeRef?: BackRef;
}) {
  const { household: api, auth, session } = useServices();
  const { email } = useSession();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [step, setStepState] = useState<Step>({ kind: "none" });
  const [refreshFailed, setRefreshFailed] = useState(false);
  // A make or replace got no answer: the key may exist, unseen. Cleared by the next good read.
  const [unsure, setUnsure] = useState(false);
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
  const unsureNow = useRef(false);
  // The key's state as last read or made, and as it was before the make or replace that got no answer.
  const keyNow = useRef<KeyBefore>({ exists: false, createdAt: null });
  const keyBefore = useRef<KeyBefore>({ exists: false, createdAt: null });

  const steps = useStepTokens();
  // Whether leaving was already tried once while the key was on screen.
  const warned = useRef(false);

  const setStep = (next: Step) => {
    // Opening, closing or changing a step is a new step instance (see useStepTokens).
    if (!(next.kind === "none" && stepNow.current.kind === "none")) steps.advance();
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
    keyNow.current = { exists: result.key.exists, createdAt: result.key.createdAt };
    setLoad({ kind: "ready", key: result.key });
    if (unsureNow.current) {
      unsureNow.current = false;
      setUnsure(false);
      const before = keyBefore.current;
      const isNew =
        result.key.exists && (!before.exists || result.key.createdAt !== before.createdAt);
      setSaid(
        isNew
          ? KEY_REREAD_NEW_KEY
          : before.exists
            ? KEY_REREAD_OLD_STILL_WORKS
            : KEY_REREAD_NO_NEW_KEY,
      );
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on open
  useEffect(() => {
    void refresh();
  }, []);

  // After a make or replace that got no answer, the state is read again as soon as the phone says
  // it is back online (Try again does the same by hand).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `exclusive` and `refresh` read refs only
  useEffect(() => {
    if (!unsure) return;
    const back = () => void exclusive(refresh);
    window.addEventListener("online", back);
    return () => window.removeEventListener("online", back);
  }, [unsure]);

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

  /**
   * A make or replace got no answer. The view stays (the section above is still true as far as it
   * goes) and says plainly that a key may now exist that nobody saw. The state is read again when
   * the connection returns or on Try again.
   */
  const unconfirmed = (stale: boolean, before: KeyBefore) => {
    if (!stale) {
      closeStep(null);
      setFocus("make");
    }
    // Keep the earliest state if an earlier call is still unresolved.
    if (!unsureNow.current) keyBefore.current = before;
    unsureNow.current = true;
    setUnsure(true);
    setRefreshFailed(false);
  };

  /**
   * An answer that is none of the expected ones (see src/auth/household.ts). `signed-out` is
   * handled whatever the step; a `stale` answer (its step is gone) does nothing else.
   */
  const trouble = (
    result: "failed" | "signed-out" | "problem",
    where: (text: string) => void,
    stale = false,
  ) => {
    if (result === "signed-out") return signedOut();
    if (stale) return;
    if (result === "failed") return failed();
    where(SOMETHING_WENT_WRONG);
  };

  /**
   * While the once-only key is on screen, the first way out (Back, Escape, the system back gesture,
   * the sheet's Close or backdrop) does not leave: focus goes to the key and it says why. The next
   * one leaves. Done is the deliberate way out and is not asked. True when it kept the person here.
   */
  const keyGuard = (): boolean => {
    if (shown === null || warned.current) return false;
    warned.current = true;
    setSaid(KEY_LEAVE_WARNING);
    setFocus("new-key");
    return true;
  };

  // Back and Escape close an open question or code form first, then guard the key, then leave.
  useInnerBack(backRef, () => {
    if (step.kind === "replace" || step.kind === "revoke" || step.kind === "code") {
      closeStep(step.kind === "revoke" ? "revoke" : "make");
      return true;
    }
    return keyGuard();
  });
  // The sheet's Close button and backdrop ask only about the key, never about an open question.
  const fallback = useRef<(() => boolean) | null>(null);
  useInnerBack(closeRef ?? fallback, keyGuard);

  /**
   * A key was made: show it (once), say so, and read the dates again. An answer for a step that is
   * gone still shows the key, which is true whatever the step.
   */
  const made = async (result: Extract<KeyCreateResult, { kind: "ok" }>) => {
    // No question may stay open while the key is on screen (a second Escape in Chrome could close
    // the whole dialog without the warning), so whatever step is open is closed, stale answer or not.
    closeStep(null);
    unsureNow.current = false;
    setUnsure(false);
    warned.current = false;
    setShown({ key: result.key });
    setSaid(result.replaced ? KEY_REPLACED : KEY_MADE);
    setFocus("new-key");
    keyNow.current = { exists: true, createdAt: result.createdAt };
    setLoad({
      kind: "ready",
      key: { exists: true, createdAt: result.createdAt, lastUsedAt: null },
    });
    haveView.current = true;
    await refresh();
  };

  /** Emails a sign-in code to the signed-in person's OWN address. */
  async function sendCode(token: number): Promise<void> {
    if (email === null) return setCodeError(MESSAGES.problem);
    const result = await auth.sendCode(email);
    if (!alive.current || !steps.fresh(token)) return;
    setCodeError(result === "sent" ? null : codeMessage(result));
  }

  const make = (replacing: boolean) =>
    void exclusive(async () => {
      setProblem(null);
      // The step INSTANCE this call was started from: if it was closed or replaced by the time the
      // server answers, what the answer says is not for the step now open.
      const token = steps.take();
      const before = { ...keyNow.current };
      const result = await api.createConnectorKey();
      if (!alive.current) return;
      const stale = !steps.fresh(token);
      switch (result.kind) {
        case "signed-out":
        case "problem":
          return trouble(result.kind, setProblem, stale);
        case "failed":
          return unconfirmed(stale, before);
        case "limit":
          return stale ? undefined : setProblem(KEY_LIMIT);
        case "ok":
          return made(result);
        case "confirm":
          if (stale) return;
          setCode("");
          setCodeError(null);
          setStep({ kind: "code", replacing });
          return sendCode(steps.take());
      }
    });

  const confirmWithCode = (event: FormEvent) => {
    event.preventDefault();
    if (code.length !== CODE_LENGTH) return setCodeError(MESSAGES.shortCode);
    setCodeError(null);
    void exclusive(async () => {
      if (email === null) return setCodeError(MESSAGES.problem);
      const token = steps.take();
      // Signs in again in place: a new session cookie. Nothing on this phone changes.
      const signedIn = await auth.verifyCode(email, code);
      if (!alive.current) return;
      if (signedIn !== "ok") {
        return steps.fresh(token) ? setCodeError(codeMessage(signedIn)) : undefined;
      }
      // Cancel is disabled while this runs; a step closed meanwhile (Escape) does not stop the key
      // being made, only what the answer may say in the step now open.
      const before = { ...keyNow.current };
      const result = await api.createConnectorKey();
      if (!alive.current) return;
      const stale = !steps.fresh(token);
      switch (result.kind) {
        case "ok":
          return made(result);
        case "failed":
          return unconfirmed(stale, before);
        case "signed-out":
        case "problem":
          return trouble(result.kind, setCodeError, stale);
        case "limit":
          return stale ? undefined : setCodeError(KEY_LIMIT);
        case "confirm":
          return stale ? undefined : setCodeError(MESSAGES.problem);
      }
    });
  };

  const revoke = () =>
    void exclusive(async () => {
      setProblem(null);
      const token = steps.take();
      const result = await api.revokeConnectorKey();
      if (!alive.current) return;
      const stale = !steps.fresh(token);
      if (result !== "ok") return trouble(result, setProblem, stale);
      if (!stale) {
        closeStep(null);
        setFocus("make");
      }
      setShown(null);
      setSaid(KEY_REVOKED);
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
      const field = root.current?.querySelector<HTMLTextAreaElement>("[data-key-field]");
      field?.focus();
      field?.select();
    }
  };

  const header = (
    <div className="flex items-center gap-2">
      <Button
        variant="quiet"
        className="-ml-2"
        onClick={() => {
          if (!keyGuard()) onBack();
        }}
      >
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
              onResend={() => void exclusive(() => sendCode(steps.take()))}
            />
          ) : shown !== null ? null : (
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
          <KeyField value={shown.key} describedBy="claude-key-once" />
          <p id="claude-key-once" className="font-semibold">
            {KEY_ONCE}
          </p>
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
              warned.current = false;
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
        {unsure ? <span className="block">{KEY_UNCONFIRMED}</span> : null}
        {refreshFailed && !unsure ? <span className="block">{STATE_NOT_REFRESHED}</span> : null}
      </p>
      {refreshFailed || unsure ? (
        <div>
          <Button variant="secondary" loading={busy} onClick={() => void exclusive(refresh)}>
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}
