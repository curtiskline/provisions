import { memo } from "react";
import type { CheckedLine, ListLine, OpenLine } from "../../shared/views.ts";
import { AlertIcon, CheckIcon, EditIcon } from "../ui/icons.tsx";
import { isPointerClick } from "./tapGuard.ts";

/** What the row says to a screen reader: the name, urgency and note, then the tap's effect. */
export function lineLabel(line: ListLine): string {
  const parts = [line.name];
  if (line.urgent) parts.push("urgent");
  if (line.note !== "") parts.push(line.note);
  return `${parts.join(", ")}. ${line.kind === "open" ? "Check off" : "Checked. Un-check"}`;
}

/** The same line, as far as drawing and acting on it go. */
export function sameLine(a: ListLine, b: ListLine): boolean {
  if (
    a.kind !== b.kind ||
    a.itemId !== b.itemId ||
    a.name !== b.name ||
    a.note !== b.note ||
    a.urgent !== b.urgent ||
    a.addIds.length !== b.addIds.length ||
    a.addIds.some((id, i) => id !== b.addIds[i])
  ) {
    return false;
  }
  if (a.kind === "checked" && b.kind === "checked") {
    return JSON.stringify(a.checks) === JSON.stringify(b.checks);
  }
  return true;
}

export interface LineRowProps {
  line: ListLine;
  /** Tapped on an open row. Receives the exact line this row drew, and whether a finger did it. */
  onCheck(line: OpenLine, pointer: boolean): void;
  /** Tapped on a checked row. */
  onUncheck(line: CheckedLine, pointer: boolean): void;
  /** Tapped on the edit control (open rows only). */
  onEdit(line: OpenLine): void;
}

function Row({ line, onCheck, onUncheck, onEdit }: LineRowProps) {
  const checked = line.kind === "checked";
  return (
    <li className="flex items-stretch gap-3">
      <button
        type="button"
        aria-label={lineLabel(line)}
        onClick={(event) => {
          const pointer = isPointerClick(event);
          if (line.kind === "open") onCheck(line, pointer);
          else onUncheck(line, pointer);
        }}
        className="flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left active:bg-background"
      >
        <span
          aria-hidden="true"
          className={`flex size-8 shrink-0 items-center justify-center rounded-full border-2 ${
            checked ? "border-accent bg-accent text-accent-contrast" : "border-muted"
          }`}
        >
          {checked ? <CheckIcon width={20} height={20} /> : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span
            className={`break-words text-lg leading-snug font-medium ${
              checked ? "text-muted line-through" : "text-text"
            }`}
          >
            {line.name}
          </span>
          {line.note !== "" ? <span className="break-words text-muted">{line.note}</span> : null}
          {line.urgent ? (
            <span className="mt-0.5 flex items-center gap-1 text-sm font-semibold text-urgent">
              <AlertIcon width={16} height={16} />
              Urgent
            </span>
          ) : null}
        </span>
      </button>
      {line.kind === "open" ? (
        <button
          type="button"
          aria-label={`Edit ${line.name}`}
          onClick={() => onEdit(line)}
          className="inline-flex min-h-12 min-w-12 shrink-0 items-center justify-center self-center rounded-xl text-muted"
        >
          <EditIcon />
        </button>
      ) : null}
    </li>
  );
}

/** Redrawn only when what it shows changes: a poll with nothing new re-renders nothing. */
export const LineRow = memo(
  Row,
  (a, b) =>
    a.onCheck === b.onCheck &&
    a.onUncheck === b.onUncheck &&
    a.onEdit === b.onEdit &&
    sameLine(a.line, b.line),
);
