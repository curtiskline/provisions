import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { isInvitableAddress, normalizeAddress } from "../../shared/household-rules.ts";
import { useServices } from "../app-context.tsx";
import type { RedeemLinkResult } from "../auth/join.ts";
import { loadPendingSignIn, savePendingSignIn } from "../auth/pending.ts";
import { checkHouseholdName, NAME_REFUSED } from "../components/householdForms.ts";
import { APP_NAME } from "../config.ts";
import { Button } from "../ui/Button.tsx";
import { Screen } from "../ui/Screen.tsx";
import { TextField } from "../ui/TextField.tsx";
import { MESSAGES, SignInScreen } from "./SignInScreen.tsx";
import { LoadingScreen } from "./StateScreens.tsx";

export const JOIN_MESSAGES = {
  deadEnd: "This invite link no longer works.",
  askForNew: "Ask the person who sent it for a new one.",
  haveAccount: "Already have an account? Sign in",
  offline: "Needs a connection.",
  problem: "Something went wrong. Try again in a moment.",
  heading: "Start your household",
  intro: `${APP_NAME} is a shared shopping list. We'll email you a code to sign in. You'll be the owner of your household and can invite the people you shop with.`,
  noName: "Enter a name for your household.",
  // True because the owner can rename the household in Settings (Household), and whoever joins
  // through a link is the owner of the household it makes.
  nameSettled: "You can change the name later in Settings.",
} as const;

type Check = "checking" | "valid" | "invalid" | "offline" | "problem";

/** Words for a send that could not be completed and is worth trying again. */
function retryMessage(result: RedeemLinkResult["kind"]): string {
  return result === "offline" ? JOIN_MESSAGES.offline : JOIN_MESSAGES.problem;
}

/**
 * The page an invite link opens for someone who is signed out: check the link, ask for an address
 * and a household name, then hand over to the sign-in screen's own code step. The token is held
 * here and sent in the two requests; it is never shown.
 */
export function JoinScreen({
  token,
  onSignedIn,
  onLeave,
}: {
  /** Null when the address was not a well-formed invite link: shown as one that does not work. */
  token: string | null;
  onSignedIn: (email: string) => void | Promise<void>;
  /** Go to the ordinary sign-in. */
  onLeave: () => void;
}) {
  const { join, auth, storage, now } = useServices();
  const formId = useId();
  const [check, setCheck] = useState<Check>(token === null ? "invalid" : "checking");
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [addressError, setAddressError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A reload on the code step comes back to it: the saved record says a code was asked for.
  const [codeStep, setCodeStep] = useState(() => loadPendingSignIn(storage, now()) !== null);
  const inFlight = useRef(false);
  const nameHelpId = `${formId}-name-help`;
  /**
   * The address and name the server has accepted. The server makes nothing a second time for the
   * same address, so for that address the name is settled and a retry only asks for the code.
   */
  const [accepted, setAccepted] = useState<{ email: string; name: string } | null>(null);
  const nameSettled = accepted !== null && normalizeAddress(address) === accepted.email;
  const heading = useRef<HTMLHeadingElement>(null);

  const runCheck = useCallback(async () => {
    if (token === null) return;
    setCheck("checking");
    const result = await join.checkLink(token);
    setCheck(result.kind === "valid" ? "valid" : result.kind);
  }, [join, token]);

  useEffect(() => {
    void runCheck();
  }, [runCheck]);

  // A dead end or an error is a new page: the heading takes the focus so it is read out.
  useEffect(() => {
    if (check === "invalid" || check === "offline" || check === "problem") heading.current?.focus();
  }, [check]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || token === null) return;
    const email = normalizeAddress(address);
    const checkedName = checkHouseholdName(name);
    setFormError(null);
    setAddressError(
      email === "" ? MESSAGES.noAddress : isInvitableAddress(email) ? null : MESSAGES.badAddress,
    );
    setNameError(
      checkedName.ok ? null : name.trim() === "" ? JOIN_MESSAGES.noName : checkedName.error,
    );
    if (!isInvitableAddress(email) || !checkedName.ok) return;

    inFlight.current = true;
    setBusy(true);
    try {
      if (accepted === null || accepted.email !== email) {
        const result = await join.redeemLink(token, email, checkedName.name);
        if (result.kind === "invalid-link") return setCheck("invalid");
        if (result.kind === "invalid-address") return setAddressError(MESSAGES.badAddress);
        if (result.kind === "invalid-name") return setNameError(NAME_REFUSED);
        if (result.kind !== "ok") return setFormError(retryMessage(result.kind));
        setAccepted({ email, name: checkedName.name });
        setName(checkedName.name);
      }
      // The server answers the same whether or not a household was made, so all that can be said
      // is that a code is asked for. The sign-in screen's code step says it in the same words.
      const sent = await auth.sendCode(email);
      if (sent !== "sent") {
        const words =
          sent === "rate-limited"
            ? MESSAGES.tooMany
            : sent === "offline"
              ? MESSAGES.offline
              : sent === "invalid-address"
                ? MESSAGES.badAddress
                : MESSAGES.problem;
        return setFormError(words);
      }
      savePendingSignIn(storage, { email, step: "code", at: now() });
      setCodeStep(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (codeStep) {
    return (
      <SignInScreen
        needsConnection={false}
        canCancel={false}
        autoFocusCode
        onChangeAddress={() => setCodeStep(false)}
        onSignedIn={onSignedIn}
        onCancel={onLeave}
      />
    );
  }
  if (check === "checking") return <LoadingScreen />;

  if (check === "invalid") {
    return (
      <Screen
        bottomBar={
          <Button variant="quiet" className="w-full" onClick={onLeave}>
            {JOIN_MESSAGES.haveAccount}
          </Button>
        }
      >
        <div className="flex flex-col gap-4 pt-6" role="alert">
          <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold">
            {JOIN_MESSAGES.deadEnd}
          </h1>
          <p className="text-muted">{JOIN_MESSAGES.askForNew}</p>
        </div>
      </Screen>
    );
  }

  if (check === "offline" || check === "problem") {
    return (
      <Screen
        bottomBar={
          <Button className="w-full" onClick={() => void runCheck()}>
            Try again
          </Button>
        }
      >
        <div className="flex flex-col gap-4 pt-6" role="alert">
          <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold">
            {check === "offline" ? JOIN_MESSAGES.offline : JOIN_MESSAGES.problem}
          </h1>
        </div>
      </Screen>
    );
  }

  return (
    <Screen
      bottomBar={
        <div className="flex flex-col gap-2">
          <Button type="submit" form={formId} loading={busy} className="w-full">
            Send code
          </Button>
          <Button variant="quiet" className="w-full" disabled={busy} onClick={onLeave}>
            {JOIN_MESSAGES.haveAccount}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="flex flex-col gap-4 pt-6">
        <h1 className="text-2xl font-semibold">{JOIN_MESSAGES.heading}</h1>
        <p className="text-muted">{JOIN_MESSAGES.intro}</p>
        <TextField
          label="Your email"
          type="email"
          name="email"
          autoComplete="email"
          inputMode="email"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          value={address}
          onChange={(event) => {
            const typed = event.target.value;
            setAddress(typed);
            // Back on the accepted address, its settled name is the one shown.
            if (accepted !== null && normalizeAddress(typed) === accepted.email) {
              setName(accepted.name);
              setNameError(null);
            }
          }}
          error={addressError}
        />
        <TextField
          label="Household name"
          name="household-name"
          autoComplete="off"
          placeholder="For example: The Rivera family"
          maxLength={80}
          value={name}
          onChange={(event) => {
            if (!nameSettled) setName(event.target.value);
          }}
          error={nameSettled ? null : nameError}
          readOnly={nameSettled}
          aria-readonly={nameSettled ? true : undefined}
          {...(nameSettled ? { "aria-describedby": nameHelpId } : {})}
        />
        {nameSettled ? (
          <p id={nameHelpId} className="-mt-3 text-muted">
            {JOIN_MESSAGES.nameSettled}
          </p>
        ) : null}
        <p aria-live="polite" className="min-h-[1.5em] text-danger">
          {formError ?? ""}
        </p>
      </form>
      <a href="/privacy" className="mt-4 inline-flex min-h-12 items-center text-accent underline">
        How your information is handled
      </a>
    </Screen>
  );
}
