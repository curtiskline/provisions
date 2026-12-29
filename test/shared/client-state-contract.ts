import { describe, expect, it } from "vitest";
import type { ClientState, Mark } from "../../shared/client-merge.ts";
import { INITIAL_CLOCK } from "../../shared/clock.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import type { Op } from "../../shared/ops.ts";
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";

function queued(id: string): Op {
  return {
    id,
    deviceId: "device-a",
    stamp: "s",
    deviceTime: 0,
    protocol: PROTOCOL_VERSION,
    type: "remove",
    addIds: ["a1"],
  };
}

function item(id: string, key: string): ItemRow {
  return {
    id,
    name: key,
    nameStamp: "s",
    key,
    extraKeys: [],
    dontSuggest: false,
    dontSuggestStamp: "",
  };
}

function add(id: string): AddRow {
  return {
    id,
    itemId: "i1",
    note: "",
    urgent: false,
    stamp: "s",
    deviceTime: 0,
    checks: [],
    cancelled: [],
    removedStamp: null,
    noteStamp: "s",
    urgentStamp: "s",
  };
}

function mark(opId: string): Mark {
  return { opId, op: queued(opId), outcome: "quarantined", code: "invalid" };
}

/** What every ClientState must do (the IndexedDB-backed one, the in-memory one). Row methods are covered by describeStoreContract. */
export function describeClientStateContract(name: string, makeState: () => ClientState): void {
  describe(`${name} client state contract`, () => {
    it("starts empty: no epoch, cursor 0, not initialised, initial clock, no queue, no marks, status ok", () => {
      const state = makeState();
      expect(state.getEpoch()).toBe("");
      expect(state.getCursor()).toBe(0);
      expect(state.isInitialised()).toBe(false);
      expect(state.getClock()).toEqual(INITIAL_CLOCK);
      expect(state.getQueue()).toEqual([]);
      expect(state.getMarks()).toEqual([]);
      expect(state.getStatus()).toBe("ok");
      expect(state.listAdds()).toEqual([]);
      expect(state.listItems()).toEqual([]);
      expect(state.listPointers()).toEqual([]);
      expect(state.listPurchases()).toEqual([]);
    });

    it("stores the scalar values", () => {
      const state = makeState();
      state.setEpoch("e2");
      state.setCursor(17);
      state.setInitialised(true);
      state.setClock({ ms: 5, counter: 2 });
      state.setStatus("server-problem");
      expect(state.getEpoch()).toBe("e2");
      expect(state.getCursor()).toBe(17);
      expect(state.isInitialised()).toBe(true);
      expect(state.getClock()).toEqual({ ms: 5, counter: 2 });
      expect(state.getStatus()).toBe("server-problem");
    });

    it("keeps the queue in order, and removes only the named operations", () => {
      const state = makeState();
      for (const id of ["op-1", "op-2", "op-3", "op-4"]) state.enqueue(queued(id));
      state.removeFromQueue(["op-2", "op-9"]);
      expect(state.getQueue().map((op) => op.id)).toEqual(["op-1", "op-3", "op-4"]);
    });

    it("returns copies of queued operations", () => {
      const state = makeState();
      state.enqueue(queued("op-1"));
      const [first] = state.getQueue();
      (first as { addIds: string[] }).addIds.push("changed");
      expect((state.getQueue()[0] as { addIds: string[] }).addIds).toEqual(["a1"]);
    });

    it("keeps one mark per operation, replacing on the same ID, and removes it on request", () => {
      const state = makeState();
      state.putMark(mark("op-1"));
      state.putMark(mark("op-2"));
      state.putMark({
        opId: "op-1",
        op: queued("op-1"),
        outcome: "not-applied",
        ownerItemId: "i9",
      });
      expect(state.getMarks()).toHaveLength(2);
      expect(state.getMarks().find((m) => m.opId === "op-1")).toMatchObject({
        outcome: "not-applied",
        ownerItemId: "i9",
      });
      state.removeMark("op-1");
      expect(state.getMarks().map((m) => m.opId)).toEqual(["op-2"]);
    });

    it("lists every row it holds, and replaces a purchase with the same ID", () => {
      const state = makeState();
      state.putAdd(add("a1"));
      state.putItem(item("i1", "milk"));
      state.putPointer({ id: "i2", target: "i1" });
      state.putPurchase({ id: "p1", itemId: "i1", date: "2026-12-01" });
      state.putPurchase({ id: "p1", itemId: "i1", date: "2026-12-02" });
      expect(state.listAdds().map((r) => r.id)).toEqual(["a1"]);
      expect(state.listItems().map((r) => r.id)).toEqual(["i1"]);
      expect(state.listPointers().map((r) => r.id)).toEqual(["i2"]);
      expect(state.listPurchases()).toEqual([{ id: "p1", itemId: "i1", date: "2026-12-02" }]);
    });

    it("clearRows drops every row and the key index but not the queue, marks or scalars", () => {
      const state = makeState();
      state.putAdd(add("a1"));
      state.putItem(item("i1", "milk"));
      state.putPointer({ id: "i2", target: "i1" });
      state.putPurchase({ id: "p1", itemId: "i1", date: "2026-12-01" });
      state.enqueue(queued("op-1"));
      state.putMark(mark("op-9"));
      state.setCursor(4);
      state.clearRows();
      expect(state.listAdds()).toEqual([]);
      expect(state.listItems()).toEqual([]);
      expect(state.listPointers()).toEqual([]);
      expect(state.listPurchases()).toEqual([]);
      expect(state.getKeyOwner("milk")).toBeUndefined();
      expect(state.pointersTo("i1")).toEqual([]);
      expect(state.getQueue()).toHaveLength(1);
      expect(state.getMarks()).toHaveLength(1);
      expect(state.getCursor()).toBe(4);
    });

    it("starts bound to no household", () => {
      expect(makeState().getHouseholdId()).toBe("");
    });

    it("bindHousehold records the household and keeps rows, queue, marks and scalars", () => {
      const state = makeState();
      state.putItem(item("i1", "milk"));
      state.enqueue(queued("op-1"));
      state.putMark(mark("op-9"));
      state.setEpoch("e1");
      state.setCursor(4);
      state.bindHousehold("household-a");
      expect(state.getHouseholdId()).toBe("household-a");
      expect(state.listItems().map((r) => r.id)).toEqual(["i1"]);
      expect(state.getQueue().map((o) => o.id)).toEqual(["op-1"]);
      expect(state.getMarks()).toHaveLength(1);
      expect(state.getEpoch()).toBe("e1");
      expect(state.getCursor()).toBe(4);
      // Operations made from now on are of that household too.
      state.enqueue(queued("op-2"));
      expect(state.getQueue().map((o) => o.id)).toEqual(["op-1", "op-2"]);
    });

    it("resetForHousehold drops every row, the queue and the marks, resets epoch, cursor and initialised, keeps the clock, and records the household", () => {
      const state = makeState();
      state.bindHousehold("household-a");
      state.putAdd(add("a1"));
      state.putItem(item("i1", "milk"));
      state.putPointer({ id: "i2", target: "i1" });
      state.putPurchase({ id: "p1", itemId: "i1", date: "2026-12-01" });
      state.enqueue(queued("op-1"));
      state.putMark(mark("op-9"));
      state.setEpoch("e1");
      state.setCursor(4);
      state.setInitialised(true);
      state.setStatus("update-required");
      state.setClock({ ms: 5, counter: 2 });
      state.resetForHousehold("household-b");
      expect(state.getHouseholdId()).toBe("household-b");
      expect(state.listAdds()).toEqual([]);
      expect(state.listItems()).toEqual([]);
      expect(state.listPointers()).toEqual([]);
      expect(state.listPurchases()).toEqual([]);
      expect(state.getKeyOwner("milk")).toBeUndefined();
      expect(state.getQueue()).toEqual([]);
      expect(state.getMarks()).toEqual([]);
      expect(state.getEpoch()).toBe("");
      expect(state.getCursor()).toBe(0);
      expect(state.isInitialised()).toBe(false);
      expect(state.getStatus()).toBe("ok");
      expect(state.getClock()).toEqual({ ms: 5, counter: 2 });
      // Nothing of the old queue comes back, and new operations are the new household's.
      state.enqueue(queued("op-2"));
      expect(state.getQueue().map((o) => o.id)).toEqual(["op-2"]);
    });

    it("a transaction that throws leaves the household, the queue and the rows as they were", () => {
      const state = makeState();
      state.bindHousehold("household-a");
      state.putItem(item("i1", "milk"));
      state.enqueue(queued("op-1"));
      state.setEpoch("e1");
      expect(() =>
        state.transaction(() => {
          state.resetForHousehold("household-b");
          throw new Error("storage failed");
        }),
      ).toThrow("storage failed");
      expect(state.getHouseholdId()).toBe("household-a");
      expect(state.listItems().map((r) => r.id)).toEqual(["i1"]);
      expect(state.getQueue().map((o) => o.id)).toEqual(["op-1"]);
      expect(state.getEpoch()).toBe("e1");
    });

    it("keeps a transaction's writes when it finishes, and returns its value", () => {
      const state = makeState();
      const value = state.transaction(() => {
        state.setCursor(3);
        state.enqueue(queued("op-1"));
        return "done";
      });
      expect(value).toBe("done");
      expect(state.getCursor()).toBe(3);
      expect(state.getQueue()).toHaveLength(1);
    });

    it("leaves nothing of a transaction that throws", () => {
      const state = makeState();
      state.putAdd(add("keep"));
      state.setCursor(1);
      expect(() =>
        state.transaction(() => {
          state.putAdd(add("a1"));
          state.putItem(item("i1", "milk"));
          state.putPurchase({ id: "p1", itemId: "i1", date: "2026-12-01" });
          state.setCursor(9);
          state.setEpoch("e9");
          state.setInitialised(true);
          state.setClock({ ms: 9, counter: 9 });
          state.enqueue(queued("op-1"));
          state.putMark(mark("op-1"));
          state.setStatus("update-required");
          throw new Error("storage failed");
        }),
      ).toThrow("storage failed");
      expect(state.listAdds().map((r) => r.id)).toEqual(["keep"]);
      expect(state.getKeyOwner("milk")).toBeUndefined();
      expect(state.listPurchases()).toEqual([]);
      expect(state.getCursor()).toBe(1);
      expect(state.getEpoch()).toBe("");
      expect(state.isInitialised()).toBe(false);
      expect(state.getClock()).toEqual(INITIAL_CLOCK);
      expect(state.getQueue()).toEqual([]);
      expect(state.getMarks()).toEqual([]);
      expect(state.getStatus()).toBe("ok");
    });
  });
}
