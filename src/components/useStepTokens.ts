// Settings views with a server call that can outlive the step it was started from (Household and
// Connect Claude). The view keeps a counter that changes every time a step opens or closes. A call
// takes a token from it when it starts; when the answer arrives, `fresh(token)` says whether the
// SAME step instance is still open. Compared by instance, not by the step's kind or the member's
// address: remove A, cancel and remove A again is a different step, and a late answer for the first
// must not act in the second.
//
// What a stale answer may still do is what is true whatever the step: take the signed-out path,
// refresh the view, announce a success. It must not open a form, send a code or write text into a
// step (a limit, a problem, a confirm, a refusal) the person is now looking at for another reason.
import { useMemo, useRef } from "react";

export interface StepTokens {
  /** Called whenever the open step changes (opens, closes, or becomes another). */
  advance(): void;
  /** The token for a call that is about to start. */
  take(): number;
  /** True while the step instance the token was taken from is still the open one. */
  fresh(token: number): boolean;
}

export function useStepTokens(): StepTokens {
  const counter = useRef(0);
  return useMemo(
    () => ({
      advance: () => {
        counter.current += 1;
      },
      take: () => counter.current,
      fresh: (token: number) => token === counter.current,
    }),
    [],
  );
}
