// The grid of regulars: three columns of tiles in fixed positions. A tap adds or removes, a long
// press (or the Details button, or the context-menu key) opens the item's details.
import { memo, type PointerEvent, useCallback, useEffect, useRef } from "react";
import type { GridEntry, OpenLine } from "../../shared/views.ts";
import { CheckIcon } from "../ui/icons.tsx";
import { isPointerClick } from "./tapGuard.ts";

/** How long a finger rests on a tile before it counts as a long press. */
export const LONG_PRESS_MS = 500;
/** How far a finger may drift before the press is given up (it is a scroll, not a press). */
const MOVE_TOLERANCE_PX = 10;

export interface TileProps {
  itemId: string;
  name: string;
  selected: boolean;
  /** Small text under the name: the line's note and urgent flag. */
  sub: string;
  /** `pointer`: a finger or mouse tapped (not a keyboard activation). */
  onTap: (itemId: string, pointer: boolean) => void;
  onDetails: (itemId: string) => void;
}

/**
 * The name, with the check mark glued to its first word so the mark never sits alone on a line.
 * The first span's text is always exactly the name.
 */
function NameText({ name, selected }: { name: string; selected: boolean }) {
  // Type styles go on the spans: the app's `button { font: inherit }` would undo them on the button.
  const type = "max-w-full text-[0.95rem] leading-tight";
  if (!selected) return <span className={type}>{name}</span>;
  const space = name.indexOf(" ");
  const first = space === -1 ? name : name.slice(0, space);
  const rest = space === -1 ? "" : name.slice(space);
  const check = <CheckIcon width={16} height={16} className="mr-1 inline-block align-[-0.2em]" />;
  return (
    <span className={`${type} font-semibold`}>
      {first.length <= 10 ? (
        <span className="whitespace-nowrap">
          {check}
          {first}
        </span>
      ) : (
        <>
          {check}
          {first}
        </>
      )}
      {rest}
    </span>
  );
}

/** Primitive props only, so a tap re-renders just the tiles whose own state changed. */
export const Tile = memo(function Tile({
  itemId,
  name,
  selected,
  sub,
  onTap,
  onDetails,
}: TileProps) {
  const timer = useRef<number | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const pressed = useRef(false);

  const cancel = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    origin.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
    pressed.current = false;
    origin.current = { x: event.clientX, y: event.clientY };
    timer.current = window.setTimeout(() => {
      timer.current = null;
      pressed.current = true;
      onDetails(itemId);
    }, LONG_PRESS_MS);
  };
  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const start = origin.current;
    if (start === null) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_TOLERANCE_PX) cancel();
  };

  return (
    <div className="relative flex min-w-0 flex-1">
      <button
        type="button"
        aria-pressed={selected}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={cancel}
        onPointerCancel={cancel}
        onPointerLeave={cancel}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            onDetails(itemId);
          }
        }}
        onClick={(event) => {
          // The press that opened the details must not also add or remove.
          if (pressed.current) {
            pressed.current = false;
            event.preventDefault();
            return;
          }
          onTap(itemId, isPointerClick(event));
        }}
        className={`flex min-h-14 w-full touch-manipulation select-none flex-col items-center justify-center gap-0.5 break-words rounded-xl border px-2 py-1.5 text-center [-webkit-touch-callout:none] active:opacity-80 ${
          selected
            ? "border-accent bg-accent text-accent-contrast"
            : "border-border bg-surface text-text"
        }`}
      >
        <NameText name={name} selected={selected} />
        {sub === "" ? null : (
          <span className="max-w-full text-xs font-normal opacity-90">{sub}</span>
        )}
      </button>
      {/* Long press has no cue and no keyboard route, so every tile has a Details button that
          shows when it takes focus. */}
      <button
        type="button"
        aria-label={`Details for ${name}`}
        onClick={() => onDetails(itemId)}
        className="sr-only focus:not-sr-only focus:absolute focus:top-1 focus:right-1 focus:z-10 focus:inline-flex focus:min-h-11 focus:min-w-11 focus:items-center focus:justify-center focus:rounded-lg focus:border focus:border-border focus:bg-surface focus:px-2 focus:text-sm focus:text-text"
      >
        Details
      </button>
    </div>
  );
});

function subText(line: OpenLine | undefined): string {
  if (line === undefined) return "";
  return [line.urgent ? "Urgent" : "", line.note].filter((part) => part !== "").join(" \u00b7 ");
}

export function ItemGrid({
  entries,
  lines,
  onTap,
  onDetails,
}: {
  entries: readonly GridEntry[];
  /** The open line for each item on the list, by item ID. */
  lines: ReadonlyMap<string, OpenLine>;
  onTap: (itemId: string, pointer: boolean) => void;
  onDetails: (itemId: string) => void;
}) {
  return (
    <ul className="-my-2 grid grid-cols-3 gap-2">
      {entries.map((entry) => (
        <li key={entry.item.id} className="flex min-w-0">
          <Tile
            itemId={entry.item.id}
            name={entry.item.name}
            selected={entry.selected}
            sub={entry.selected ? subText(lines.get(entry.item.id)) : ""}
            onTap={onTap}
            onDetails={onDetails}
          />
        </li>
      ))}
    </ul>
  );
}
