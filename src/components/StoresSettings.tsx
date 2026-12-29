// Settings → Stores: the stores the household has; add one, rename one, remove one. The default
// store can be renamed but never removed.
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import type { LiveStore } from "../../shared/stores.ts";
import { useLiveStores, useStore } from "../app-context.tsx";
import { Button } from "../ui/Button.tsx";
import { TextField } from "../ui/TextField.tsx";
import { type BackRef, useInnerBack } from "./StorePicker.tsx";
import { checkStoreName, SAVE_FAILED } from "./storeForms.ts";

function RenameForm({
  entry,
  stores,
  onDone,
  onRenamed,
}: {
  entry: LiveStore;
  stores: readonly LiveStore[];
  onDone: () => void;
  onRenamed: (name: string) => void;
}) {
  const store = useStore();
  const [name, setName] = useState(entry.name);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const checked = checkStoreName(name, stores, entry.id);
    if (!checked.ok) return setError(checked.error);
    // The same name again (cleaned) changes nothing, so nothing is queued.
    if (checked.name === entry.name) return onDone();
    try {
      store.renameStore(entry.id, checked.name);
    } catch {
      return setError(SAVE_FAILED);
    }
    onRenamed(checked.name);
    onDone();
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-2 rounded-xl border border-border p-3">
      <TextField
        label={`New name for ${entry.name}`}
        value={name}
        error={error}
        autoComplete="off"
        enterKeyHint="done"
        autoFocus
        onChange={(event) => setName(event.target.value)}
      />
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" className="flex-[2]">
          Save
        </Button>
      </div>
    </form>
  );
}

const bdi = (text: string) => <bdi>{text}</bdi>;

export function StoresSettings({ onBack, backRef }: { onBack: () => void; backRef: BackRef }) {
  const store = useStore();
  const stores = useLiveStores();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [said, setSaid] = useState<ReactNode>("");
  // Where focus goes after the next render (a control that has just come back, or the add field).
  const [focus, setFocus] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const defaultName = (stores[0] as LiveStore).name;

  useEffect(() => {
    heading.current?.focus();
  }, []);
  useEffect(() => {
    if (focus === null) return;
    root.current?.querySelector<HTMLElement>(`[data-focus="${focus}"]`)?.focus();
    setFocus(null);
  }, [focus]);

  // Back and Escape cancel an open rename or confirmation first, then leave the Stores view.
  useInnerBack(backRef, () => {
    if (renaming !== null) {
      setFocus(`rename:${renaming}`);
      setRenaming(null);
      return true;
    }
    if (removing !== null) {
      setFocus(`remove:${removing}`);
      setRemoving(null);
      return true;
    }
    return false;
  });

  const add = (event: FormEvent) => {
    event.preventDefault();
    const checked = checkStoreName(typed, stores);
    if (!checked.ok) return setError(checked.error);
    try {
      store.addStore(checked.name);
    } catch {
      return setError(SAVE_FAILED);
    }
    setTyped("");
    setError(null);
    setSaid(<>Added {bdi(checked.name)}.</>);
  };

  const remove = (entry: LiveStore) => {
    setRemoveError(null);
    try {
      store.removeStore(entry.id);
    } catch {
      return setRemoveError(SAVE_FAILED);
    }
    setRemoving(null);
    setSaid(<>Removed {bdi(entry.name)}.</>);
    setFocus("add");
  };

  return (
    <div ref={root} className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <Button variant="quiet" className="-ml-2" onClick={onBack}>
          Back
        </Button>
        <h3 ref={heading} tabIndex={-1} className="font-semibold">
          Stores
        </h3>
      </div>
      <ul className="flex flex-col gap-2">
        {stores.map((entry, index) => (
          <li key={entry.id}>
            {renaming === entry.id ? (
              <RenameForm
                entry={entry}
                stores={stores}
                onDone={() => {
                  setFocus(`rename:${entry.id}`);
                  setRenaming(null);
                }}
                onRenamed={(renamed) => setSaid(<>Renamed to {bdi(renamed)}.</>)}
              />
            ) : removing === entry.id ? (
              <div role="alert" className="flex flex-col gap-3 rounded-xl border border-danger p-3">
                <p className="break-words">
                  Remove {bdi(entry.name)}? Its items move to {bdi(defaultName)}.
                </p>
                <p aria-live="polite" className="min-h-[1.5em] text-danger">
                  {removeError ?? ""}
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    className="flex-1"
                    autoFocus
                    onClick={() => {
                      setFocus(`remove:${entry.id}`);
                      setRemoving(null);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button variant="danger" className="flex-1" onClick={() => remove(entry)}>
                    Remove
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3 rounded-xl border border-border p-3">
                <div className="min-w-0">
                  <p dir="auto" className="break-words">
                    {entry.name}
                  </p>
                  {index === 0 ? <p className="text-sm text-muted">Default</p> : null}
                </div>
                <div className="flex gap-6">
                  <Button
                    variant="secondary"
                    data-focus={`rename:${entry.id}`}
                    aria-label={`Rename ${entry.name}`}
                    onClick={() => {
                      setRemoving(null);
                      setRenaming(entry.id);
                    }}
                  >
                    Rename
                  </Button>
                  {index === 0 ? null : (
                    <Button
                      variant="quietDanger"
                      data-focus={`remove:${entry.id}`}
                      aria-label={`Remove ${entry.name}`}
                      onClick={() => {
                        setRemoveError(null);
                        setRenaming(null);
                        setRemoving(entry.id);
                      }}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      <p role="status" aria-live="polite" className="min-h-[1.5em] text-sm text-muted">
        {said}
      </p>
      <form onSubmit={add} className="flex flex-col gap-2">
        <TextField
          label="Add a store"
          data-focus="add"
          value={typed}
          error={error}
          autoComplete="off"
          enterKeyHint="done"
          onChange={(event) => setTyped(event.target.value)}
        />
        <Button type="submit">Add store</Button>
      </form>
    </div>
  );
}
