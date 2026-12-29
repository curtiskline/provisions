// The search box pinned at the bottom of Add, and the result rows that replace the grid while
// something is typed.
import { type ClipboardEvent, memo, type ReactNode, type RefObject } from "react";
import type { SearchResult } from "../../shared/views.ts";
import { CheckIcon, PlusIcon } from "../ui/icons.tsx";
import { isPointerClick } from "./tapGuard.ts";

export function SearchBox({
  value,
  onChange,
  onEnter,
  onPasteLines,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  onEnter: () => void;
  /** Called with pasted text that has more than one line (the box does not take it). */
  onPasteLines: (text: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text").trim();
    if (!/[\r\n]/.test(pasted)) return;
    event.preventDefault();
    onPasteLines(pasted);
  };
  return (
    <input
      ref={inputRef}
      type="search"
      aria-label="Search or add an item"
      placeholder="Search or add an item"
      value={value}
      enterKeyHint="done"
      autoCapitalize="none"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      onChange={(event) => onChange(event.target.value)}
      onPaste={onPaste}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onEnter();
        }
      }}
      className="min-h-12 w-full rounded-xl border border-border bg-surface px-3 text-text placeholder:text-muted"
    />
  );
}

const ROW =
  "flex min-h-14 min-w-0 flex-1 touch-manipulation items-center gap-2 rounded-xl px-3 py-2 text-left break-words";

interface RowProps {
  itemId: string;
  name: string;
  selected: boolean;
  /** The quantity typed with the name, to go on the line. */
  note: string;
  onChoose: (itemId: string, pointer: boolean) => void;
  onDetails: (itemId: string) => void;
}

const ResultRow = memo(function ResultRow({
  itemId,
  name,
  selected,
  note,
  onChoose,
  onDetails,
}: RowProps) {
  return (
    <li className="flex items-stretch border-b border-border">
      <button
        type="button"
        aria-pressed={selected}
        onClick={(event) => onChoose(itemId, isPointerClick(event))}
        className={ROW}
      >
        <span className="min-w-0 flex-1">
          <span className="block">{name}</span>
          {selected ? (
            <span className="flex items-center gap-1 text-sm text-accent">
              <CheckIcon width={16} height={16} />
              On the list
            </span>
          ) : null}
          {note === "" ? null : <span className="block text-sm text-muted">Note: {note}</span>}
        </span>
      </button>
      <button
        type="button"
        aria-label={`Details for ${name}`}
        onClick={() => onDetails(itemId)}
        className="inline-flex min-h-14 min-w-14 shrink-0 items-center justify-center px-2 text-sm font-medium text-accent"
      >
        Details
      </button>
    </li>
  );
});

export function SearchResults({
  results,
  typed,
  offerAddNew,
  note,
  onChoose,
  onAddNew,
  onDetails,
  newItemStore,
}: {
  results: readonly SearchResult[];
  /** The text as typed (trimmed), for the Add row. */
  typed: string;
  offerAddNew: boolean;
  note: string;
  onChoose: (itemId: string, pointer: boolean) => void;
  onAddNew: (pointer: boolean) => void;
  onDetails: (itemId: string) => void;
  /** Under the Add row, for a name that is new: where it will be bought. */
  newItemStore?: ReactNode;
}) {
  return (
    // Tapping a row must not take focus from the box: the keyboard stays up for the next item.
    <ul onMouseDown={(event) => event.preventDefault()}>
      {results.map((result) => (
        <ResultRow
          key={result.item.id}
          itemId={result.item.id}
          name={result.item.name}
          selected={result.selected}
          note={note}
          onChoose={onChoose}
          onDetails={onDetails}
        />
      ))}
      {offerAddNew ? (
        <li className="flex items-stretch border-b border-border">
          <button
            type="button"
            onClick={(event) => onAddNew(isPointerClick(event))}
            className={`${ROW} font-semibold text-accent`}
          >
            <PlusIcon width={20} height={20} className="shrink-0" />
            <span className="min-w-0">Add &ldquo;{typed}&rdquo;</span>
          </button>
        </li>
      ) : null}
      {offerAddNew && newItemStore !== undefined ? <li className="py-1">{newItemStore}</li> : null}
      {results.length === 0 && !offerAddNew ? (
        <li className="px-3 py-4 text-muted">Nothing to add.</li>
      ) : null}
    </ul>
  );
}
