import { describe, expect, it } from "vitest";
import { buildRequest, buildView, mergeResponse } from "../../shared/client-merge.ts";
import { formatStamp, INITIAL_CLOCK } from "../../shared/clock.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import { OverlayStore } from "../../shared/overlay-store.ts";
import { PROTOCOL_VERSION, type SyncOk, type SyncResponse } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import { describeClientStateContract } from "./client-state-contract.ts";
import { MemoryClientState } from "./memory-client-state.ts";
import { MemoryServerStore } from "./memory-server-store.ts";
import { op } from "./op-helpers.ts";
import { describeStoreContract } from "./store-contract.ts";

const A = "device-a";
const B = "device-b";
const NOW = 1_800_000_000_000;
const at = (seconds: number) => NOW + seconds * 1000;

describeStoreContract("MemoryClientState", () => new MemoryClientState());
describeClientStateContract("MemoryClientState", () => new MemoryClientState());
describeStoreContract(
  "OverlayStore over an empty base",
  () => new OverlayStore(new MemoryClientState()),
);

/** A server and a phone's state, with a way to run one round between them. */
function rig() {
  const server = new MemoryServerStore();
  const state = new MemoryClientState();
  state.setEpoch(server.getEpoch());
  const round = (options: { pageSize?: number; maxOperations?: number } = {}) => {
    const request = buildRequest(state, { deviceId: A, ...options });
    const response = applySync(server, JSON.parse(JSON.stringify(request)), { now: NOW });
    return { request, response, result: mergeResponse(state, response) };
  };
  const serve = (ops: Op[]) => {
    const response = applySync(
      server,
      {
        protocol: PROTOCOL_VERSION,
        epoch: "epoch-1",
        deviceId: B,
        householdId: "",
        operations: ops,
        cursor: 0,
      },
      { now: NOW },
    );
    if (response.kind !== "ok") throw new Error(response.kind);
  };
  return { server, state, round, serve };
}

function itemRow(id: string, name: string): ItemRow {
  return {
    id,
    name,
    nameStamp: "",
    key: matchKey(name),
    extraKeys: [],
    dontSuggest: false,
    dontSuggestStamp: "",
  };
}

function ok(response: SyncResponse): SyncOk {
  if (response.kind !== "ok") throw new Error(`expected ok, got ${response.kind}`);
  return response;
}

describe("building a request", () => {
  it("carries the protocol, epoch, device, cursor and the queue in order", () => {
    const state = new MemoryClientState();
    state.setEpoch("e1");
    state.setCursor(7);
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    state.enqueue(op.check(A, at(2), ["a1"]));
    const request = buildRequest(state, { deviceId: A, pageSize: 25 });
    expect(request).toMatchObject({
      protocol: PROTOCOL_VERSION,
      epoch: "e1",
      deviceId: A,
      cursor: 7,
      pageSize: 25,
    });
    expect(request.operations.map((o) => o.type)).toEqual(["add", "check"]);
    expect("pageSize" in buildRequest(state, { deviceId: A })).toBe(false);
  });

  it("a queue longer than the limit goes in several requests, in order, none skipped", () => {
    const { state, round } = rig();
    const ids: string[] = [];
    for (let i = 0; i < 250; i++) {
      const next = op.add(A, at(i), `a${i}`, "item-milk");
      ids.push(next.id);
      state.enqueue(next);
    }
    const sent: string[][] = [];
    for (let i = 0; i < 6 && state.getQueue().length > 0; i++) {
      const { request } = round();
      sent.push(request.operations.map((o) => o.id));
    }
    expect(sent.map((batch) => batch.length)).toEqual([100, 100, 50]);
    expect(sent.flat()).toEqual(ids);
  });

  it("a smaller operations limit (after a refusal) gives smaller batches, and 0 pulls without pushing", () => {
    const state = new MemoryClientState();
    for (let i = 0; i < 5; i++) state.enqueue(op.add(A, at(i), `a${i}`, "item-milk"));
    expect(buildRequest(state, { deviceId: A, maxOperations: 2 }).operations).toHaveLength(2);
    expect(buildRequest(state, { deviceId: A, maxOperations: 0 }).operations).toHaveLength(0);
  });

  it("stops at the body size limit, but always sends the first operation", () => {
    const state = new MemoryClientState();
    for (let i = 0; i < 5; i++) state.enqueue(op.add(A, at(i), `a${i}`, "item-milk"));
    const one = JSON.stringify(state.getQueue()[0]).length + 1;
    const request = buildRequest(state, { deviceId: A, maxBodyBytes: 1024 + one * 3 });
    expect(request.operations).toHaveLength(3);
    expect(buildRequest(state, { deviceId: A, maxBodyBytes: 10 }).operations).toHaveLength(1);
  });
});

describe("merging a response", () => {
  it("stores rows, the cursor, the answered operations' removal and the marks together", () => {
    const { state, round } = rig();
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const { result } = round();
    expect(result).toMatchObject({ kind: "ok", more: false, answered: 1 });
    expect(state.getQueue()).toEqual([]);
    expect(state.getAdd("a1")).toBeDefined();
    expect(state.getItem("item-milk")).toBeDefined();
    expect(state.getCursor()).toBeGreaterThan(0);
    expect(state.getStatus()).toBe("ok");
  });

  it("an operation queued after the request was built stays in the queue", () => {
    const { state, server } = rig();
    state.setEpoch(server.getEpoch());
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const request = buildRequest(state, { deviceId: A });
    const response = applySync(server, request, { now: NOW });
    state.enqueue(op.check(A, at(2), ["a1"]));
    mergeResponse(state, response);
    expect(state.getQueue().map((o) => o.type)).toEqual(["check"]);
  });

  it("applies a response only if its base cursor and epoch are the stored ones", () => {
    const { state, server, serve } = rig();
    state.setEpoch(server.getEpoch());
    serve([op.addTyped(B, at(1), "a1", "item-milk", "Milk")]);
    const first = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    const second = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    expect(mergeResponse(state, second)).toMatchObject({ kind: "ok" });
    const cursor = state.getCursor();
    const rowsBefore = JSON.stringify(state.snapshot());
    expect(mergeResponse(state, first)).toEqual({ kind: "stale" });
    expect(state.getCursor()).toBe(cursor);
    expect(JSON.stringify(state.snapshot())).toBe(rowsBefore);
    expect(mergeResponse(state, { ...second, epoch: "other" })).toEqual({ kind: "stale" });
  });

  it("a stale response leaves the queue, marks and clock untouched", () => {
    const { state, server } = rig();
    state.setEpoch(server.getEpoch());
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const response = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    state.setCursor(99);
    expect(mergeResponse(state, response)).toEqual({ kind: "stale" });
    expect(state.getQueue()).toHaveLength(1);
    expect(state.getMarks()).toEqual([]);
    expect(state.getClock()).toEqual(INITIAL_CLOCK);
  });

  it("hearing the same response twice changes nothing the second time", () => {
    const { state, server } = rig();
    state.setEpoch(server.getEpoch());
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const response = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    mergeResponse(state, response);
    const after = JSON.stringify(state.snapshot());
    mergeResponse(state, response);
    expect(JSON.stringify(state.snapshot())).toBe(after);
    expect(state.getQueue()).toEqual([]);
  });

  it("is marked initialised only when a pull reports no more rows", () => {
    const { state, server, serve } = rig();
    state.setEpoch(server.getEpoch());
    const ops = [op.addTyped(B, at(1), "a0", "item-milk", "Milk")];
    for (let i = 1; i < 49; i++) ops.push(op.add(B, at(1 + i), `a${i}`, "item-milk"));
    serve(ops); // 49 adds + 1 item = 50 rows
    const seen = new Set<string>();
    const flags: boolean[] = [];
    let pages = 0;
    for (;;) {
      const request = buildRequest(state, { deviceId: A, pageSize: 10 });
      const response = ok(applySync(server, request, { now: NOW }));
      for (const row of response.rows) seen.add(`${row.table}:${(row.row as { id: string }).id}`);
      mergeResponse(state, response);
      pages += 1;
      flags.push(state.isInitialised());
      if (!response.more) break;
    }
    expect(pages).toBe(5);
    expect(flags).toEqual([false, false, false, false, true]);
    expect(seen.size).toBe(50);
    expect(state.listAdds()).toHaveLength(49);
  });

  it("an empty server is initialised after its first answer", () => {
    const { state, server, round } = rig();
    state.setEpoch(server.getEpoch());
    round();
    expect(state.isInitialised()).toBe(true);
  });

  it("a pointer row replaces the item row the phone holds for that ID", () => {
    const { state, server, serve, round } = rig();
    state.setEpoch(server.getEpoch());
    serve([
      op.addTyped(B, at(1), "a1", "item-x", "Oat milk"),
      op.addTyped(B, at(2), "a2", "item-y", "Milk"),
    ]);
    round();
    expect(state.getItem("item-x")).toBeDefined();
    expect(state.getKeyOwner("oat milk")).toBe("item-x");
    serve([op.combine(B, at(3), "item-x", "item-y")]);
    round();
    expect(state.getItem("item-x")).toBeUndefined();
    expect(state.getPointer("item-x")).toEqual({ id: "item-x", target: "item-y" });
    expect(state.getKeyOwner("oat milk")).toBe("item-y");
    expect(state.listItems().map((i) => i.id)).toEqual(["item-y"]);
  });

  it("pulled rows arriving a page apart tolerate a transient double claim on a key", () => {
    const { state, server, serve } = rig();
    state.setEpoch(server.getEpoch());
    serve([
      op.addTyped(B, at(1), "a1", "item-x", "Oat milk"),
      op.addTyped(B, at(2), "a2", "item-y", "Milk"),
    ]);
    const first = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    mergeResponse(state, first);
    serve([op.combine(B, at(3), "item-x", "item-y")]);
    // Page one carries the survivor (it now owns "oat milk" too); item-x is still held here.
    const page1 = ok(
      applySync(server, buildRequest(state, { deviceId: A, pageSize: 1 }), { now: NOW }),
    );
    expect(page1.rows[0]).toMatchObject({ table: "item", row: { id: "item-y" } });
    mergeResponse(state, page1);
    expect(state.getKeyOwner("oat milk")).toBe("item-y");
    const page2 = ok(
      applySync(server, buildRequest(state, { deviceId: A, pageSize: 1 }), { now: NOW }),
    );
    mergeResponse(state, page2);
    expect(state.getItem("item-x")).toBeUndefined();
    expect(state.getKeyOwner("oat milk")).toBe("item-y");
    expect(state.getKeyOwner("milk")).toBe("item-y");
  });

  it("folds the server's stamp, and stamps on pulled rows, into the clock", () => {
    const { state, server, serve } = rig();
    state.setEpoch(server.getEpoch());
    serve([op.addTyped(B, at(30), "a1", "item-milk", "Milk")]);
    const { clock } = (() => {
      const response = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: at(10) }));
      mergeResponse(state, response);
      return { clock: state.getClock() };
    })();
    // The row's stamp (30 s) is ahead of the server's own clock (10 s) and wins.
    expect(clock.ms).toBe(at(30));
    expect(formatStamp(clock.ms, clock.counter, A) > formatStamp(at(10), 0, A)).toBe(true);
  });

  it("an operation the server could not apply moves from the queue to a mark naming it", () => {
    const { state, server, serve, round } = rig();
    state.setEpoch(server.getEpoch());
    serve([
      op.addTyped(B, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(B, at(1), "a2", "item-oat", "Oat milk"),
    ]);
    round();
    const rename = op.rename(A, at(5), "item-milk", "Oat milk");
    const bad = op.edit(A, at(6), ["a1"], { note: "n".repeat(501) });
    const good = op.edit(A, at(7), ["a1"], { note: "fine" });
    for (const next of [rename, bad, good]) state.enqueue(next);
    const { result } = round();
    expect(result).toMatchObject({ kind: "ok", answered: 3 });
    expect(state.getQueue()).toEqual([]);
    const marks = state.getMarks();
    expect(marks).toHaveLength(2);
    expect(marks.find((m) => m.opId === rename.id)).toMatchObject({
      outcome: "not-applied",
      ownerItemId: "item-oat",
      op: { type: "rename", itemId: "item-milk" },
    });
    expect(marks.find((m) => m.opId === bad.id)).toMatchObject({
      outcome: "quarantined",
      code: "invalid",
    });
    expect(result).toMatchObject({ marks: expect.arrayContaining([expect.anything()]) });
  });

  it("an 'already applied' answer for a collided rename still marks it, with the original owner", () => {
    const { state, server, serve, round } = rig();
    state.setEpoch(server.getEpoch());
    serve([
      op.addTyped(B, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(B, at(1), "a2", "item-oat", "Oat milk"),
    ]);
    round();
    const rename = op.rename(A, at(5), "item-milk", "Oat milk");
    state.enqueue(rename);
    // The first answer is lost: the server applied it, the phone never heard.
    applySync(server, buildRequest(state, { deviceId: A }), { now: NOW });
    const { response } = round();
    expect(ok(response).outcomes[0]).toMatchObject({ status: "already-applied" });
    expect(state.getMarks()[0]).toMatchObject({ outcome: "not-applied", ownerItemId: "item-oat" });
    expect(state.getQueue()).toEqual([]);
  });
});

describe("a queued tile tap whose item the phone does not hold", () => {
  it("is left out of the view without a crash, stays queued, and counts once the item arrives", () => {
    const { state, server, serve } = rig();
    // The phone's own first sync has not pulled the item yet.
    serve([op.addTyped(B, at(1), "b1", "item-milk", "Milk")]);
    const tap = op.add(A, at(2), "a1", "item-milk");
    state.enqueue(tap);

    const before = buildView(state);
    expect(before.skipped.map((s) => s.opId)).toEqual([tap.id]);
    expect(before.input().adds).toEqual([]);
    expect(state.getQueue()).toHaveLength(1);

    // The server has the item, so the tap applies there and the pull brings it all.
    const request = buildRequest(state, { deviceId: A });
    expect(mergeResponse(state, applySync(server, request, { now: NOW }))).toMatchObject({
      kind: "ok",
      answered: 1,
    });
    expect(state.getMarks()).toEqual([]);
    expect(buildView(state).skipped).toEqual([]);
    expect(
      buildView(state)
        .input()
        .adds.map((a) => a.id)
        .sort(),
    ).toEqual(["a1", "b1"]);
  });

  it("survives an epoch change: the rows go, the queue stays, and the server rules on the tap", () => {
    const { state, server } = rig();
    state.putItem(itemRow("item-milk", "Milk"));
    const tap = op.add(A, at(2), "a1", "item-milk");
    state.enqueue(tap);
    expect(buildView(state).skipped).toEqual([]);

    server.wipe("epoch-2");
    expect(
      mergeResponse(state, applySync(server, buildRequest(state, { deviceId: A }), { now: NOW })),
    ).toEqual({ kind: "epoch-changed" });
    expect(state.getQueue()).toEqual([tap]);
    expect(buildView(state).skipped.map((s) => s.opId)).toEqual([tap.id]);
    expect(buildView(state).input().adds).toEqual([]);

    // The server refuses the tap and the phone shows a mark instead of dropping it silently.
    const result = mergeResponse(
      state,
      applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }),
    );
    expect(result).toMatchObject({ kind: "ok", answered: 1 });
    expect(state.getMarks()).toMatchObject([
      { opId: tap.id, outcome: "quarantined", code: "invalid" },
    ]);
    expect(state.getQueue()).toEqual([]);
  });
});

describe("control characters in typed text", () => {
  it("a queued operation replays locally to the same stored value the server produces", () => {
    const { state, server } = rig();
    const ops = [
      op.addTyped(A, at(1), "a1", "item-milk", "Whole\u0085milk", { note: "2\u001flitres" }),
      op.edit(A, at(2), ["a1"], { note: "3\u0085litres" }),
      op.rename(A, at(3), "item-milk", "Whole\u001f\u001fmilk 2"),
    ];
    for (const next of ops) state.enqueue(next);

    const local = buildView(state);
    expect(local.skipped).toEqual([]);
    const localAdd = local.store.getAdd("a1");
    const localItem = local.store.getItem("item-milk");

    const response = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    expect(response.outcomes.map((o) => o.status)).toEqual(["applied", "applied", "applied"]);
    expect(server.getAdd("a1")).toEqual(localAdd);
    expect(server.getItem("item-milk")).toEqual(localItem);
    expect(localAdd?.note).toBe("3 litres");
    expect(localItem?.name).toBe("Whole milk 2");
  });
});

describe("a response from a newer server", () => {
  /** A real answer to a queued add, so the test knows what a normal response does. */
  function realResponse() {
    const { state, server } = rig();
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const response = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    return { state, response };
  }

  function expectUntouched(state: MemoryClientState): void {
    expect(state.getCursor()).toBe(0);
    expect(state.getQueue()).toHaveLength(1);
    expect(state.getAdd("a1")).toBeUndefined();
    expect(state.getItem("item-milk")).toBeUndefined();
    expect(state.getMarks()).toEqual([]);
    expect(state.getClock()).toEqual(INITIAL_CLOCK);
    expect(state.isInitialised()).toBe(false);
  }

  it("a row of a table this version does not know changes nothing and asks for an update", () => {
    const { state, response } = realResponse();
    const unknown = { table: "recipe", row: { id: "r1" } } as unknown as SyncOk["rows"][number];
    const result = mergeResponse(state, { ...response, rows: [...response.rows, unknown] });
    expect(result).toEqual({ kind: "update-required" });
    expect(state.getStatus()).toBe("update-required");
    expectUntouched(state);
  });

  it("an outcome with a status this version does not know changes nothing and asks for an update", () => {
    const { state, response } = realResponse();
    const unknown = { opId: "x", status: "deferred" } as unknown as SyncOk["outcomes"][number];
    const result = mergeResponse(state, { ...response, outcomes: [unknown, ...response.outcomes] });
    expect(result).toEqual({ kind: "update-required" });
    expect(state.getStatus()).toBe("update-required");
    expectUntouched(state);
  });

  it("a normal response is applied as before", () => {
    const { state, response } = realResponse();
    expect(mergeResponse(state, response)).toMatchObject({ kind: "ok", answered: 1 });
    expect(state.getQueue()).toEqual([]);
    expect(state.getAdd("a1")).toBeDefined();
    expect(state.getStatus()).toBe("ok");
  });
});

describe("the other responses", () => {
  it("an epoch change drops server rows and the cursor, keeps the queue and marks, and adopts the epoch", () => {
    const { state, server, serve, round } = rig();
    state.setEpoch(server.getEpoch());
    serve([op.addTyped(B, at(1), "a1", "item-milk", "Milk")]);
    round();
    state.putMark({
      opId: "m",
      op: op.remove(A, at(1), ["a1"]),
      outcome: "quarantined",
      code: "invalid",
    });
    state.enqueue(op.check(A, at(2), ["a1"]));
    expect(state.isInitialised()).toBe(true);
    server.wipe("epoch-2");
    const { result } = round();
    expect(result).toEqual({ kind: "epoch-changed" });
    expect(state.getEpoch()).toBe("epoch-2");
    expect(state.getCursor()).toBe(0);
    expect(state.isInitialised()).toBe(false);
    expect(state.listAdds()).toEqual([]);
    expect(state.listItems()).toEqual([]);
    expect(state.getKeyOwner("milk")).toBeUndefined();
    expect(state.getQueue().map((o) => o.type)).toEqual(["check"]);
    expect(state.getMarks()).toHaveLength(1);
  });

  it("a repeated epoch-changed answer, after the epoch was adopted, is ignored", () => {
    const state = new MemoryClientState();
    state.setEpoch("epoch-2");
    state.setCursor(5);
    expect(mergeResponse(state, { kind: "epoch-changed", epoch: "epoch-2" })).toEqual({
      kind: "stale",
    });
    expect(state.getCursor()).toBe(5);
  });

  it("update required and server problem change only the status", () => {
    const { state, server, round } = rig();
    state.setEpoch(server.getEpoch());
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    server.state = "importing";
    expect(round().result).toEqual({ kind: "server-problem" });
    expect(state.getStatus()).toBe("server-problem");
    expect(state.getQueue()).toHaveLength(1);
    expect(state.getCursor()).toBe(0);

    const result = mergeResponse(state, { kind: "update-required", minProtocol: 9 });
    expect(result).toEqual({ kind: "update-required" });
    expect(state.getStatus()).toBe("update-required");
    expect(state.getQueue()).toHaveLength(1);

    server.state = "ready";
    expect(round().result).toMatchObject({ kind: "ok" });
    expect(state.getStatus()).toBe("ok");
  });

  it("a refusal for size or count reports the limit and changes nothing", () => {
    const state = new MemoryClientState();
    state.enqueue(op.add(A, at(1), "a1", "item-milk"));
    expect(mergeResponse(state, { kind: "too-many-operations", maxOperations: 20 })).toEqual({
      kind: "too-many-operations",
      maxOperations: 20,
    });
    expect(mergeResponse(state, { kind: "too-large", maxBodyBytes: 1000 })).toEqual({
      kind: "too-large",
      maxBodyBytes: 1000,
    });
    expect(state.getQueue()).toHaveLength(1);
  });

  it("a merge that fails halfway leaves the state as it was", () => {
    const { state, server } = rig();
    state.setEpoch(server.getEpoch());
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const response = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    const original = state.removeFromQueue.bind(state);
    state.removeFromQueue = () => {
      throw new Error("storage failed");
    };
    expect(() => mergeResponse(state, response)).toThrow("storage failed");
    expect(state.getAdd("a1")).toBeUndefined();
    expect(state.getCursor()).toBe(0);
    expect(state.getQueue()).toHaveLength(1);
    state.removeFromQueue = original;
    mergeResponse(state, response);
    expect(state.getQueue()).toEqual([]);
  });
});

describe("the view: server rows with the queue replayed on top", () => {
  function loaded() {
    const r = rig();
    r.state.setEpoch(r.server.getEpoch());
    r.serve([
      op.addTyped(B, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(B, at(2), "a2", "item-eggs", "Eggs"),
    ]);
    r.round();
    return r;
  }

  it("shows a queued add at once and leaves the server rows alone", () => {
    const { state } = loaded();
    const before = JSON.stringify(state.snapshot());
    state.enqueue(op.addTyped(A, at(5), "a3", "item-rice", "Rice"));
    state.enqueue(op.edit(A, at(6), ["a1"], { note: "2" }));
    state.enqueue(op.combine(A, at(7), "item-eggs", "item-milk"));
    const view = buildView(state);
    const input = view.input();
    expect(input.items.map((i) => i.id).sort()).toEqual(["item-milk", "item-rice"]);
    expect(input.adds.map((a) => a.id).sort()).toEqual(["a1", "a2", "a3"]);
    expect((input.adds.find((a) => a.id === "a1") as AddRow).note).toBe("2");
    expect(input.pointers).toEqual([{ id: "item-eggs", target: "item-milk" }]);
    expect(view.store.getKeyOwner(matchKey("Eggs"))).toBe("item-milk");
    expect(view.store.getKeyOwner("rice")).toBe("item-rice");
    expect(JSON.stringify(state.snapshot())).toBe(before);
    expect(state.getItem("item-eggs")).toBeDefined();
    expect(state.getKeyOwner(matchKey("Eggs"))).toBe("item-eggs");
  });

  it("carries imported purchases", () => {
    const { state } = loaded();
    state.putPurchase({ id: "p1", itemId: "item-milk", date: "2026-11-01" });
    expect(buildView(state).input().importedPurchases).toEqual([
      { id: "p1", itemId: "item-milk", date: "2026-11-01" },
    ]);
  });

  it("a queued operation that throws in replay is skipped, and the rest of the view renders", () => {
    const { state } = loaded();
    const bad = op.edit(A, at(5), ["a1"], { note: "n".repeat(501) });
    state.enqueue(op.addTyped(A, at(4), "a3", "item-rice", "Rice"));
    state.enqueue(bad);
    state.enqueue(op.edit(A, at(6), ["a2"], { note: "still shown" }));
    const view = buildView(state);
    expect(view.skipped).toEqual([{ opId: bad.id, message: expect.any(String) }]);
    const input = view.input();
    expect((input.adds.find((a) => a.id === "a3") as AddRow).itemId).toBe("item-rice");
    expect((input.adds.find((a) => a.id === "a2") as AddRow).note).toBe("still shown");
    expect((input.adds.find((a) => a.id === "a1") as AddRow).note).toBe("");
  });

  it("undoes a half-finished operation that throws a non-validation error", () => {
    const { state } = loaded();
    const rigged = op.addTyped(A, at(5), "a3", "item-rice", "Rice");
    // Reads fine during validation, throws when the reducer builds the add row,
    // which is after it has already created the item.
    let reads = 0;
    Object.defineProperty(rigged, "deviceTime", {
      enumerable: true,
      get() {
        reads += 1;
        if (reads === 3) throw new TypeError("boom");
        return NOW;
      },
    });
    state.getQueue = () => [rigged];
    const view = buildView(state);
    expect(view.skipped).toHaveLength(1);
    expect(
      view
        .input()
        .adds.map((a) => a.id)
        .sort(),
    ).toEqual(["a1", "a2"]);
    expect(
      view
        .input()
        .items.map((i) => i.id)
        .sort(),
    ).toEqual(["item-eggs", "item-milk"]);
    expect(view.store.getKeyOwner(matchKey("Rice"))).toBeUndefined();
  });

  it("a rename that would collide shows the old name, as the server will answer", () => {
    const { state } = loaded();
    state.enqueue(op.rename(A, at(5), "item-milk", "Eggs"));
    const view = buildView(state);
    expect((view.input().items.find((i) => i.id === "item-milk") as ItemRow).name).toBe("Milk");
  });
});

describe("replay over rows that already hold the operation's effect (applied but not yet acknowledged)", () => {
  // The protocol never builds this state: a response carries its answers and its
  // rows together. These tests show the replay would still be safe, per operation type.
  function ready(setup: Op[]) {
    const r = rig();
    r.state.setEpoch(r.server.getEpoch());
    r.serve([
      op.addTyped(B, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(B, at(2), "a2", "item-oat", "Oat milk"),
      op.add(B, at(3), "a3", "item-milk"),
      ...setup,
    ]);
    r.round();
    return r;
  }

  function rowsAndView(state: MemoryClientState, replayed: Op) {
    const byId = <T extends { id: string }>(rows: T[]) =>
      [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
    const rows = JSON.stringify({
      adds: state.listAdds(),
      items: state.listItems(),
      pointers: state.listPointers(),
      stores: byId(state.listStores()),
    });
    state.enqueue(replayed);
    const built = buildView(state);
    const input = { ...built.input(), stores: built.store.listStores() };
    const view = JSON.stringify({
      adds: byId(input.adds),
      items: byId(input.items),
      pointers: byId(input.pointers),
      stores: byId(input.stores),
    });
    return { rows, view };
  }

  const check = op.check(B, at(10), ["a1"]);
  const cases: [string, Op[], Op][] = [
    ["add of an existing item", [], op.add(A, at(5), "a9", "item-milk")],
    ["add of typed text", [], op.addTyped(A, at(5), "a9", "item-rice", "Rice")],
    [
      "add of typed text that lost to an existing name",
      [],
      op.addTyped(A, at(5), "a9", "item-dup", "milk"),
    ],
    ["edit", [], op.edit(A, at(5), ["a1", "a3"], { note: "2", urgent: true })],
    ["check", [], op.check(A, at(5), ["a1", "a3"])],
    ["uncheck", [check], op.uncheck(A, at(11), [{ addId: "a1", checks: [check.id] }])],
    ["remove", [], op.remove(A, at(5), ["a1"])],
    ["rename", [], op.rename(A, at(5), "item-milk", "Whole milk")],
    ["combine", [], op.combine(A, at(5), "item-oat", "item-milk")],
    ["dont-suggest", [], op.dontSuggest(A, at(5), "item-milk", true)],
    ["set-store", [], op.setStore(A, at(5), "item-milk", "builtin-target")],
    ["store-add", [], op.storeAdd(A, at(5), "corner", "Corner Shop")],
    [
      "store-rename",
      [op.storeAdd(B, at(4), "corner", "Corner Shop")],
      op.storeRename(A, at(5), "corner", "Corner Market"),
    ],
    ["store-rename of a built-in", [], op.storeRename(A, at(5), "builtin-target", "Costco")],
    [
      "store-remove",
      [op.storeAdd(B, at(4), "corner", "Corner Shop")],
      op.storeRemove(A, at(5), "corner"),
    ],
    ["store-remove of a built-in", [], op.storeRemove(A, at(5), "builtin-drugstore")],
    [
      "add of typed text with a store",
      [],
      op.addTyped(A, at(5), "a9", "item-rice", "Rice", { storeId: "builtin-target" }),
    ],
  ];

  for (const [name, setup, queued] of cases) {
    it(`${name}: replaying it over rows that already include it changes nothing`, () => {
      const r = ready(setup);
      r.serve([queued]);
      r.round();
      const { rows, view } = rowsAndView(r.state, queued);
      expect(view).toBe(rows);
    });
  }

  it("the two known exceptions are exactly the cases the server's log dedupe exists for", () => {
    // A rename of an item that has been combined away, replayed, renames the survivor.
    const r = ready([]);
    const rename = op.rename(A, at(5), "item-oat", "Oat drink");
    r.serve([rename, op.combine(A, at(6), "item-oat", "item-milk")]);
    r.round();
    const { rows, view } = rowsAndView(r.state, rename);
    expect(view).not.toBe(rows);
    // ... which the server never does, because its log already holds the operation ID.
    const server = r.server;
    const before = JSON.stringify(server.snapshot());
    r.serve([rename]);
    expect(JSON.stringify(server.snapshot())).toBe(before);
  });

  it("a clamped stamp changes only stamps in the replayed view, never a value", () => {
    const r = ready([]);
    const edit = op.edit(B, NOW + 3_600_000, ["a1"], { note: "fast clock" });
    r.serve([edit]);
    r.round();
    r.state.enqueue(edit);
    const view = buildView(r.state).input();
    const replayed = view.adds.find((a) => a.id === "a1") as AddRow;
    const stored = r.state.getAdd("a1") as AddRow;
    expect(replayed.note).toBe(stored.note);
    expect({ ...replayed, noteStamp: "" }).toEqual({ ...stored, noteStamp: "" });
    expect(replayed.noteStamp).not.toBe(stored.noteStamp);
  });
});

describe("stores in the phone's merge and view", () => {
  it("a pulled store row is stored, and the view carries it with the queue replayed on top", () => {
    const { state, server, serve, round } = rig();
    serve([op.storeAdd(B, at(1), "corner", "Corner Shop")]);
    round();
    expect(state.getStore("corner")).toMatchObject({ name: "Corner Shop", removedStamp: null });
    state.enqueue(op.storeRename(A, at(5), "corner", "Corner Market"));
    state.enqueue(op.storeRename(A, at(6), "builtin-target", "Costco"));
    const view = buildView(state).store;
    expect(
      view
        .listStores()
        .map((r) => [r.id, r.name])
        .sort(),
    ).toEqual([
      ["builtin-target", "Costco"],
      ["corner", "Corner Market"],
    ]);
    // The server rows are not touched by the replay.
    expect(state.getStore("corner")?.name).toBe("Corner Shop");
    expect(state.getStore("builtin-target")).toBeUndefined();
    expect(server.getStore("corner")?.name).toBe("Corner Shop");
  });

  it("a store row's stamps, and an item's store stamp, are folded into the clock", () => {
    for (const ahead of [
      [op.storeAdd(B, at(40), "corner", "Corner Shop")],
      [op.storeRemove(B, at(40), "builtin-target")],
      [
        op.addTyped(B, at(1), "a1", "item-milk", "Milk"),
        op.setStore(B, at(40), "item-milk", "builtin-target"),
      ],
    ]) {
      const { state, server, serve } = rig();
      serve(ahead);
      const response = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: at(10) }));
      mergeResponse(state, response);
      expect(state.getClock().ms).toBe(at(40));
    }
  });

  it("an epoch change drops the store rows with the others and keeps the queue", () => {
    const { state, server, serve, round } = rig();
    serve([op.storeAdd(B, at(1), "corner", "Corner Shop")]);
    round();
    expect(state.listStores()).toHaveLength(1);
    state.enqueue(op.storeAdd(A, at(2), "other", "Other Shop"));
    mergeResponse(state, { kind: "epoch-changed", epoch: "epoch-2" });
    expect(state.listStores()).toEqual([]);
    expect(state.getQueue()).toHaveLength(1);
    expect(server.getEpoch()).toBe("epoch-1");
  });

  it("a store operation the server did not apply leaves the queue as a mark naming the owner or the limit", () => {
    const { state, server, serve, round } = rig();
    serve([op.storeAdd(B, at(1), "corner", "Corner Shop")]);
    round();
    const taken = op.storeAdd(A, at(5), "other", "corner shop");
    const renamed = op.storeRename(A, at(6), "builtin-target", "CORNER SHOP");
    const fine = op.storeAdd(A, at(7), "fresh", "Fresh Market");
    for (const next of [taken, renamed, fine]) state.enqueue(next);
    const { result } = round();
    expect(result).toMatchObject({ kind: "ok", answered: 3 });
    expect(state.getQueue()).toEqual([]);
    const marks = state.getMarks();
    expect(marks.find((m) => m.opId === taken.id)).toMatchObject({
      outcome: "not-applied",
      reason: "store-name-taken",
      ownerStoreId: "corner",
    });
    expect(marks.find((m) => m.opId === renamed.id)).toMatchObject({
      outcome: "not-applied",
      reason: "store-name-taken",
      ownerStoreId: "corner",
    });
    expect(marks.find((m) => m.opId === fine.id)).toBeUndefined();
    expect(state.getStore("fresh")).toBeDefined();
    expect(server.getStore("other")).toBeUndefined();
  });

  it("a store-limit refusal is a mark too, including through an 'already applied' answer", () => {
    const { state, server, serve, round } = rig();
    for (let n = 0; n < 27; n++) serve([op.storeAdd(B, at(n), `s-${n}`, `Store ${n}`)]);
    round();
    const over = op.storeAdd(A, at(50), "one-more", "One More");
    state.enqueue(over);
    // The first answer is lost: the server applied it, the phone never heard.
    applySync(server, buildRequest(state, { deviceId: A }), { now: NOW });
    const { response } = round();
    expect(ok(response).outcomes[0]).toMatchObject({ status: "already-applied" });
    expect(state.getMarks()).toHaveLength(1);
    expect(state.getMarks()[0]).toMatchObject({
      outcome: "not-applied",
      reason: "store-limit",
      limit: "live",
    });
    expect(state.getQueue()).toEqual([]);
  });

  it("a store-limit refusal is understood whatever its limit says, and the mark carries it", () => {
    const { state, server } = rig();
    const queued = op.storeAdd(A, at(1), "one", "One");
    state.enqueue(queued);
    const real = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    const future = {
      opId: queued.id,
      status: "not-applied",
      reason: "store-limit",
      limit: "something-new",
    } as unknown as SyncOk["outcomes"][number];
    expect(mergeResponse(state, { ...real, outcomes: [future] })).toMatchObject({ kind: "ok" });
    expect(state.getMarks()[0]).toMatchObject({ reason: "store-limit", limit: "something-new" });
    expect(state.getQueue()).toEqual([]);
  });

  it("a not-applied outcome with no reason is an item name-taken refusal, as it was before reasons", () => {
    const { state, server } = rig();
    const queued = op.rename(A, at(1), "item-milk", "Oat milk");
    state.enqueue(queued);
    const real = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    const old = {
      opId: queued.id,
      status: "not-applied",
      ownerItemId: "item-oat",
    } as unknown as SyncOk["outcomes"][number];
    expect(mergeResponse(state, { ...real, outcomes: [old] })).toMatchObject({ kind: "ok" });
    expect(state.getMarks()).toEqual([
      { opId: queued.id, op: queued, outcome: "not-applied", ownerItemId: "item-oat" },
    ]);
    expect(state.getQueue()).toEqual([]);
  });

  it("a refusal for a reason this version does not know changes nothing and asks for an update", () => {
    const { state, server } = rig();
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const real = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    const unknown = {
      opId: "x",
      status: "not-applied",
      reason: "something-new",
    } as unknown as SyncOk["outcomes"][number];
    expect(mergeResponse(state, { ...real, outcomes: [unknown, ...real.outcomes] })).toEqual({
      kind: "update-required",
    });
    expect(state.getStatus()).toBe("update-required");
    expect(state.getQueue()).toHaveLength(1);
    const wrapped = {
      opId: "y",
      status: "already-applied",
      original: { status: "not-applied", reason: "something-new" },
    } as unknown as SyncOk["outcomes"][number];
    expect(mergeResponse(state, { ...real, outcomes: [wrapped] })).toEqual({
      kind: "update-required",
    });
  });

  it("an outcome of a status this version does not know, direct or wrapped, changes nothing", () => {
    const { state, server } = rig();
    state.enqueue(op.addTyped(A, at(1), "a1", "item-milk", "Milk"));
    const real = ok(applySync(server, buildRequest(state, { deviceId: A }), { now: NOW }));
    const queuedId = state.getQueue()[0]?.id as string;
    const direct = { opId: queuedId, status: "some-future-status" };
    const wrapped = {
      opId: queuedId,
      status: "already-applied",
      original: { status: "some-future-status" },
    };
    for (const outcome of [direct, wrapped]) {
      expect(
        mergeResponse(state, {
          ...real,
          outcomes: [outcome as unknown as SyncOk["outcomes"][number]],
        }),
      ).toEqual({ kind: "update-required" });
      expect(state.getStatus()).toBe("update-required");
      expect(state.getQueue()).toHaveLength(1);
      expect(state.getCursor()).toBe(0);
    }
  });
});

describe("the overlay store", () => {
  function base() {
    const state = new MemoryClientState();
    state.putItem({
      id: "x",
      name: "Oat milk",
      nameStamp: "s",
      key: "oat milk",
      extraKeys: ["oat drink"],
      dontSuggest: false,
      dontSuggestStamp: "",
    });
    state.putItem({
      id: "y",
      name: "Milk",
      nameStamp: "s",
      key: "milk",
      extraKeys: [],
      dontSuggest: false,
      dontSuggestStamp: "",
    });
    state.putPointer({ id: "p", target: "x" });
    return state;
  }

  it("reads through to the base and keeps writes to itself", () => {
    const state = base();
    const overlay = new OverlayStore(state);
    expect(overlay.getItem("x")?.name).toBe("Oat milk");
    overlay.putItem({
      ...(overlay.getItem("x") as ItemRow),
      name: "Oat",
      key: "oat",
      extraKeys: [],
    });
    expect(overlay.getItem("x")?.name).toBe("Oat");
    expect(state.getItem("x")?.name).toBe("Oat milk");
    expect(overlay.getKeyOwner("oat")).toBe("x");
    expect(overlay.getKeyOwner("oat milk")).toBeUndefined();
    expect(overlay.getKeyOwner("oat drink")).toBeUndefined();
    expect(state.getKeyOwner("oat milk")).toBe("x");
  });

  it("store rows read through to the base, a put shadows it, the list merges both, and restore undoes it", () => {
    const state = base();
    state.putStore({ id: "corner", name: "Corner Shop", nameStamp: "s1", removedStamp: null });
    const overlay = new OverlayStore(state);
    const saved = overlay.save();
    expect(overlay.getStore("corner")?.name).toBe("Corner Shop");
    overlay.putStore({ id: "corner", name: "Corner Market", nameStamp: "s2", removedStamp: null });
    overlay.putStore({ id: "builtin-target", name: "Target", nameStamp: "", removedStamp: "r" });
    expect(overlay.getStore("corner")?.name).toBe("Corner Market");
    expect(state.getStore("corner")?.name).toBe("Corner Shop");
    expect(state.getStore("builtin-target")).toBeUndefined();
    expect(
      overlay
        .listStores()
        .map((r) => r.id)
        .sort(),
    ).toEqual(["builtin-target", "corner"]);
    overlay.restore(saved);
    expect(overlay.getStore("corner")?.name).toBe("Corner Shop");
    expect(overlay.getStore("builtin-target")).toBeUndefined();
  });

  it("a removed item hides the base's row and releases its keys; a pointer put for the ID replaces it in the lists", () => {
    const state = base();
    const overlay = new OverlayStore(state);
    overlay.removeItem("x");
    overlay.putPointer({ id: "x", target: "y" });
    expect(overlay.getItem("x")).toBeUndefined();
    expect(overlay.getKeyOwner("oat drink")).toBeUndefined();
    expect(overlay.listItems().map((i) => i.id)).toEqual(["y"]);
    expect(
      overlay
        .listPointers()
        .map((p) => `${p.id}>${p.target}`)
        .sort(),
    ).toEqual(["p>x", "x>y"]);
    expect(overlay.pointersTo("x")).toEqual(["p"]);
    expect(overlay.pointersTo("y")).toEqual(["x"]);
    overlay.putPointer({ id: "p", target: "y" });
    expect(overlay.pointersTo("x")).toEqual([]);
    expect([...overlay.pointersTo("y")].sort()).toEqual(["p", "x"]);
    expect(state.pointersTo("x")).toEqual(["p"]);
  });

  it("a put by another item of a key the base item holds takes it, and the base item's removal does not take it back", () => {
    const state = base();
    const overlay = new OverlayStore(state);
    overlay.putItem({
      id: "z",
      name: "Drink",
      nameStamp: "s",
      key: "drink",
      extraKeys: ["oat drink"],
      dontSuggest: false,
      dontSuggestStamp: "",
    });
    expect(overlay.getKeyOwner("oat drink")).toBe("z");
    overlay.removeItem("x");
    expect(overlay.getKeyOwner("oat drink")).toBe("z");
    expect(overlay.getKeyOwner("oat milk")).toBeUndefined();
  });

  it("restore undoes everything written since save", () => {
    const state = base();
    const overlay = new OverlayStore(state);
    overlay.removeItem("y");
    const saved = overlay.save();
    overlay.removeItem("x");
    overlay.putPointer({ id: "q", target: "y" });
    overlay.restore(saved);
    expect(overlay.getItem("x")).toBeDefined();
    expect(overlay.getItem("y")).toBeUndefined();
    expect(overlay.getPointer("q")).toBeUndefined();
  });
});

describe("an item row that arrives by sync under a different key", () => {
  const row = (id: string, key: string): ItemRow => ({ ...itemRow(id, key), key });

  /** The server changes these rows, in this order, and the phone pulls them in one page. */
  function pull(
    before: ItemRow[],
    after: ItemRow[],
  ): { state: MemoryClientState; overlay: OverlayStore } {
    const { server, state, round } = rig();
    for (const item of before) {
      server.putItem(item);
      server.recordRowChange("item", item.id, server.nextSequence());
    }
    round();
    for (const item of after) {
      server.putItem(item);
      server.recordRowChange("item", item.id, server.nextSequence());
    }
    expect(round().result).toMatchObject({ kind: "ok", more: false });
    return { state, overlay: new OverlayStore(state) };
  }

  it("is found under the new key and no longer under the old one, in the base and in the overlay", () => {
    const { state, overlay } = pull([row("i1", "kiwis")], [row("i1", "kiwy")]);
    for (const store of [state, overlay]) {
      expect(store.getKeyOwner("kiwis")).toBeUndefined();
      expect(store.getKeyOwner("kiwy")).toBe("i1");
    }
    // The overlay also holds up when the replay itself re-puts the row under the old key.
    overlay.putItem(row("i1", "kiwis"));
    expect(overlay.getKeyOwner("kiwy")).toBeUndefined();
    expect(overlay.getKeyOwner("kiwis")).toBe("i1");
    expect(state.getKeyOwner("kiwy")).toBe("i1");
  });

  for (const order of [
    ["a", "b"],
    ["b", "a"],
  ] as const) {
    it(`two items that swap keys in one page, rows in the order ${order.join(" then ")}, own each other's key`, () => {
      const swapped = { a: row("a", "y"), b: row("b", "x") };
      const { state, overlay } = pull(
        [row("a", "x"), row("b", "y")],
        order.map((id) => swapped[id]),
      );
      for (const store of [state, overlay]) {
        expect(store.getKeyOwner("x")).toBe("b");
        expect(store.getKeyOwner("y")).toBe("a");
      }
    });
  }
});

describe("a request carries the household the phone is bound to", () => {
  it("is empty before the phone has learned its household, and the household afterwards", () => {
    const state = new MemoryClientState();
    expect(buildRequest(state, { deviceId: A }).householdId).toBe("");
    state.bindHousehold("household-a");
    expect(buildRequest(state, { deviceId: A }).householdId).toBe("household-a");
  });
});

describe("mergeResponse: wrong-household", () => {
  const wrong = (householdId: string): SyncResponse => ({ kind: "wrong-household", householdId });
  const queuedOp = () => op.addTyped(A, NOW, "add-1", "item-1", "Oat milk");

  it("binds a phone that has no household: keeps rows and queue, stamps the queue", () => {
    const state = new MemoryClientState();
    state.enqueue(queuedOp());
    state.setEpoch("epoch-1");
    state.setCursor(3);
    expect(mergeResponse(state, wrong("household-a"))).toEqual({
      kind: "wrong-household",
      householdId: "household-a",
      change: "bound",
    });
    expect(state.getHouseholdId()).toBe("household-a");
    expect(state.getQueue()).toHaveLength(1);
    expect(state.getEpoch()).toBe("epoch-1");
    expect(state.getCursor()).toBe(3);
  });

  it("starts a phone bound elsewhere over: unlike epoch-changed, the queue does NOT survive", () => {
    const state = new MemoryClientState();
    state.bindHousehold("household-a");
    state.enqueue(queuedOp());
    state.setEpoch("epoch-1");
    state.setCursor(3);
    state.setInitialised(true);
    expect(mergeResponse(state, wrong("household-b"))).toMatchObject({ change: "rebound" });
    expect(state.getHouseholdId()).toBe("household-b");
    expect(state.getQueue()).toEqual([]);
    expect(state.getEpoch()).toBe("");
    expect(state.getCursor()).toBe(0);
    expect(state.isInitialised()).toBe(false);
    // Contrast: an epoch change of the same household keeps the queue for the new data.
    const same = new MemoryClientState();
    same.bindHousehold("household-a");
    same.enqueue(queuedOp());
    same.setEpoch("epoch-1");
    expect(mergeResponse(same, { kind: "epoch-changed", epoch: "epoch-2" }).kind).toBe(
      "epoch-changed",
    );
    expect(same.getQueue()).toHaveLength(1);
  });

  it("names the household the phone already has: nothing changes", () => {
    const state = new MemoryClientState();
    state.bindHousehold("household-a");
    state.enqueue(queuedOp());
    expect(mergeResponse(state, wrong("household-a"))).toMatchObject({ change: "same" });
    expect(state.getQueue()).toHaveLength(1);
  });

  it("never binds to an empty id", () => {
    const state = new MemoryClientState();
    expect(mergeResponse(state, wrong(""))).toMatchObject({ change: "same" });
    expect(state.getHouseholdId()).toBe("");
  });
});
