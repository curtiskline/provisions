import { describe, expect, it } from "vitest";
import { deriveStatus } from "../../src/data/status.ts";
import type { SyncSnapshot, SyncState } from "../../src/data/sync.ts";

type StoreIn = Parameters<typeof deriveStatus>[0];

const ready = (queueLength = 0): StoreIn => ({ phase: "ready", queueLength });
const engine = (state: SyncState, online = true): Pick<SyncSnapshot, "state" | "online"> => ({
  state,
  online,
});

describe("status chip", () => {
  it("says nothing when idle with an empty queue", () => {
    expect(deriveStatus(ready(), engine("idle"))).toEqual({ kind: "none", text: "", count: 0 });
  });

  it("says nothing while a sync with nothing queued is running", () => {
    expect(deriveStatus(ready(), engine("syncing")).kind).toBe("none");
  });

  it("reports '3 changes waiting' with three queued operations", () => {
    expect(deriveStatus(ready(3), engine("idle"))).toEqual({
      kind: "waiting",
      text: "3 changes waiting",
      count: 3,
    });
    expect(deriveStatus(ready(3), engine("syncing")).text).toBe("3 changes waiting");
  });

  it("uses the singular for one change", () => {
    expect(deriveStatus(ready(1), engine("idle")).text).toBe("1 change waiting");
  });

  it("says Offline, with the waiting count only when something waits", () => {
    expect(deriveStatus(ready(), engine("offline"))).toEqual({
      kind: "offline",
      text: "Offline",
      count: 0,
    });
    expect(deriveStatus(ready(2), engine("offline"))).toMatchObject({
      kind: "offline",
      text: "Offline \u00b7 2 changes waiting",
      count: 2,
    });
  });

  it("says Offline when the browser reports no connection even if the engine has not failed", () => {
    expect(deriveStatus(ready(), engine("idle", false)).kind).toBe("offline");
  });

  it("says 'Sign in to sync' when signed out, keeping the count", () => {
    expect(deriveStatus(ready(4), engine("signed-out"))).toEqual({
      kind: "sign-in",
      text: "Sign in to sync",
      count: 4,
    });
  });

  it("says 'Server problem', not Offline", () => {
    expect(deriveStatus(ready(1), engine("server-problem"))).toMatchObject({
      kind: "server-problem",
      text: "Server problem",
    });
  });

  it("says 'Not set up' when the server says nobody has set the list up and this phone never synced", () => {
    expect(
      deriveStatus(
        { phase: "loading", queueLength: 2 },
        { ...engine("server-problem"), problemReason: "empty" },
      ),
    ).toMatchObject({ kind: "not-set-up", text: "Not set up", count: 2 });
  });

  it("says 'Server problem', not 'Not set up', on a phone that has synced before", () => {
    expect(
      deriveStatus(ready(2), { ...engine("server-problem"), problemReason: "empty" }),
    ).toMatchObject({ kind: "server-problem", text: "Server problem", count: 2 });
    expect(
      deriveStatus(
        { phase: "loading", queueLength: 0 },
        { ...engine("server-problem"), problemReason: "empty" },
      ).kind,
    ).toBe("not-set-up");
  });

  it("says 'Being set up' while an import runs, and 'Server problem' for any other reason", () => {
    expect(
      deriveStatus(ready(), { ...engine("server-problem"), problemReason: "importing" }).text,
    ).toBe("Being set up");
    for (const problemReason of ["unavailable", null] as const) {
      expect(deriveStatus(ready(), { ...engine("server-problem"), problemReason }).text).toBe(
        "Server problem",
      );
    }
  });

  it("says 'Update needed'", () => {
    expect(deriveStatus(ready(1), engine("update-required"))).toMatchObject({
      kind: "update",
      text: "Update needed",
    });
  });

  it("says Loading while the store is opening or doing its first pull", () => {
    expect(deriveStatus({ phase: "opening", queueLength: 0 }, engine("idle")).text).toBe("Loading");
    expect(deriveStatus({ phase: "loading", queueLength: 0 }, engine("syncing")).kind).toBe(
      "loading",
    );
  });

  it("shows Offline rather than Loading when the first pull cannot happen", () => {
    expect(deriveStatus({ phase: "loading", queueLength: 0 }, engine("offline")).kind).toBe(
      "offline",
    );
  });

  it("has an error state for the store's error phase, and for an engine in store-error", () => {
    expect(deriveStatus({ phase: "error", queueLength: 2 }, engine("idle"))).toMatchObject({
      kind: "store-error",
      count: 2,
    });
    expect(deriveStatus(ready(), engine("store-error")).kind).toBe("store-error");
  });
});
