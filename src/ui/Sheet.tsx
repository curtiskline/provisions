import { type ReactNode, useEffect, useRef } from "react";
import { CloseIcon } from "./icons.tsx";

let entries = 0;

/**
 * A bottom sheet on the native <dialog> element: modal, focus trapped, Escape closes it. The system
 * back gesture closes it too (it takes one history entry while open). Content mounts only while
 * open.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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
    const popped = () => {
      entryActive = false;
      if (dialog.open) dialog.close();
    };
    dialog.addEventListener("close", closed);
    window.addEventListener("popstate", popped);
    return () => {
      dialog.removeEventListener("close", closed);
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
        if (event.target === event.currentTarget) event.currentTarget.close();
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
              onClick={() => ref.current?.close()}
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
