// Pasted ingredients, one row per line, for the person to check before anything is added.
import { useMemo, useState } from "react";
import { validateLengths } from "../../shared/normalize.ts";
import { parseEntry } from "../../shared/parse-entry.ts";
import { useLiveStores, useStore } from "../app-context.tsx";
import { Button } from "../ui/Button.tsx";
import { Sheet } from "../ui/Sheet.tsx";

export const MAX_PASTE_LINES = 100;

// What a recipe puts in front of a line: bullets, "1." or "2)" numbering, checkbox marks.
const LEADING_MARKS =
  /^(?:\s*(?:[-*\u2022\u00b7\u25aa\u25e6\u2023\u2013\u2014]\s+|\d+[.)]\s+|\[[ xX]?\]\s*|[\u2610\u2611\u2612\u2713\u2714\u25a1\u25a0]\s*))+/u;

/** Strip list marks and collapse spaces. May return "". */
export function cleanPasteLine(line: string): string {
  return line.replace(LEADING_MARKS, "").replace(/\s+/g, " ").trim();
}

export interface PasteRow {
  /** Match key: what merges duplicates. */
  key: string;
  /** The cleaned line it came from (what a new item is typed from). */
  text: string;
  name: string;
  /** Distinct notes, in order (a merged line can carry several). */
  notes: string[];
  /** The existing item, when one matches. */
  itemId: string | undefined;
  onList: boolean;
  /** Why this line cannot be added, or null. */
  problem: string | null;
}

export interface PasteParse {
  rows: PasteRow[];
  /** More than the cap was pasted. */
  truncated: boolean;
}

/** One row per non-empty line. Pure: the store's lookups come in as arguments. */
export function parsePaste(
  text: string,
  keyOwner: (key: string) => string | undefined,
  onList: (itemId: string) => boolean,
): PasteParse {
  const lines = text
    .split(/\r\n|\r|\n/)
    .map(cleanPasteLine)
    .filter((line) => line !== "");
  const rows: PasteRow[] = [];
  const byKey = new Map<string, PasteRow>();
  for (const line of lines.slice(0, MAX_PASTE_LINES)) {
    const parsed = parseEntry(line, (key) => keyOwner(key) !== undefined);
    if (parsed === null) {
      rows.push({
        key: `line:${rows.length}`,
        text: line,
        name: line,
        notes: [],
        itemId: undefined,
        onList: false,
        problem: "Nothing to add",
      });
      continue;
    }
    const existing = byKey.get(parsed.key);
    if (existing !== undefined) {
      if (parsed.note !== "" && !existing.notes.includes(parsed.note)) {
        existing.notes.push(parsed.note);
      }
      continue;
    }
    const lengths = validateLengths(parsed.name, parsed.note);
    const itemId = keyOwner(parsed.key);
    const row: PasteRow = {
      key: parsed.key,
      text: line,
      name: parsed.name,
      notes: parsed.note === "" ? [] : [parsed.note],
      itemId,
      onList: itemId !== undefined && onList(itemId),
      problem: lengths.ok
        ? null
        : lengths.field === "name"
          ? `Name is too long (most ${lengths.max} characters)`
          : `Note is too long (most ${lengths.max} characters)`,
    };
    byKey.set(parsed.key, row);
    rows.push(row);
  }
  return { rows, truncated: lines.length > MAX_PASTE_LINES };
}

function Review({
  text,
  storeId,
  onClose,
  onAdded,
}: {
  text: string;
  storeId: string | undefined;
  onClose: () => void;
  onAdded: (itemIds: string[], persisted: Promise<void>) => void;
}) {
  const store = useStore();
  const stores = useLiveStores();
  const storeName = storeId === undefined ? undefined : stores.find((s) => s.id === storeId)?.name;
  const parsed = useMemo(() => {
    const keys = store.getView().store;
    const open = new Set<string>();
    for (const line of store.getList()) if (line.kind === "open") open.add(line.itemId);
    return parsePaste(
      text,
      (key) => keys.getKeyOwner(key),
      (itemId) => open.has(itemId),
    );
  }, [store, text]);
  const [ticked, setTicked] = useState(
    () =>
      new Set(parsed.rows.filter((row) => row.problem === null && !row.onList).map((r) => r.key)),
  );
  const [failed, setFailed] = useState(false);

  const chosen = parsed.rows.filter((row) => ticked.has(row.key) && row.problem === null);
  const toggle = (key: string) =>
    setTicked((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const confirm = () => {
    try {
      // One transaction: each line is its own operation, and they land together or not at all.
      const ids = store.transaction(() => {
        const added: string[] = [];
        for (const row of chosen) {
          if (row.itemId !== undefined) {
            store.addItem(row.itemId, { note: row.notes.join("; ") });
            added.push(row.itemId);
            continue;
          }
          const result = store.addText(row.text, storeId === undefined ? {} : { storeId });
          if (result.kind !== "added") throw new Error("not added");
          added.push(result.itemId);
          // A merged line can carry more notes than the text it was typed from.
          const rest = row.notes.slice(result.note === "" ? 0 : 1).join("; ");
          if (rest !== "") store.addItem(result.itemId, { note: rest });
        }
        return added;
      });
      onAdded(ids, store.whenPersisted());
    } catch {
      setFailed(true);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted">Untick anything you do not want. Nothing is added yet.</p>
      {storeName !== undefined && parsed.rows.some((row) => row.itemId === undefined) ? (
        <p className="text-muted">New items go to {storeName}.</p>
      ) : null}
      {parsed.truncated ? (
        <p className="text-muted">Only the first {MAX_PASTE_LINES} lines are shown.</p>
      ) : null}
      <ul>
        {parsed.rows.map((row) => (
          <li key={row.key} className="border-b border-border">
            <label className="flex min-h-14 items-center gap-3 py-2">
              <input
                type="checkbox"
                checked={ticked.has(row.key) && row.problem === null}
                disabled={row.problem !== null}
                onChange={() => toggle(row.key)}
                className="size-6 shrink-0 accent-accent"
              />
              <span className="min-w-0 flex-1 break-words">
                <span className="block">{row.name}</span>
                {row.notes.length > 0 ? (
                  <span className="block text-sm text-muted">Note: {row.notes.join("; ")}</span>
                ) : null}
                {row.onList ? <span className="block text-sm text-accent">On the list</span> : null}
                {row.problem === null ? null : (
                  <span className="block text-sm text-danger">{row.problem}</span>
                )}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p aria-live="polite" className="min-h-[1.5em] text-danger">
        {failed ? "Could not add these. Try again." : ""}
      </p>
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" onClick={onClose}>
          Cancel
        </Button>
        <Button className="flex-[2]" disabled={chosen.length === 0} onClick={confirm}>
          {chosen.length === 1 ? "Add 1 item" : `Add ${chosen.length} items`}
        </Button>
      </div>
    </div>
  );
}

/** `text` is the pasted text; null keeps the sheet closed. */
export function PasteReviewSheet({
  text,
  storeId,
  onClose,
  onAdded,
}: {
  text: string | null;
  /** The store new items go to; left out for the default store. Known items keep their own. */
  storeId?: string | undefined;
  onClose: () => void;
  /** The IDs of the items that were added, once confirmed, and when they are on disk. */
  onAdded: (itemIds: string[], persisted: Promise<void>) => void;
}) {
  return (
    <Sheet open={text !== null} onClose={onClose} title="Review pasted items">
      {text === null ? null : (
        <Review text={text} storeId={storeId} onClose={onClose} onAdded={onAdded} />
      )}
    </Sheet>
  );
}
