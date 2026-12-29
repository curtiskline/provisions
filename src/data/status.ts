// What the status chip says, as one pure function of the store's snapshot and the sync engine's
// snapshot. One kind, one text, the count of waiting changes; no JSX. Wording from the plan:
// nothing when idle with an empty queue, "Offline" (with the waiting count), "3 changes waiting",
// "Sign in to sync", "Server problem", "Update needed", "Loading", and an error state. A server
// that says nobody has set the list up yet reads "Not set up" (or "Being set up" while an import
// runs); a phone that does not know those reasons still shows "Server problem". "Not set up" is
// only for a phone that has never completed a first pull (phase not "ready"): a phone that has
// synced and now hears "empty" is looking at a server that lost its data or the wrong deployment,
// and sending someone to run `init` there would give the list a new identity.

import type { ServerProblemReason } from "../../shared/protocol.ts";
import type { StoreSnapshot } from "./store.ts";
import type { SyncSnapshot } from "./sync.ts";

export type StatusKind =
  | "none"
  | "loading"
  | "store-error"
  | "sign-in"
  | "update"
  | "server-problem"
  | "not-set-up"
  | "offline"
  | "waiting";

export interface StatusChip {
  kind: StatusKind;
  /** What the chip says; "" when kind is "none". */
  text: string;
  /** Changes waiting to be sent. */
  count: number;
}

export function waitingText(count: number): string {
  return `${count} ${count === 1 ? "change" : "changes"} waiting`;
}

/** True while the app knows it cannot reach the server. The one test the status chip and Settings share. */
export const isOffline = (engine: Pick<SyncSnapshot, "state" | "online">): boolean =>
  engine.state === "offline" || !engine.online;

export function deriveStatus(
  store: Pick<StoreSnapshot, "phase" | "queueLength">,
  engine: Pick<SyncSnapshot, "state" | "online"> & { problemReason?: ServerProblemReason | null },
): StatusChip {
  const count = store.queueLength;
  const chip = (kind: StatusKind, text: string): StatusChip => ({ kind, text, count });

  if (store.phase === "error" || engine.state === "store-error") {
    return chip("store-error", "Storage problem");
  }
  if (engine.state === "signed-out") return chip("sign-in", "Sign in to sync");
  if (engine.state === "update-required") return chip("update", "Update needed");
  if (engine.state === "server-problem") {
    if (engine.problemReason === "empty" && store.phase !== "ready") {
      return chip("not-set-up", "Not set up");
    }
    if (engine.problemReason === "importing") return chip("not-set-up", "Being set up");
    return chip("server-problem", "Server problem");
  }
  if (isOffline(engine)) {
    return chip("offline", count > 0 ? `Offline \u00b7 ${waitingText(count)}` : "Offline");
  }
  if (store.phase === "opening" || store.phase === "loading") return chip("loading", "Loading");
  if (count > 0) return chip("waiting", waitingText(count));
  return chip("none", "");
}
