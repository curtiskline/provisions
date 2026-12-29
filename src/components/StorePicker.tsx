// Choosing a store: the row that shows the current one, and the single-choice list it opens. The
// list is drawn inside the sheet that asked for it (a sheet over a sheet would close both on the
// system back gesture), so the caller swaps it for its form and swaps back when it is done.
import { type FormEvent, type MutableRefObject, useEffect, useRef, useState } from "react";
import type { LiveStore } from "../../shared/stores.ts";
import { useLiveStores, useStore, useStoreSnapshot } from "../app-context.tsx";
import { Button } from "../ui/Button.tsx";
import { CheckIcon } from "../ui/icons.tsx";
import { TextField } from "../ui/TextField.tsx";
import { checkStoreName } from "./storeForms.ts";

/**
 * A ref for the control that opened something: when `open` goes from true to false, the control
 * takes focus again, so a keyboard user is where they were.
 */
export function useReturnFocus<T extends HTMLElement>(open: boolean) {
  const ref = useRef<T>(null);
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !open) ref.current?.focus();
    was.current = open;
  }, [open]);
  return ref;
}

/** Where a sheet's inner view registers what Back and Escape should do while it is open. */
export type BackRef = MutableRefObject<(() => boolean) | null>;

/**
 * While this component is mounted, `handler` is what the sheet's `onBack` calls: it returns true
 * when it closed an inner view (so the sheet stays open).
 */
export function useInnerBack(ref: BackRef, handler: () => boolean): void {
  ref.current = handler;
  useEffect(
    () => () => {
      ref.current = null;
    },
    [ref],
  );
}

/** An item's store now: the stores, the item's own, and its name. */
export function useItemStore(itemId: string) {
  const store = useStore();
  useStoreSnapshot(); // re-render when the item or the stores change under the sheet
  const stores = useLiveStores();
  const currentId = store.storeIdOfItem(itemId);
  const current = stores.find((entry) => entry.id === currentId) ?? (stores[0] as LiveStore);
  return { stores, current };
}

/** The "Store" row of a sheet: what the store is now, and a tap to change it. */
export function StoreRow({
  name,
  onOpen,
  buttonRef,
}: {
  name: string;
  onOpen: () => void;
  buttonRef: React.Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={`Store: ${name}`}
      onClick={onOpen}
      className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 text-left"
    >
      <span className="font-medium">Store</span>
      <span dir="auto" className="min-w-0 break-words text-accent">
        {name}
      </span>
    </button>
  );
}

export interface StorePickerProps {
  stores: readonly LiveStore[];
  /** The ID of the store that is chosen now; it is marked. */
  currentId: string;
  /** A store was picked from the list. */
  onChoose: (storeId: string) => void;
  /**
   * "New store…" was saved with this (checked) name: make the store and use it. Returns a message
   * when that could not be done, otherwise null. Leave it out for a list without "New store…".
   */
  onCreate?: (name: string) => string | null;
  onCancel: () => void;
  /** Show the "Choose a store" heading (a sheet that already says so leaves it out). */
  heading?: boolean;
}

export function StorePicker({
  stores,
  currentId,
  onChoose,
  onCreate,
  onCancel,
  heading = true,
}: StorePickerProps) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const currentRef = useRef<HTMLButtonElement>(null);

  // The keyboard starts on the store that is chosen now.
  useEffect(() => {
    currentRef.current?.focus();
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const checked = checkStoreName(name, stores);
    if (!checked.ok) return setError(checked.error);
    setError(onCreate?.(checked.name) ?? null);
  };

  return (
    <div className="flex flex-col gap-3">
      {heading ? <h3 className="font-semibold">Choose a store</h3> : null}
      <ul aria-label="Stores" className="flex flex-col gap-2">
        {stores.map((entry) => {
          const current = entry.id === currentId;
          return (
            <li key={entry.id}>
              <button
                ref={current ? currentRef : undefined}
                type="button"
                aria-pressed={current}
                aria-current={current ? "true" : undefined}
                onClick={() => onChoose(entry.id)}
                className={`flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border px-3 text-left ${
                  current ? "border-accent bg-surface font-semibold" : "border-border bg-surface"
                }`}
              >
                <span dir="auto" className="min-w-0 break-words">
                  {entry.name}
                </span>
                {current ? <CheckIcon aria-hidden="true" className="shrink-0 text-accent" /> : null}
              </button>
            </li>
          );
        })}
      </ul>
      {onCreate === undefined ? null : creating ? (
        <form className="flex flex-col gap-2" onSubmit={submit}>
          <TextField
            label="New store name"
            value={name}
            error={error}
            autoComplete="off"
            enterKeyHint="done"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit">Save store</Button>
        </form>
      ) : (
        <Button variant="secondary" onClick={() => setCreating(true)}>
          New store…
        </Button>
      )}
      <Button variant="quiet" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}
