import { useStatus } from "../app-context.tsx";
import type { StatusKind } from "../data/status.ts";
import { Chip, type ChipTone } from "../ui/Chip.tsx";

const TONES: Record<StatusKind, ChipTone> = {
  none: "neutral",
  loading: "neutral",
  "store-error": "danger",
  "sign-in": "urgent",
  update: "urgent",
  "server-problem": "danger",
  "not-set-up": "urgent",
  offline: "neutral",
  waiting: "accent",
};

/**
 * The sync status ("Offline", "3 changes waiting", ...). The live region is always present, so a
 * change of status is announced; the chip is drawn only when there is something to say.
 */
export function StatusChip() {
  const status = useStatus();
  return (
    <div role="status" aria-live="polite">
      {status.kind === "none" ? null : <Chip tone={TONES[status.kind]}>{status.text}</Chip>}
    </div>
  );
}
