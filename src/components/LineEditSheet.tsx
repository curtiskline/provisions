import { useRef, useState } from "react";
import { MAX_NAME_LENGTH, MAX_NOTE_LENGTH } from "../../shared/normalize.ts";
import { DEFAULT_STORE_ID } from "../../shared/stores.ts";
import type { OpenLine } from "../../shared/views.ts";
import { useStore } from "../app-context.tsx";
import { StoreError } from "../data/store.ts";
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

export interface LineEditSheetProps {
  /** The line being edited, exactly as the row drew it; null when closed. */
  line: OpenLine | null;
  onClose(): void;
  /** Called after a change was queued, so the list shows it at once. */
  onApplied(): void;
}

const NAME_TOO_LONG = `Keep the name to ${MAX_NAME_LENGTH} characters or fewer.`;
const NOTE_TOO_LONG = `Keep the note to ${MAX_NOTE_LENGTH} characters or fewer.`;

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

function EditForm({
  line,
  onClose,
  onApplied,
  backRef,
}: {
  line: OpenLine;
  onClose(): void;
  onApplied(): void;
  backRef: BackRef;
}) {
  const store = useStore();
  const [name, setName] = useState(line.name);
  const [note, setNote] = useState(line.note);
  const [urgent, setUrgent] = useState(line.urgent);
  const [nameError, setNameError] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [picking, setPicking] = useState(false);
  const { stores, current } = useItemStore(line.itemId);
  const rowRef = useReturnFocus<HTMLButtonElement>(picking);
  // Back and Escape close the picker first; the typed name and note stay where they were.
  useInnerBack(backRef, () => {
    if (!picking) return false;
    setPicking(false);
    return true;
  });

  const done = () => {
    onApplied();
    onClose();
  };

  const save = () => {
    setNameError(null);
    setNoteError(null);
    setFailed(false);
    const newName = collapse(name);
    const newNote = collapse(note);
    if (newName === "") return setNameError("Enter a name.");
    if (newName.length > MAX_NAME_LENGTH) return setNameError(NAME_TOO_LONG);
    if (newNote.length > MAX_NOTE_LENGTH) return setNoteError(NOTE_TOO_LONG);
    const nameChanged = newName.toLowerCase() !== line.name.toLowerCase();
    const noteChanged = newNote !== line.note;
    const urgentChanged = urgent !== line.urgent;
    if (!nameChanged && !noteChanged && !urgentChanged) return onClose();
    try {
      if (nameChanged) {
        // replaceLineItem removes the adds shown and adds the new item, taking the note and urgent
        // flag from the line it is given. So it is given this line with the typed note and urgent
        // flag in place: the new add carries them, in the same transaction. (A quantity typed in
        // the name still replaces the note, by that action's own rule.)
        // A new item keeps the store the line was in (a typo fixed on a Target line stays there).
        const result = store.transaction(() => {
          const replaced = store.replaceLineItem({ ...line, note: newNote, urgent }, newName);
          if (replaced.kind === "added" && replaced.isNew && current.id !== DEFAULT_STORE_ID) {
            store.setItemStore(replaced.itemId, current.id);
          }
          return replaced;
        });
        if (result.kind === "empty") return setNameError("Enter a name.");
        if (result.kind === "invalid") {
          return result.field === "name"
            ? setNameError(NAME_TOO_LONG)
            : setNoteError(NOTE_TOO_LONG);
        }
      } else {
        store.editLine(line, {
          ...(noteChanged ? { note: newNote } : {}),
          ...(urgentChanged ? { urgent } : {}),
        });
      }
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      setFailed(true);
      return;
    }
    done();
  };

  const remove = () => {
    setFailed(false);
    try {
      store.removeLine(line);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      setFailed(true);
      return;
    }
    done();
  };

  // Choosing is its own step: the store is set when it is picked, not when the form is saved.
  const choose = (storeId: string) => {
    setFailed(false);
    try {
      if (storeId !== current.id) store.setItemStore(line.itemId, storeId);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      setFailed(true);
    }
    onApplied();
    setPicking(false);
  };

  const create = (storeName: string): string | null => {
    try {
      store.addStore(storeName, { itemId: line.itemId });
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      return SAVE_FAILED;
    }
    onApplied();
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
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <TextField
          label="Item name"
          value={name}
          error={nameError}
          autoComplete="off"
          onChange={(event) => setName(event.target.value)}
        />
        <TextField
          label="Note"
          value={note}
          error={noteError}
          autoComplete="off"
          placeholder="2 litres, the green one..."
          onChange={(event) => setNote(event.target.value)}
        />
        <label className="flex min-h-12 items-center gap-3 font-medium">
          <input
            type="checkbox"
            checked={urgent}
            onChange={(event) => setUrgent(event.target.checked)}
            className="size-6 shrink-0 accent-accent"
          />
          Urgent
        </label>
        <StoreRow name={current.name} onOpen={() => setPicking(true)} buttonRef={rowRef} />
        {failed ? (
          <p role="alert" className="text-danger">
            Couldn't save that. Try again.
          </p>
        ) : null}
        <Button type="submit" className="mt-2">
          Save
        </Button>
        <hr className="my-3 border-border" />
        <Button variant="danger" onClick={remove}>
          Remove from list
        </Button>
      </form>
    </>
  );
}

/** Name, note, urgent and remove for one open line. */
export function LineEditSheet({ line, onClose, onApplied }: LineEditSheetProps) {
  const backRef: BackRef = useRef(null);
  return (
    <Sheet
      open={line !== null}
      onClose={onClose}
      title="Edit item"
      onBack={() => backRef.current?.() ?? false}
    >
      {line !== null ? (
        <EditForm line={line} onClose={onClose} onApplied={onApplied} backRef={backRef} />
      ) : null}
    </Sheet>
  );
}
