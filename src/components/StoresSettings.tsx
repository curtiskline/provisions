// Settings → Stores: the stores the household has; add one, rename one, remove one. The default
// store can be renamed but never removed.
import { type FormEvent, useState } from "react";
import type { LiveStore } from "../../shared/stores.ts";
import { useLiveStores, useStore } from "../app-context.tsx";
import { Button } from "../ui/Button.tsx";
import { TextField } from "../ui/TextField.tsx";
import { checkStoreName } from "./storeForms.ts";

const FAILED = "Couldn't save that. Try again.";

function RenameForm({
  entry,
  stores,
  onDone,
}: {
  entry: LiveStore;
  stores: readonly LiveStore[];
  onDone: () => void;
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
      return setError(FAILED);
    }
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

export function StoresSettings({ onBack }: { onBack: () => void }) {
  const store = useStore();
  const stores = useLiveStores();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const defaultName = (stores[0] as LiveStore).name;

  const add = (event: FormEvent) => {
    event.preventDefault();
    const checked = checkStoreName(name, stores);
    if (!checked.ok) return setError(checked.error);
    try {
      store.addStore(checked.name);
    } catch {
      return setError(FAILED);
    }
    setName("");
    setError(null);
  };

  const remove = (entry: LiveStore) => {
    setFailed(false);
    try {
      store.removeStore(entry.id);
    } catch {
      return setFailed(true);
    }
    setRemoving(null);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <Button variant="quiet" className="-ml-2" onClick={onBack}>
          Back
        </Button>
        <h3 className="font-semibold">Stores</h3>
      </div>
      <ul className="flex flex-col gap-2">
        {stores.map((entry, index) => (
          <li key={entry.id}>
            {renaming === entry.id ? (
              <RenameForm entry={entry} stores={stores} onDone={() => setRenaming(null)} />
            ) : removing === entry.id ? (
              <div role="alert" className="flex flex-col gap-3 rounded-xl border border-danger p-3">
                <p className="break-words">
                  Remove {entry.name}? Its items move to {defaultName}.
                </p>
                <div className="flex gap-2">
                  <Button variant="secondary" className="flex-1" onClick={() => setRemoving(null)}>
                    Cancel
                  </Button>
                  <Button variant="danger" className="flex-1" onClick={() => remove(entry)}>
                    Remove
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-xl border border-border p-3">
                <div className="min-w-0 flex-1">
                  <p className="break-words">{entry.name}</p>
                  {index === 0 ? <p className="text-sm text-muted">Default</p> : null}
                </div>
                <Button
                  variant="secondary"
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
                    variant="secondary"
                    aria-label={`Remove ${entry.name}`}
                    onClick={() => {
                      setRenaming(null);
                      setRemoving(entry.id);
                    }}
                  >
                    Remove
                  </Button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {failed ? (
        <p role="alert" className="text-danger">
          {FAILED}
        </p>
      ) : null}
      <form onSubmit={add} className="flex flex-col gap-2">
        <TextField
          label="Add a store"
          value={name}
          error={error}
          autoComplete="off"
          enterKeyHint="done"
          onChange={(event) => setName(event.target.value)}
        />
        <Button type="submit">Add store</Button>
      </form>
    </div>
  );
}
