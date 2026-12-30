import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useServices } from "../app-context.tsx";
import { CODE_LENGTH, type SendCodeResult, type VerifyCodeResult } from "../auth/client.ts";
import {
  clearPendingSignIn,
  loadPendingSignIn,
  type PendingSignIn,
  savePendingSignIn,
} from "../auth/pending.ts";
import { APP_NAME } from "../config.ts";
import { needsInstallHint } from "../pwa/install.ts";
import { Button } from "../ui/Button.tsx";
import { Screen } from "../ui/Screen.tsx";
import { TextField } from "../ui/TextField.tsx";
import { InstallHint } from "./InstallHint.tsx";

/** How long "Send a new code" stays unavailable after a code was requested. */
export const RESEND_COOLDOWN_MS = 30_000;

// One sentence for every failed code: the server answers wrong, expired, used-up and unlisted
// identically, and so does this screen.
export const MESSAGES = {
  badCode: "That code didn't work. Check it, or send a new one.",
  tooMany: "Too many tries. Wait a minute and try again.",
  offline: "Needs a connection.",
  problem: "Something went wrong. Try again in a moment.",
  badAddress: "Enter a valid email address.",
  noAddress: "Enter your email address.",
  // The same words for every address: the server never says whether one was invited.
  codeOnItsWay:
    "If this address was invited, a code is on its way. Use the address your invitation was sent to.",
  shortCode: `Enter the ${CODE_LENGTH}-digit code.`,
} as const;

function messageFor(result: Exclude<SendCodeResult | VerifyCodeResult, "sent" | "ok">): string {
  switch (result) {
    case "invalid-code":
      return MESSAGES.badCode;
    case "invalid-address":
      return MESSAGES.badAddress;
    case "rate-limited":
      return MESSAGES.tooMany;
    case "offline":
      return MESSAGES.offline;
    case "problem":
      return MESSAGES.problem;
  }
}

export function SignInScreen({
  needsConnection,
  canCancel,
  onSignedIn,
  onCancel,
  autoFocusCode = false,
  onChangeAddress,
}: {
  /** First use on this phone, with no connection. */
  needsConnection: boolean;
  /** Offer a way back to the list (local data is present). */
  canCancel: boolean;
  onSignedIn: (email: string) => void | Promise<void>;
  onCancel: () => void;
  /** Put the cursor in the code field when the code step shows (the invite-link screen does). */
  autoFocusCode?: boolean;
  /** Where "Use a different address" goes instead of this screen's own address step (the invite-link screen's form). */
  onChangeAddress?: () => void;
}) {
  const { auth, storage, now, environment } = useServices();
  const formId = useId();
  const [pending, setPending] = useState<PendingSignIn | null>(() =>
    loadPendingSignIn(storage, now()),
  );
  const [address, setAddress] = useState(pending?.email ?? "");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [hintDismissed, setHintDismissed] = useState(false);
  const [clock, setClock] = useState(() => now());

  const cooldownLeft = pending ? Math.max(0, RESEND_COOLDOWN_MS - (clock - pending.at)) : 0;
  const cooling = cooldownLeft > 0;
  useEffect(() => {
    if (!cooling) return;
    const handle = setInterval(() => setClock(now()), 1000);
    return () => clearInterval(handle);
  }, [cooling, now]);

  // Run one request at a time; a second tap while one is out does nothing.
  async function exclusive(work: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function requestCode(to: string) {
    await exclusive(async () => {
      const result = await auth.sendCode(to);
      if (result !== "sent") {
        setError(messageFor(result));
        return;
      }
      const record: PendingSignIn = { email: to, step: "code", at: now() };
      savePendingSignIn(storage, record);
      setPending(record);
      setClock(record.at);
      setCode("");
      setError(null);
    });
  }

  function submitAddress() {
    const value = address.trim();
    if (value === "") return setError(MESSAGES.noAddress);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return setError(MESSAGES.badAddress);
    setError(null);
    void requestCode(value);
  }

  function submitCode() {
    if (pending === null) return;
    if (code.length !== CODE_LENGTH) return setError(MESSAGES.shortCode);
    setError(null);
    void exclusive(async () => {
      const result = await auth.verifyCode(pending.email, code);
      if (result === "ok") {
        clearPendingSignIn(storage);
        await onSignedIn(pending.email);
        return;
      }
      setError(messageFor(result));
    });
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (pending === null) submitAddress();
    else submitCode();
  }

  function chooseAnotherAddress() {
    clearPendingSignIn(storage);
    if (onChangeAddress) return onChangeAddress();
    setPending(null);
    setCode("");
    setError(null);
  }

  // Safari tab on an iPhone: installing comes first. Not when returning to a code already sent.
  if (pending === null && !hintDismissed && needsInstallHint(environment())) {
    return <InstallHint onContinue={() => setHintDismissed(true)} />;
  }

  const seconds = Math.ceil(cooldownLeft / 1000);
  return (
    <Screen
      bottomBar={
        <div className="flex flex-col gap-2">
          <Button type="submit" form={formId} loading={busy} className="w-full">
            {pending === null ? "Send code" : "Sign in"}
          </Button>
          {pending !== null ? (
            <div className="flex gap-2">
              <Button
                variant="secondary"
                className="flex-1"
                disabled={busy || cooldownLeft > 0}
                onClick={() => void requestCode(pending.email)}
              >
                {cooldownLeft > 0 ? `Send a new code in ${seconds}s` : "Send a new code"}
              </Button>
              <Button variant="quiet" className="flex-1" onClick={chooseAnotherAddress}>
                Use a different address
              </Button>
            </div>
          ) : canCancel ? (
            <Button variant="quiet" className="w-full" onClick={onCancel}>
              Back to the list
            </Button>
          ) : null}
        </div>
      }
    >
      <form id={formId} onSubmit={onSubmit} noValidate className="flex flex-col gap-4 pt-6">
        <h1 className="text-2xl font-semibold">{APP_NAME}</h1>
        {needsConnection ? (
          <p role="status" className="rounded-xl border border-border bg-surface p-3">
            Needs a connection. Connect to the internet to sign in for the first time.
          </p>
        ) : null}
        {pending === null ? (
          <>
            <p className="text-muted">Sign in with your email address. We will send you a code.</p>
            <TextField
              label="Email address"
              type="email"
              name="email"
              autoComplete="email"
              inputMode="email"
              autoCapitalize="none"
              spellCheck={false}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              error={error}
            />
          </>
        ) : (
          <>
            <p className="text-muted">{MESSAGES.codeOnItsWay}</p>
            <p className="text-muted">
              Enter the {CODE_LENGTH}-digit code for{" "}
              <strong className="text-text">{pending.email}</strong>.
            </p>
            <TextField
              label="Code"
              name="code"
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={CODE_LENGTH}
              autoFocus={autoFocusCode}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
              error={error}
            />
          </>
        )}
      </form>
      {/* A real link to a page the Worker writes: it opens with no session, and the service worker leaves it alone. */}
      <a href="/privacy" className="mt-4 inline-flex min-h-12 items-center text-accent underline">
        How your information is handled
      </a>
    </Screen>
  );
}
