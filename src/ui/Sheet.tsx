import { type ReactNode, useEffect, useRef } from "react";
import { CloseIcon } from "./icons.tsx";

let entries = 0;

/**
 * A bottom sheet on the native <dialog> element: modal, focus trapped, Escape closes it (handled on
 * the keydown, so the browser never counts it as a prevented close request). The system back
 * gesture closes it too (it takes one history entry while open). Content mounts only while open.
 */
export function Sheet({
  open,
  onClose,
  title,
  onBack,
  onCloseAttempt,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  /**
   * Asked when Escape or the system back gesture would close the sheet. Return true when the sheet
   * has a view of its own open and has closed that instead: the sheet then stays open (and, for
   * the back gesture, puts its history entry back so the next Back still closes it). Leave it out
   * and Escape and Back close the sheet as they always did.
   */
  onBack?: () => boolean;
  /**
   * Asked when the Close button or a tap on the backdrop would close the sheet. Return true to keep
   * it open (something on screen cannot be recovered once it is gone, and the person has just been
   * told so). Leave it out and they close the sheet as they always did.
   */
  onCloseAttempt?: () => boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onCloseAttemptRef = useRef(onCloseAttempt);
  onCloseAttemptRef.current = onCloseAttempt;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    if (!dialog.open) dialog.showModal();

    // Own history entry, so back closes the sheet instead of leaving the screen.
    entries += 1;
    const mine = entries;
    history.pushState({ sheet: mine }, "");
    let entryActive = true;

    const closed = () => onCloseRef.current();
    // Escape is handled on the key itself. A cancelled Escape keydown starts no close request, so
    // no `cancel` event fires and nothing counts against the browser's limit on how often a page
    // may prevent `cancel` (after that, `cancel` arrives non-cancelable and the dialog closes).
    const keyed = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Escape that only ends text composition is not ours. Safari reports the keydown that ends a
      // composition with isComposing already false, and marks it with keyCode 229.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      if (onBackRef.current?.()) event.preventDefault();
    };
    // Close requests that do not come from our keydown (the Android back gesture, assistive
    // technology). A non-cancelable one closes the dialog whatever we do, so asking onBack would only
    // change inner state for nothing.
    const cancelled = (event: Event) => {
      if (!event.cancelable) return;
      if (onBackRef.current?.()) event.preventDefault();
    };
    const popped = () => {
      if (onBackRef.current?.()) {
        // The back gesture used this sheet's entry up; the sheet stays, so give it another.
        history.pushState({ sheet: mine }, "");
        return;
      }
      entryActive = false;
      if (dialog.open) dialog.close();
    };
    dialog.addEventListener("close", closed);
    dialog.addEventListener("keydown", keyed, true);
    dialog.addEventListener("cancel", cancelled);
    window.addEventListener("popstate", popped);
    return () => {
      dialog.removeEventListener("close", closed);
      dialog.removeEventListener("keydown", keyed, true);
      dialog.removeEventListener("cancel", cancelled);
      window.removeEventListener("popstate", popped);
      if (dialog.open) dialog.close();
      if (entryActive && history.state?.sheet === mine) history.back();
    };
  }, [open]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the backdrop tap is a shortcut; Escape and the Close button are the keyboard routes
    <dialog
      ref={ref}
      aria-label={title}
      onClick={(event) => {
        // A tap on the backdrop lands on the dialog element itself.
        if (event.target === event.currentTarget && !onCloseAttemptRef.current?.()) {
          event.currentTarget.close();
        }
      }}
      className="m-0 mx-auto mt-auto max-h-[85dvh] w-full max-w-[30rem] animate-sheet-in overflow-y-auto rounded-t-2xl bg-surface p-0 text-text shadow-sheet backdrop:bg-black/40"
    >
      {open ? (
        <div className="flex flex-col gap-4 px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xl font-semibold">{title}</h2>
            <button
              type="button"
              aria-label="Close"
              onClick={() => {
                if (!onCloseAttemptRef.current?.()) ref.current?.close();
              }}
              className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-xl text-muted"
            >
              <CloseIcon />
            </button>
          </div>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}
