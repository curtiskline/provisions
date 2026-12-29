// Settings → Household: who is in the household, who has been invited, and (the owner) renaming it
// and removing people. Built like Stores: an inner view with Back, one heading that takes focus, and
// one live region that says what happened.
//
// Everything here needs a connection and nothing is kept: the list is read each time the view opens
// and lives only in this component (no IndexedDB, no localStorage).
//
// Removing someone needs a recent sign-in. When the server answers `confirm`, the view asks for a
// code sent to the person's OWN address, signs in again through the auth client (a new session
// cookie, nothing else), and asks the server to remove them once more. That never goes through the
// session controller, so the list, the unsent changes and the sync engine are left exactly as they were.
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useServices } from "../app-context.tsx";
import { CODE_LENGTH, type SendCodeResult, type VerifyCodeResult } from "../auth/client.ts";
import type { HouseholdView } from "../auth/household.ts";
import { MESSAGES } from "../screens/SignInScreen.tsx";
import { Button } from "../ui/Button.tsx";
import { TextField } from "../ui/TextField.tsx";
import {
  checkHouseholdName,
  INVITE_LIMIT,
  INVITE_SENT,
  NAME_REFUSED,
  NEEDS_CONNECTION,
  OWNER_STAYS,
} from "./householdForms.ts";
import { type BackRef, useInnerBack } from "./StorePicker.tsx";

type Load = { kind: "loading" } | { kind: "offline" } | { kind: "ready"; view: HouseholdView };

/** The open question or form, if any. */
type Step =
  | { kind: "none" }
  | { kind: "rename" }
  | { kind: "remove"; email: string }
  | { kind: "code"; email: string };

const bdi = (text: string) => <bdi>{text}</bdi>;

function codeMessage(result: Exclude<SendCodeResult | VerifyCodeResult, "sent" | "ok">): string {
  switch (result) {
    case "invalid-code":
      return MESSAGES.badCode;
    case "rate-limited":
      return MESSAGES.tooMany;
    case "offline":
      return MESSAGES.offline;
    default:
      return MESSAGES.problem;
  }
}

export function HouseholdSettings({ onBack, backRef }: { onBack: () => void; backRef: BackRef }) {
  const { household: api, auth } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [step, setStep] = useState<Step>({ kind: "none" });
  const [said, setSaid] = useState<ReactNode>("");
  const [busy, setBusy] = useState(false);
  const [typedInvite, setTypedInvite] = useState("");
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [typedName, setTypedName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  // Where focus goes after the next render (a control that has just come back, or the invite field).
  const [focus, setFocus] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);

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
    if (focus === null) return;
    root.current?.querySelector<HTMLElement>(`[data-focus="${focus}"]`)?.focus();
    setFocus(null);
  }, [focus]);

  /** Reads the household afresh. A failure is the "needs a connection" view, never stale data. */
  async function refresh(): Promise<void> {
    const result = await api.read();
    if (!alive.current) return;
    setLoad(result.kind === "ok" ? { kind: "ready", view: result.household } : { kind: "offline" });
  }

  // The list is read when the view opens (and again after each change or a retry), never kept.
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

  /** A call could not be made: the section says so and offers a retry. */
  const failed = () => {
    if (!alive.current) return;
    setStep({ kind: "none" });
    setLoad({ kind: "offline" });
  };

  const closeStep = (focusOn: string | null) => {
    setStep({ kind: "none" });
    setCode("");
    setCodeError(null);
    setRemoveError(null);
    setNameError(null);
    if (focusOn !== null) setFocus(focusOn);
  };

  // Back and Escape close an open rename, question or code form first, then leave the view.
  useInnerBack(backRef, () => {
    if (step.kind === "rename") {
      closeStep("rename");
      return true;
    }
    if (step.kind === "remove" || step.kind === "code") {
      closeStep(`remove:${step.email}`);
      return true;
    }
    return false;
  });

  const header = (
    <div className="flex items-center gap-2">
      <Button variant="quiet" className="-ml-2" onClick={onBack}>
        Back
      </Button>
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        Household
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
            <p role="status">{NEEDS_CONNECTION}</p>
            <Button
              variant="secondary"
              loading={busy}
              onClick={() =>
                void exclusive(async () => {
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

  const { view } = load;
  const owner = view.role === "owner";

  // ---------------------------------------------------------------- actions

  const rename = (event: FormEvent) => {
    event.preventDefault();
    const checked = checkHouseholdName(typedName);
    if (!checked.ok) return setNameError(checked.error);
    if (checked.name === view.name) return closeStep("rename");
    void exclusive(async () => {
      const result = await api.rename(checked.name);
      if (!alive.current) return;
      if (result === "failed") return failed();
      if (result === "invalid") return setNameError(NAME_REFUSED);
      closeStep("rename");
      setSaid(<>Renamed to {bdi(checked.name)}.</>);
      await refresh();
    });
  };

  const invite = (event: FormEvent) => {
    event.preventDefault();
    const address = typedInvite.trim();
    if (address === "") return setInviteError(MESSAGES.noAddress);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return setInviteError(MESSAGES.badAddress);
    void exclusive(async () => {
      const result = await api.invite(address);
      if (!alive.current) return;
      if (result === "failed") return failed();
      if (result === "limit") return setInviteError(INVITE_LIMIT);
      if (result === "invalid") return setInviteError(MESSAGES.badAddress);
      // The same words for every address: the server says nothing about who it knows.
      setTypedInvite("");
      setInviteError(null);
      setSaid(INVITE_SENT);
      await refresh();
    });
  };

  const cancelInvite = (id: string, address: string) =>
    void exclusive(async () => {
      const result = await api.cancelInvite(id);
      if (!alive.current) return;
      if (result === "failed") return failed();
      setSaid(<>Cancelled the invitation for {bdi(address)}.</>);
      setFocus("invite");
      await refresh();
    });

  const removed = async (address: string) => {
    closeStep(null);
    setSaid(<>Removed {bdi(address)}.</>);
    setFocus("invite");
    await refresh();
  };

  const remove = (address: string) =>
    void exclusive(async () => {
      setRemoveError(null);
      const result = await api.removeMember(address);
      if (!alive.current) return;
      switch (result) {
        case "failed":
          return failed();
        case "ok":
          return removed(address);
        case "is-owner":
          return setRemoveError(OWNER_STAYS);
        case "not-found":
          // Gone already (removed elsewhere): nothing left to do but show the list as it is.
          closeStep("invite");
          return refresh();
        case "confirm":
          // Not a recent sign-in: ask for a code to the person's own address.
          setCode("");
          setCodeError(null);
          setStep({ kind: "code", email: address });
          return sendCode();
      }
    });

  /** Emails a sign-in code to the signed-in person's OWN address. */
  async function sendCode(): Promise<void> {
    const result = await auth.sendCode(view.you);
    if (!alive.current) return;
    setCodeError(result === "sent" ? null : codeMessage(result));
  }

  const confirmWithCode = (event: FormEvent, address: string) => {
    event.preventDefault();
    if (code.length !== CODE_LENGTH) return setCodeError(MESSAGES.shortCode);
    setCodeError(null);
    void exclusive(async () => {
      // Signs in again in place: a new session cookie. Nothing on this phone changes.
      const signedIn = await auth.verifyCode(view.you, code);
      if (!alive.current) return;
      if (signedIn !== "ok") return setCodeError(codeMessage(signedIn));
      // The removal is tried once more, now that the session is recent.
      const result = await api.removeMember(address);
      if (!alive.current) return;
      if (result === "ok") return removed(address);
      if (result === "failed") return failed();
      if (result === "is-owner") {
        closeStep(`remove:${address}`);
        return setRemoveError(OWNER_STAYS);
      }
      if (result === "not-found") {
        closeStep("invite");
        return refresh();
      }
      setCodeError(MESSAGES.problem);
    });
  };

  // ---------------------------------------------------------------- the view

  return (
    <div ref={root} className="flex flex-col gap-4">
      {header}

      <section className="flex flex-col gap-3 rounded-xl border border-border p-3">
        {step.kind === "rename" ? (
          <form onSubmit={rename} className="flex flex-col gap-2">
            <TextField
              label={`New name for ${view.name}`}
              value={typedName}
              error={nameError}
              autoComplete="off"
              enterKeyHint="done"
              autoFocus
              onChange={(event) => setTypedName(event.target.value)}
            />
            <div className="flex gap-2">
              <Button variant="secondary" className="flex-1" onClick={() => closeStep("rename")}>
                Cancel
              </Button>
              <Button type="submit" className="flex-[2]" loading={busy}>
                Save
              </Button>
            </div>
          </form>
        ) : (
          <>
            <div className="min-w-0">
              <p className="text-sm text-muted">Name</p>
              <p dir="auto" className="break-words">
                {view.name}
              </p>
            </div>
            {owner ? (
              <div className="flex gap-6">
                <Button
                  variant="secondary"
                  data-focus="rename"
                  aria-label={`Rename ${view.name}`}
                  onClick={() => {
                    setTypedName(view.name);
                    setNameError(null);
                    setStep({ kind: "rename" });
                  }}
                >
                  Rename
                </Button>
              </div>
            ) : null}
          </>
        )}
      </section>

      <section aria-labelledby="household-people" className="flex flex-col gap-2">
        <h4 id="household-people" className="font-semibold">
          People
        </h4>
        <ul className="flex flex-col gap-2">
          {view.members.map((member) => (
            <li key={member.email}>
              {step.kind === "remove" && step.email === member.email ? (
                <div
                  role="alert"
                  className="flex flex-col gap-3 rounded-xl border border-danger p-3"
                >
                  <p className="break-all">
                    Remove {bdi(member.email)}? They will be signed out and lose access to this
                    list.
                  </p>
                  <p aria-live="polite" className="min-h-[1.5em] text-danger">
                    {removeError ?? ""}
                  </p>
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      className="flex-1"
                      autoFocus
                      onClick={() => closeStep(`remove:${member.email}`)}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="danger"
                      className="flex-1"
                      loading={busy}
                      onClick={() => remove(member.email)}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              ) : step.kind === "code" && step.email === member.email ? (
                <form
                  onSubmit={(event) => confirmWithCode(event, member.email)}
                  noValidate
                  className="flex flex-col gap-3 rounded-xl border border-danger p-3"
                >
                  <p className="break-words">
                    To remove someone, confirm it's you. We'll email a code to {bdi(view.you)}.
                  </p>
                  <TextField
                    label="Code"
                    name="code"
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={CODE_LENGTH}
                    value={code}
                    error={codeError}
                    autoFocus
                    onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
                  />
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      className="flex-1"
                      onClick={() => closeStep(`remove:${member.email}`)}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" className="flex-[2]" loading={busy}>
                      Confirm and remove
                    </Button>
                  </div>
                  <Button variant="quiet" disabled={busy} onClick={() => void exclusive(sendCode)}>
                    Send a new code
                  </Button>
                </form>
              ) : (
                <div className="flex flex-col gap-3 rounded-xl border border-border p-3">
                  <div className="min-w-0">
                    <p dir="ltr" className="break-all">
                      {member.email}
                    </p>
                    {member.role === "owner" || member.you ? (
                      <p className="flex gap-2 text-sm text-muted">
                        {member.role === "owner" ? <span>Owner</span> : null}
                        {member.you ? <span>You</span> : null}
                      </p>
                    ) : null}
                  </div>
                  {owner && member.role === "member" && !member.you ? (
                    <div className="flex gap-6">
                      <Button
                        variant="quietDanger"
                        data-focus={`remove:${member.email}`}
                        aria-label={`Remove ${member.email}`}
                        onClick={() => {
                          setRemoveError(null);
                          setStep({ kind: "remove", email: member.email });
                        }}
                      >
                        Remove
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      {view.invitations.length > 0 ? (
        <section aria-labelledby="household-invited" className="flex flex-col gap-2">
          <h4 id="household-invited" className="font-semibold">
            Invited
          </h4>
          <ul className="flex flex-col gap-2">
            {view.invitations.map((invitation) => (
              <li
                key={invitation.id}
                className="flex flex-col gap-3 rounded-xl border border-border p-3"
              >
                <p dir="ltr" className="break-all">
                  {invitation.email}
                </p>
                <div className="flex gap-6">
                  <Button
                    variant="secondary"
                    disabled={busy}
                    aria-label={`Cancel invitation for ${invitation.email}`}
                    onClick={() => cancelInvite(invitation.id, invitation.email)}
                  >
                    Cancel
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <p role="status" aria-live="polite" className="min-h-[1.5em] text-sm text-muted">
        {said}
      </p>

      <form onSubmit={invite} noValidate className="flex flex-col gap-2">
        <TextField
          label="Invite someone"
          data-focus="invite"
          type="email"
          name="email"
          autoComplete="off"
          inputMode="email"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="send"
          value={typedInvite}
          error={inviteError}
          onChange={(event) => setTypedInvite(event.target.value)}
        />
        <Button type="submit" loading={busy}>
          Invite
        </Button>
      </form>
    </div>
  );
}
