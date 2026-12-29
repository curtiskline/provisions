// One item's details: rename it (or combine it into another item of the same name), and keep it
// off the grid.
import { useRef, useState } from "react";
import { resolveItem } from "../../shared/items.ts";
import { matchKey, validateLengths } from "../../shared/normalize.ts";
import type { RankInputs } from "../../shared/views.ts";
import { useStore, useStoreSnapshot } from "../app-context.tsx";
import { Button } from "../ui/Button.tsx";
import { Sheet } from "../ui/Sheet.tsx";
import { TextField } from "../ui/TextField.tsx";
import {
  type BackRef,
  StorePicker,
  StoreRow,
  useInnerBack,
  useItemStore,
  useReturnFocus,
} from "./StorePicker.tsx";
import { SAVE_FAILED } from "./storeForms.ts";

export interface DetailTarget {
  itemId: string;
  /** How often and when it was bought, as of when the sheet opened. */
  rank: RankInputs;
}

function dateText(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function historyText(rank: RankInputs): string {
  if (rank.lastDate === null) return "Not bought yet.";
  const days = rank.windowDays;
  const often =
    days === 0
      ? "Not bought in the past year."
      : `Bought on ${days} ${days === 1 ? "day" : "days"} in the past year.`;
  return `Last bought ${dateText(rank.lastDate)}. ${often}`;
}

function Details({
  target,
  onClose,
  onDone,
  backRef,
}: {
  target: DetailTarget;
  backRef: BackRef;
  onClose: () => void;
  /** Called with a short message to announce, after a change has been made, and when it is saved. */
  onDone: (message: string, persisted: Promise<void>) => void;
}) {
  const store = useStore();
  useStoreSnapshot(); // re-render when the item changes under the sheet
  const item = resolveItem(store.getView().store, target.itemId);
  const [name, setName] = useState(item?.name ?? "");
  const [error, setError] = useState<string | null>(null);
  const [combineWith, setCombineWith] = useState<{ id: string; name: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [picking, setPicking] = useState(false);
  const { stores, current } = useItemStore(target.itemId);
  const rowRef = useReturnFocus<HTMLButtonElement>(picking);
  useInnerBack(backRef, () => {
    if (!picking) return false;
    setPicking(false);
    return true;
  });

  if (item === undefined) {
    return <p className="text-muted">This item is no longer here.</p>;
  }

  /** Run an action; its `persisted` promise on success, null when it failed. */
  const attempt = (action: () => { persisted: Promise<void> }): Promise<void> | null => {
    try {
      const { persisted } = action();
      setFailed(false);
      return persisted;
    } catch {
      setFailed(true);
      return null;
    }
  };

  const save = () => {
    const clean = name.replace(/\s+/g, " ").trim();
    const lengths = validateLengths(clean);
    if (!lengths.ok) {
      setError(clean === "" ? "Enter a name." : `Names can be at most ${lengths.max} characters.`);
      return;
    }
    if (matchKey(clean) === "") {
      setError("Use at least one letter or number.");
      return;
    }
    setError(null);
    if (clean === item.name) {
      onClose();
      return;
    }
    // Which item owns this name's match key? Another item means the two are the same thing.
    const keys = store.getView().store;
    const ownerId = keys.getKeyOwner(matchKey(clean));
    const owner = ownerId === undefined ? undefined : resolveItem(keys, ownerId);
    if (owner !== undefined && owner.id !== item.id) {
      setCombineWith({ id: owner.id, name: owner.name });
      return;
    }
    const persisted = attempt(() => store.renameItem(item.id, clean));
    if (persisted !== null) onDone(`Renamed to ${clean}`, persisted);
  };

  if (combineWith !== null) {
    return (
      <div className="flex flex-col gap-4">
        <p>
          {combineWith.name} already exists. Combine them? Their history is merged and this
          can&rsquo;t be undone.
        </p>
        <p aria-live="polite" className="min-h-[1.5em] text-danger">
          {failed ? "Could not combine. Try again." : ""}
        </p>
        <div className="flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={() => setCombineWith(null)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            className="flex-[2]"
            onClick={() => {
              const persisted = attempt(() => store.combineItems(item.id, combineWith.id));
              if (persisted !== null) onDone(`Combined into ${combineWith.name}`, persisted);
            }}
          >
            Combine
          </Button>
        </div>
      </div>
    );
  }

  // The store is set when it is picked, like the "don't suggest" switch: not with Save.
  const choose = (storeId: string) => {
    if (storeId !== current.id) attempt(() => store.setItemStore(item.id, storeId));
    setPicking(false);
  };
  const create = (storeName: string): string | null => {
    const persisted = attempt(() => store.addStore(storeName, { itemId: item.id }));
    if (persisted === null) return SAVE_FAILED;
    setPicking(false);
    return null;
  };

  return (
    <>
      {picking ? (
        <StorePicker
          stores={stores}
          currentId={current.id}
          onChoose={choose}
          onCreate={create}
          onCancel={() => setPicking(false)}
        />
      ) : null}
      <form
        hidden={picking}
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <TextField
          label="Name"
          value={name}
          error={error}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
          onChange={(event) => setName(event.target.value)}
        />
        <StoreRow name={current.name} onOpen={() => setPicking(true)} buttonRef={rowRef} />
        <p className="text-muted">{historyText(target.rank)}</p>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p id="dont-suggest-label" className="font-medium">
              Don&rsquo;t suggest on the grid
            </p>
            <p className="text-sm text-muted">Takes effect the next time you open Add.</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={item.dontSuggest}
            aria-labelledby="dont-suggest-label"
            onClick={() => attempt(() => store.setDontSuggest(item.id, !item.dontSuggest))}
            className={`inline-flex min-h-12 min-w-14 shrink-0 items-center rounded-full border px-1 ${
              item.dontSuggest
                ? "justify-end border-accent bg-accent"
                : "justify-start border-border bg-surface"
            }`}
          >
            <span
              className={`size-8 rounded-full ${item.dontSuggest ? "bg-accent-contrast" : "bg-muted"}`}
            />
          </button>
        </div>
        <p aria-live="polite" className="min-h-[1.5em] text-danger">
          {failed ? "Could not save. Try again." : ""}
        </p>
        <Button type="submit">Save</Button>
      </form>
    </>
  );
}

/** `target` is the item to show; null keeps the sheet closed. */
export function ItemDetailSheet({
  target,
  onClose,
  onDone,
}: {
  target: DetailTarget | null;
  onClose: () => void;
  onDone: (message: string, persisted: Promise<void>) => void;
}) {
  const backRef: BackRef = useRef(null);
  return (
    <Sheet
      open={target !== null}
      onClose={onClose}
      title="Item details"
      onBack={() => backRef.current?.() ?? false}
    >
      {target === null ? null : (
        <Details
          key={target.itemId}
          target={target}
          onClose={onClose}
          onDone={onDone}
          backRef={backRef}
        />
      )}
    </Sheet>
  );
}
