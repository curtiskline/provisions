// The Add screen: the household's regulars in fixed positions, search, pasted ingredients and item
// details. The grid order is fixed when the screen opens, so a tile is always where the thumb left it.
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseEntry } from "../../shared/parse-entry.ts";
import { DEFAULT_STORE_ID, type LiveStore } from "../../shared/stores.ts";
import type { GridEntry, OpenLine, SearchResult } from "../../shared/views.ts";
import {
  useEngineSnapshot,
  useLiveStores,
  useServices,
  useStore,
  useStoreSnapshot,
} from "../app-context.tsx";
import { ItemDetailSheet } from "../components/ItemDetailSheet.tsx";
import { ItemGrid } from "../components/ItemGrid.tsx";
import { PasteReviewSheet } from "../components/PasteReviewSheet.tsx";
import { SearchBox, SearchResults } from "../components/SearchBox.tsx";
import { StatusChip } from "../components/StatusChip.tsx";
import { StorePicker } from "../components/StorePicker.tsx";
import { SAVE_FAILED } from "../components/storeForms.ts";
import { useTapGuard } from "../components/tapGuard.ts";
import { goBack } from "../router.tsx";
import { Button } from "../ui/Button.tsx";
import { BackIcon } from "../ui/icons.tsx";
import { Screen } from "../ui/Screen.tsx";
import { Sheet } from "../ui/Sheet.tsx";

/** A tile that became selected from somewhere else this recently treats a tap as an add. */
export const OTHER_PHONE_WINDOW_MS = 1000;
const NOTICE_MS = 3000;

interface Notice {
  text: string;
  problem: boolean;
}

const noop = () => undefined;
const typedText = (query: string) => query.replace(/\s+/g, " ").trim();

export function AddScreen() {
  const store = useStore();
  const { now } = useServices();
  const snapshot = useStoreSnapshot();
  const initialised = snapshot.initialised;
  // A list nobody has set up yet has no items to wait for: typing works and adds are kept here.
  // A phone that has synced before is not in that case (see data/status.ts).
  const notSetUp = useEngineSnapshot().problemReason === "empty" && !initialised;

  // ---- the frozen grid order: set once, when the data is first here
  const frozenOrder = useRef<string[] | null>(null);
  // dataVersion changes when rows, the queue or the marks do; the memo reads them from the store.
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot.dataVersion is the trigger
  const [lines, entries] = useMemo(() => {
    const open = new Map<string, OpenLine>();
    for (const line of store.getList()) if (line.kind === "open") open.set(line.itemId, line);
    if (!initialised) return [open, [] as GridEntry[]] as const;
    if (frozenOrder.current === null) {
      frozenOrder.current = store.getGrid().map((entry) => entry.item.id);
    }
    return [open, store.getGrid(frozenOrder.current)] as const;
  }, [store, initialised, snapshot.dataVersion]);

  // ---- when each tile became selected, and whether this screen did it
  const selectedSince = useRef(new Map<string, { since: number; own: boolean }>());
  // ...and when one that was selected stopped being, without this screen's say-so
  const clearedAt = useRef(new Map<string, number>());
  const seeded = useRef(false);
  useEffect(() => {
    if (!initialised) return;
    const known = selectedSince.current;
    const current = new Set<string>();
    for (const entry of entries) {
      if (!entry.selected) continue;
      current.add(entry.item.id);
      // Already selected when the screen opened: not recent.
      if (!known.has(entry.item.id)) {
        known.set(entry.item.id, {
          since: seeded.current ? now() : Number.NEGATIVE_INFINITY,
          own: false,
        });
      }
    }
    for (const id of [...known.keys()]) {
      if (current.has(id)) continue;
      // Still known here but no longer selected: removed or checked off elsewhere (this screen's own
      // removals forget the tile first).
      known.delete(id);
      clearedAt.current.set(id, now());
    }
    for (const id of current) clearedAt.current.delete(id);
    seeded.current = true;
  }, [entries, initialised, now]);
  const markOwn = useCallback(
    (itemId: string) => selectedSince.current.set(itemId, { since: now(), own: true }),
    [now],
  );

  // After the screen's own action replaced what is under the finger, a quick second tap is ignored.
  const guard = useTapGuard(now);

  // ---- messages
  const [notice, setNotice] = useState<Notice>({ text: "", problem: false });
  const noticeTimer = useRef<number | null>(null);
  const say = useCallback((text: string, problem = false) => {
    setNotice({ text, problem });
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(
      () => setNotice({ text: "", problem: false }),
      NOTICE_MS,
    );
  }, []);
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );
  const failure = useCallback(() => say("Could not save that. Try again.", true), [say]);

  // ---- search
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const typed = typedText(query);
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot.dataVersion is the trigger
  const search = useMemo(() => {
    if (typed === "") return null;
    const keys = store.getView().store;
    const parsed = parseEntry(typed, (key) => keys.getKeyOwner(key) !== undefined);
    const whole = store.search(typed);
    // "2 avocados": look for the name; the quantity goes on the line as its note.
    const note = parsed?.note ?? "";
    const results: SearchResult[] =
      note === "" || parsed === null ? whole.results : store.search(parsed.name).results;
    const exact = parsed === null ? undefined : keys.getKeyOwner(parsed.key);
    return { results, offerAddNew: whole.offerAddNew, note, exact };
  }, [store, typed, snapshot.dataVersion]);

  // ---- the store a NEW item is filed under. Back to the default store each time this screen opens
  // (the screen is gone when it is left). A known item keeps the store it has.
  const stores = useLiveStores();
  const [wantedStore, setWantedStore] = useState(DEFAULT_STORE_ID);
  const [choosingStore, setChoosingStore] = useState(false);
  // A store removed meanwhile (here or on the other phone) reads as the default.
  const newItemStore = stores.find((entry) => entry.id === wantedStore) ?? (stores[0] as LiveStore);
  // The default store is not sent: an add without a store is what a household that ignores stores
  // has always made.
  const newStoreId = newItemStore.id === DEFAULT_STORE_ID ? undefined : newItemStore.id;

  // The latest of everything the stable callbacks below need.
  const latest = useRef({ lines, entries, search, typed, newStoreId });
  latest.current = { lines, entries, search, typed, newStoreId };

  // The message waits for the change to be on disk: it never promises more than a reload keeps.
  const sayWhenSaved = useCallback(
    (message: string, persisted?: Promise<void>) => {
      if (persisted === undefined) say(message);
      else persisted.then(() => say(message), noop);
    },
    [say],
  );
  const afterAdd = useCallback(
    (message: string, persisted?: Promise<void>) => {
      guard.mark(); // the box clears and the grid replaces the results
      setQuery("");
      inputRef.current?.focus();
      sayWhenSaved(message, persisted);
    },
    [sayWhenSaved, guard.mark],
  );

  // ---- tiles
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  // The question closes itself when its line goes (the other phone removed it): forget it, or it
  // would come back the moment the item is added again.
  useEffect(() => {
    if (confirmRemove !== null && !lines.has(confirmRemove)) setConfirmRemove(null);
  }, [confirmRemove, lines]);

  // The tap decides from what the store holds now, including changes still on their way to disk:
  // the rendered lines only move once a commit has landed, and a quick second tap must see the first.
  const lineNow = useCallback(
    (itemId: string): OpenLine | undefined =>
      store
        .getList()
        .find((line): line is OpenLine => line.kind === "open" && line.itemId === itemId),
    [store],
  );

  const onTap = useCallback(
    (itemId: string, pointer = false) => {
      if (guard.blocked(pointer)) return;
      const line = lineNow(itemId);
      const since = selectedSince.current.get(itemId);
      const fromElsewhereJustNow =
        since !== undefined && !since.own && now() - since.since < OTHER_PHONE_WINDOW_MS;
      // Cleared by the other phone a moment ago: a tap meant to remove it must not add it back.
      const cleared = clearedAt.current.get(itemId);
      if (line === undefined && cleared !== undefined && now() - cleared < OTHER_PHONE_WINDOW_MS) {
        return;
      }
      try {
        if (line === undefined || fromElsewhereJustNow) {
          store.addItem(itemId);
          markOwn(itemId);
        } else if (line.note !== "" || line.urgent) {
          setConfirmRemove(itemId);
        } else {
          store.removeLine(line);
          selectedSince.current.delete(itemId);
        }
      } catch {
        failure();
      }
    },
    [store, now, markOwn, failure, guard.blocked, lineNow],
  );

  const removeConfirmed = () => {
    const itemId = confirmRemove;
    setConfirmRemove(null);
    const line = itemId === null ? undefined : lineNow(itemId);
    if (itemId === null || line === undefined) return;
    try {
      store.removeLine(line);
      selectedSince.current.delete(itemId);
    } catch {
      failure();
    }
  };

  // ---- details
  const [detail, setDetail] = useState<{ itemId: string; rank: SearchResult["rank"] } | null>(null);
  const openDetails = useCallback((itemId: string) => {
    const { entries: shown, search: found } = latest.current;
    const entry =
      shown.find((candidate) => candidate.item.id === itemId) ??
      found?.results.find((candidate) => candidate.item.id === itemId);
    setDetail({
      itemId,
      rank: entry?.rank ?? { windowDays: 0, lastDate: null, allTimeDays: 0 },
    });
  }, []);

  // ---- search actions
  const chooseResult = useCallback(
    (itemId: string, pointer = false) => {
      if (guard.blocked(pointer)) return;
      const { lines: onList, search: found } = latest.current;
      const name = found?.results.find((r) => r.item.id === itemId)?.item.name ?? "item";
      const note = found?.note ?? "";
      try {
        if (onList.has(itemId) && note === "") {
          afterAdd(`${name} is already on the list`);
          return;
        }
        // A second add carrying the note: the list view joins distinct notes with "; ", and unlike
        // an edit it does not overwrite a note the other phone is changing.
        const added = store.addItem(itemId, { note });
        markOwn(itemId);
        afterAdd(`Added ${name}`, added.persisted);
      } catch {
        failure();
      }
    },
    [store, markOwn, afterAdd, failure, guard.blocked],
  );

  const addNew = useCallback(
    (pointer = false) => {
      if (guard.blocked(pointer)) return;
      const text = latest.current.typed;
      try {
        const result = store.addText(text, {
          ...(latest.current.newStoreId === undefined
            ? {}
            : { storeId: latest.current.newStoreId }),
        });
        if (result.kind === "empty") return;
        if (result.kind === "invalid") {
          say(
            result.field === "name"
              ? `That name is too long (most ${result.max} characters).`
              : `That note is too long (most ${result.max} characters).`,
            true,
          );
          return;
        }
        markOwn(result.itemId);
        afterAdd(`Added ${result.name}`, result.persisted);
      } catch {
        failure();
      }
    },
    [store, markOwn, afterAdd, say, failure, guard.blocked],
  );

  const onEnter = () => {
    const found = latest.current.search;
    if (found === null) return;
    // The exact match if there is one, else the first result shown ("hu" then Enter adds Hummus),
    // and only with no results at all the typed text as a new item.
    const first = found.results[0];
    if (found.exact !== undefined) chooseResult(found.exact);
    else if (first !== undefined) chooseResult(first.item.id);
    else if (found.offerAddNew) addNew();
  };

  // ---- paste
  const [pasted, setPasted] = useState<string | null>(null);

  const listCount = lines.size;
  const showGrid = typed === "";

  let body: ReactNode;
  if (!initialised && !notSetUp) {
    body = <p className="py-8 text-center text-muted">Loading your items&hellip;</p>;
  } else if (!showGrid && search !== null) {
    body = (
      <SearchResults
        results={search.results}
        typed={typed}
        offerAddNew={search.offerAddNew}
        note={search.note}
        onChoose={chooseResult}
        onAddNew={addNew}
        onDetails={openDetails}
        newItemStore={
          search.exact === undefined ? (
            <button
              type="button"
              aria-label={`Store: ${newItemStore.name}`}
              onClick={() => setChoosingStore(true)}
              className="inline-flex min-h-12 max-w-full items-center gap-1 rounded-xl px-3 text-left text-sm"
            >
              <span className="text-muted">Store:</span>
              <span dir="auto" className="min-w-0 break-words font-medium text-accent">
                {newItemStore.name}
              </span>
            </button>
          ) : undefined
        }
      />
    );
  } else if (entries.length === 0) {
    body = (
      <p className="py-8 text-center text-muted">
        Type an item to add it. Your regulars will appear here as you shop.
      </p>
    );
  } else {
    body = <ItemGrid entries={entries} lines={lines} onTap={onTap} onDetails={openDetails} />;
  }

  const confirmLine = confirmRemove === null ? undefined : lines.get(confirmRemove);
  const confirmDetails =
    confirmLine === undefined
      ? ""
      : [confirmLine.note, confirmLine.urgent ? "urgent" : ""].filter((p) => p !== "").join(", ");

  return (
    <Screen
      header={
        <>
          <button
            type="button"
            aria-label="Back to the list"
            onClick={goBack}
            className="-ml-2 inline-flex min-h-12 min-w-12 shrink-0 items-center justify-center gap-1 rounded-xl pr-2 pl-1 text-accent"
          >
            <BackIcon />
            <span className="font-medium">List</span>
          </button>
          {/* The back control and the heading keep their size; the count and the status chip share
              what is left and wrap onto a second line when a long chip leaves no room for both. */}
          <h1 className="shrink-0 text-xl font-semibold">Add</h1>
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-2 py-1">
            <p className="text-sm whitespace-nowrap text-muted">{listCount} on the list</p>
            <StatusChip />
          </div>
        </>
      }
      bottomBar={
        <div className="relative">
          {/* A floating line over the bottom of the body, so it costs the grid no room. Always in
              the page, so a screen reader announces what appears in it. */}
          <p
            role="status"
            aria-live="polite"
            className={
              notice.text === ""
                ? ""
                : `pointer-events-none absolute right-0 bottom-full left-0 mb-2 rounded-xl border px-3 py-2 text-center text-sm shadow-sheet ${
                    notice.problem
                      ? "border-danger bg-surface text-danger"
                      : "border-border bg-surface text-text"
                  }`
            }
          >
            {notice.text}
          </p>
          <SearchBox
            value={query}
            onChange={setQuery}
            onEnter={onEnter}
            onPasteLines={setPasted}
            inputRef={inputRef}
          />
        </div>
      }
    >
      {body}

      <Sheet
        open={confirmLine !== undefined}
        onClose={() => setConfirmRemove(null)}
        title="Remove from the list?"
      >
        {confirmLine === undefined ? null : (
          <div className="flex flex-col gap-4">
            <p className="break-words">
              Remove {confirmLine.name}
              {confirmDetails === "" ? "" : ` (${confirmDetails})`} from the list?
            </p>
            <div className="flex gap-2">
              <Button variant="secondary" className="flex-1" onClick={() => setConfirmRemove(null)}>
                Keep it
              </Button>
              <Button variant="danger" className="flex-1" onClick={removeConfirmed}>
                Remove
              </Button>
            </div>
          </div>
        )}
      </Sheet>

      <Sheet open={choosingStore} onClose={() => setChoosingStore(false)} title="Choose a store">
        <StorePicker
          heading={false}
          stores={stores}
          currentId={newItemStore.id}
          onChoose={(storeId) => {
            setWantedStore(storeId);
            setChoosingStore(false);
          }}
          onCreate={(name) => {
            try {
              setWantedStore(store.addStore(name).storeId);
            } catch {
              return SAVE_FAILED;
            }
            setChoosingStore(false);
            return null;
          }}
          onCancel={() => setChoosingStore(false)}
        />
      </Sheet>

      <ItemDetailSheet
        target={detail}
        onClose={() => setDetail(null)}
        onDone={(message, persisted) => {
          setDetail(null);
          sayWhenSaved(message, persisted);
        }}
      />

      <PasteReviewSheet
        text={pasted}
        storeId={newStoreId}
        onClose={() => setPasted(null)}
        onAdded={(itemIds, persisted) => {
          for (const itemId of itemIds) markOwn(itemId);
          guard.mark();
          setPasted(null);
          sayWhenSaved(
            itemIds.length === 1 ? "Added 1 item" : `Added ${itemIds.length} items`,
            persisted,
          );
        }}
      />
    </Screen>
  );
}
