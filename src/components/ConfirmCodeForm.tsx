// "Confirm it's you with a code", shared by the Settings views that need a recent sign-in (removing
// someone, making a Claude key). The view that uses it sends the code to the signed-in person's OWN
// address, verifies it through the auth client (a new session cookie, nothing else on the phone
// changes) and then asks the server again; this file is only the pieces that look and read the same.
import type { FormEvent, ReactNode } from "react";
import { CODE_LENGTH, type SendCodeResult, type VerifyCodeResult } from "../auth/client.ts";
import { MESSAGES } from "../screens/SignInScreen.tsx";
import { Button } from "../ui/Button.tsx";
import { TextField } from "../ui/TextField.tsx";

/** What a code that was not sent or not accepted means, in the sign-in screen's own words. */
export function codeMessage(
  result: Exclude<SendCodeResult | VerifyCodeResult, "sent" | "ok">,
): string {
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

export function ConfirmCodeForm({
  intro,
  submitLabel,
  code,
  error,
  busy,
  onCode,
  onSubmit,
  onCancel,
  onResend,
}: {
  /** The sentence that says what the code is for and where it goes. */
  intro: ReactNode;
  submitLabel: string;
  code: string;
  error: string | null;
  busy: boolean;
  onCode: (digits: string) => void;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
  onResend: () => void;
}) {
  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="flex flex-col gap-3 rounded-xl border border-danger p-3"
    >
      <p className="break-words">{intro}</p>
      <TextField
        label="Code"
        name="code"
        autoComplete="one-time-code"
        inputMode="numeric"
        pattern="[0-9]*"
        maxLength={CODE_LENGTH}
        value={code}
        error={error}
        autoFocus
        onChange={(event) => onCode(event.target.value.replace(/\D/g, ""))}
      />
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" className="flex-[2]" loading={busy}>
          {submitLabel}
        </Button>
      </div>
      <Button variant="quiet" disabled={busy} onClick={onResend}>
        Send a new code
      </Button>
    </form>
  );
}
