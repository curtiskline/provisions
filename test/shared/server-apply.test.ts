import { describe, expect, it } from "vitest";
import { absorbStamp, INITIAL_CLOCK, issueStamp } from "../../shared/clock.ts";
import { MAX_PAGE_SIZE } from "../../shared/limits.ts";
import type { AddRow, ItemRow } from "../../shared/model.ts";
import { NORMALIZE_VERSION } from "../../shared/normalize.ts";
import type { Op } from "../../shared/ops.ts";
import {
  MIN_SUPPORTED_PROTOCOL,
  PROTOCOL_VERSION,
  parseSyncRequest,
  type SyncOk,
  type SyncRequest,
  type SyncResponse,
} from "../../shared/protocol.ts";
import { applySync, serverStampAt } from "../../shared/server-apply.ts";
import { MemoryServerStore } from "./memory-server-store.ts";
import { MemoryStore } from "./memory-store.ts";
import { op, stampAt } from "./op-helpers.ts";
import { describeServerStoreContract } from "./server-store-contract.ts";
import { describeStoreContract } from "./store-contract.ts";

const A = "device-a";
const B = "device-b";
const NOW = 1_800_000_000_000;
const at = (seconds: number) => NOW + seconds * 1000;

describeStoreContract("MemoryServerStore", () => new MemoryServerStore());
describeServerStoreContract("MemoryServerStore", () => new MemoryServerStore());

function request(operations: Op[], extra: Partial<SyncRequest> = {}): SyncRequest {
  return {
    protocol: PROTOCOL_VERSION,
    epoch: "epoch-1",
    deviceId: A,
    householdId: "",
    operations,
    cursor: 0,
    ...extra,
  };
}

function serve(store: MemoryServerStore, ops: Op[], extra: Partial<SyncRequest> = {}): SyncOk {
  const response = applySync(store, request(ops, extra), { now: NOW });
  if (response.kind !== "ok") throw new Error(`expected ok, got ${response.kind}`);
  return response;
}

function expectNothingApplied(store: MemoryServerStore): void {
  expect(store.logEntries()).toEqual([]);
  expect(store.readChanges(0, 100)).toEqual([]);
  expect(store.snapshot().adds).toEqual([]);
}

describe("the protocol version", () => {
  it("is pinned to the match-key rules, so a normalisation change needs a deliberate protocol decision", () => {
    // Written as a literal on purpose: if this fails, the matching rules changed.
    expect(
      NORMALIZE_VERSION,
      "A change to the matching rules needs a decision about PROTOCOL_VERSION, MIN_SUPPORTED_PROTOCOL and re-keying stored items.",
    ).toBe(2);
    // Version 3 added stores. A phone on version 2 cannot show or keep store rows, so it must update
    // (and keeps its queue). Version 2 itself was the matching rules change. Version 4 binds a
    // phone to its household: a phone on version 3 does not say which, so it must update too.
    expect(PROTOCOL_VERSION).toBe(4);
    expect(MIN_SUPPORTED_PROTOCOL).toBe(4);
    expect(MIN_SUPPORTED_PROTOCOL).toBeLessThanOrEqual(PROTOCOL_VERSION);
  });
});

describe("refusing a request (nothing applied)", () => {
  const first = () => op.addTyped(A, at(1), "a1", "item-milk", "Milk");

  it("a protocol version below the floor returns update required", () => {
    const store = new MemoryServerStore();
    const response = applySync(
      store,
      request([first()], { protocol: MIN_SUPPORTED_PROTOCOL - 1 }),
      {
        now: NOW,
      },
    );
    expect(response).toEqual({ kind: "update-required", minProtocol: MIN_SUPPORTED_PROTOCOL });
    expectNothingApplied(store);
  });

  it("a protocol 2 or 3 request gets update-required and nothing it sent is applied or logged", () => {
    for (const protocol of [2, 3]) {
      const store = new MemoryServerStore();
      const response = applySync(store, request([first()], { protocol }), { now: NOW });
      expect(response).toEqual({ kind: "update-required", minProtocol: 4 });
      expectNothingApplied(store);
    }
  });

  it("a protocol version above this server's own applies and logs nothing and tells the phone to retry", () => {
    const store = new MemoryServerStore();
    const response = applySync(store, request([first()], { protocol: PROTOCOL_VERSION + 1 }), {
      now: NOW,
    });
    expect(response).toEqual({ kind: "server-problem", reason: "unavailable" });
    expectNothingApplied(store);
  });

  it("an empty or importing object returns a server problem", () => {
    for (const state of ["empty", "importing"] as const) {
      const store = new MemoryServerStore();
      store.state = state;
      const response = applySync(store, request([first()]), { now: NOW });
      expect(response).toEqual({ kind: "server-problem", reason: state });
      expectNothingApplied(store);
    }
  });

  it("a stale epoch applies nothing and is told the new epoch", () => {
    const store = new MemoryServerStore();
    const response = applySync(store, request([first()], { epoch: "old-epoch" }), { now: NOW });
    expect(response).toEqual({ kind: "epoch-changed", epoch: "epoch-1" });
    expectNothingApplied(store);
  });

  it("a phone that has never met the server (no epoch yet) is told the epoch too", () => {
    const store = new MemoryServerStore();
    expect(applySync(store, request([first()], { epoch: "" }), { now: NOW })).toEqual({
      kind: "epoch-changed",
      epoch: "epoch-1",
    });
  });

  it("more operations than the limit are refused with the limit, nothing applied", () => {
    const store = new MemoryServerStore();
    const many = Array.from({ length: 101 }, (_, i) => op.edit(A, at(i), ["a1"], { note: "x" }));
    const response = applySync(store, request(many), { now: NOW });
    expect(response).toEqual({ kind: "too-many-operations", maxOperations: 100 });
    expectNothingApplied(store);
  });

  it("a body over the byte limit is refused with the limit, nothing applied", () => {
    const store = new MemoryServerStore();
    const response = applySync(store, request([first()]), { now: NOW, bodyBytes: 10_000_000 });
    expect(response).toEqual({ kind: "too-large", maxBodyBytes: 256 * 1024 });
    expectNothingApplied(store);
  });

  it("checks the version before the state, and the state before the epoch", () => {
    const store = new MemoryServerStore();
    store.state = "importing";
    const response = applySync(store, request([], { protocol: 0, epoch: "x" }), { now: NOW });
    expect(response.kind).toBe("update-required");
    expect(applySync(store, request([], { epoch: "x" }), { now: NOW }).kind).toBe("server-problem");
  });
});

describe("a phone whose clock is far ahead of the server's", () => {
  const HOUR = 3_600_000;
  const note = (store: MemoryServerStore) => (store.getAdd("a1") as AddRow).note;
  const name = (store: MemoryServerStore) => (store.getItem("item-milk") as ItemRow).name;

  /** The offline session the review reproduced: add, rename, then two note edits. */
  function session(ahead: number): Op[] {
    const t = (seconds: number) => NOW + ahead + seconds * 1000;
    return [
      op.addTyped(A, t(1), "a1", "item-milk", "Milk"),
      op.rename(A, t(2), "item-milk", "Whole milk"),
      op.edit(A, t(3), ["a1"], { note: "2" }),
      op.edit(A, t(4), ["a1"], { note: "3" }),
    ];
  }

  it("keeps every edit in order at 30, 40 and 96 hours ahead", () => {
    for (const hours of [30, 40, 96]) {
      const store = new MemoryServerStore();
      serve(store, session(hours * HOUR));
      expect(name(store), `${hours} hours`).toBe("Whole milk");
      expect(note(store), `${hours} hours`).toBe("3");
    }
  });

  it("keeps the order between unsaturated and saturated stamps in one request", () => {
    const store = new MemoryServerStore();
    const t = (hours: number, seconds: number) => NOW + hours * HOUR + seconds * 1000;
    serve(store, [
      op.addTyped(A, t(1, 0), "a1", "item-milk", "Milk"),
      op.edit(A, t(2, 0), ["a1"], { note: "near" }),
      op.edit(A, t(40, 0), ["a1"], { note: "far" }),
      op.edit(A, t(41, 0), ["a1"], { note: "farther" }),
    ]);
    expect(note(store)).toBe("farther");
  });

  it("keeps the order across requests from the same phone while its clock is still wrong", () => {
    const store = new MemoryServerStore();
    const all = session(96 * HOUR);
    const later = (extra: Op[], now: number) => applySync(store, request(extra), { now }) as SyncOk;
    later(all.slice(0, 2), NOW);
    later(all.slice(2, 3), NOW + 1000);
    later(all.slice(3), NOW + 2000);
    expect(name(store)).toBe("Whole milk");
    expect(note(store)).toBe("3");
  });

  it("is still beaten by a phone with a correct clock that has seen its edits", () => {
    const store = new MemoryServerStore();
    serve(store, session(96 * HOUR));
    const stored = store.getAdd("a1") as AddRow;
    // The second phone pulls the row, folds its stamps into its clock, then edits.
    const clock = absorbStamp(INITIAL_CLOCK, stored.noteStamp);
    const stamp = issueStamp(clock, NOW + 60_000, B).stamp;
    const edit = { ...op.edit(B, NOW + 60_000, ["a1"], { note: "mine" }), stamp };
    serve(store, [edit], { deviceId: B });
    expect(note(store)).toBe("mine");
  });
});

describe("parseSyncRequest", () => {
  it("accepts a well-formed envelope and rejects the rest", () => {
    const good = request([]);
    expect(parseSyncRequest(JSON.parse(JSON.stringify(good)))).toEqual(good);
    expect(parseSyncRequest(null)).toBeNull();
    expect(parseSyncRequest([])).toBeNull();
    expect(parseSyncRequest({ ...good, protocol: "1" })).toBeNull();
    expect(parseSyncRequest({ ...good, epoch: 3 })).toBeNull();
    expect(parseSyncRequest({ ...good, deviceId: "" })).toBeNull();
    expect(parseSyncRequest({ ...good, operations: "x" })).toBeNull();
    expect(parseSyncRequest({ ...good, cursor: -1 })).toBeNull();
    expect(parseSyncRequest({ ...good, cursor: 1.5 })).toBeNull();
    expect(parseSyncRequest({ ...good, pageSize: "10" })).toBeNull();
  });
});

describe("applying a batch", () => {
  it("answers each operation in order, stores rows with increasing sequences, and logs every operation", () => {
    const store = new MemoryServerStore();
    const ops = [
      op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
      op.add(A, at(2), "a2", "item-milk"),
      op.check(A, at(3), ["a1", "a2"]),
    ];
    const response = serve(store, ops);
    expect(response.outcomes).toEqual(ops.map((o) => ({ opId: o.id, status: "applied" })));
    const sequences = response.rows.length;
    expect(sequences).toBe(3); // item, a1, a2 (the check rewrote both adds, so they moved later)
    expect(store.logEntries().map((e) => e.opId)).toEqual(ops.map((o) => o.id));
    const logSequences = store.logEntries().map((e) => e.sequence);
    expect([...logSequences].sort((a, b) => a - b)).toEqual(logSequences);
    expect(new Set(logSequences).size).toBe(3);
    expect(store.getLogEntry(ops[0]?.id as string)?.op).toEqual(ops[0]);
  });

  it("the pull page reflects the operations just applied, so one round trip converges", () => {
    const store = new MemoryServerStore();
    const response = serve(store, [op.addTyped(A, at(1), "a1", "item-milk", "Milk")]);
    const tables = response.rows.map((r) => r.table).sort();
    expect(tables).toEqual(["add", "item"]);
    expect(response.more).toBe(false);
    expect(response.cursor).toBe(Math.max(...store.readChanges(0, 10).map((c) => c.sequence)));
    expect(response.baseCursor).toBe(0);
    expect(response.epoch).toBe("epoch-1");
    expect(response.serverStamp).toBe(serverStampAt(NOW));
  });

  it("an operation that changes nothing is applied, takes a log position and writes no rows", () => {
    const store = new MemoryServerStore();
    const stray = op.edit(A, at(1), ["nobody"], { note: "x" });
    const response = serve(store, [stray]);
    expect(response.outcomes).toEqual([{ opId: stray.id, status: "applied" }]);
    expect(response.rows).toEqual([]);
    expect(store.getLogEntry(stray.id)?.sequence).toBeGreaterThan(0);
  });

  it("a response is plain JSON", () => {
    const store = new MemoryServerStore();
    const response = serve(store, [op.addTyped(A, at(1), "a1", "item-milk", "Milk")]);
    expect(JSON.parse(JSON.stringify(response))).toEqual(response);
  });

  it("an operation on a row an earlier operation in the same request created sees it", () => {
    const store = new MemoryServerStore();
    const ops = [op.addTyped(A, at(1), "a1", "item-milk", "Milk"), op.remove(A, at(2), ["a1"])];
    serve(store, ops);
    expect((store.getAdd("a1") as AddRow).removedStamp).not.toBeNull();
  });
});

describe("deduplication by operation ID", () => {
  it("an operation delivered twice is applied once and answered already-applied", () => {
    const store = new MemoryServerStore();
    const ops = [op.addTyped(A, at(1), "a1", "item-milk", "Milk"), op.check(A, at(2), ["a1"])];
    serve(store, ops);
    const before = JSON.stringify([store.snapshot(), store.logEntries(), store.head()]);
    const again = serve(store, ops);
    expect(again.outcomes).toEqual(
      ops.map((o) => ({ opId: o.id, status: "already-applied", original: { status: "applied" } })),
    );
    expect(JSON.stringify([store.snapshot(), store.logEntries(), store.head()])).toBe(before);
    expect(again.rows).toHaveLength(2);
  });

  it("the same operation twice in one request is applied once", () => {
    const store = new MemoryServerStore();
    const add = op.addTyped(A, at(1), "a1", "item-milk", "Milk");
    const response = serve(store, [add, add]);
    expect(response.outcomes.map((o) => o.status)).toEqual(["applied", "already-applied"]);
  });

  it("a retried rename that collided is answered with the original outcome, naming the owner", () => {
    const store = new MemoryServerStore();
    serve(store, [
      op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(B, at(1), "a2", "item-oat", "Oat milk"),
    ]);
    const rename = op.rename(A, at(5), "item-milk", "Oat milk");
    const first = serve(store, [rename]);
    expect(first.outcomes[0]).toEqual({
      opId: rename.id,
      status: "not-applied",
      reason: "name-taken",
      ownerItemId: "item-oat",
    });
    const retry = serve(store, [rename]);
    expect(retry.outcomes[0]).toEqual({
      opId: rename.id,
      status: "already-applied",
      original: { status: "not-applied", reason: "name-taken", ownerItemId: "item-oat" },
    });
    expect((store.getItem("item-milk") as ItemRow).name).toBe("Milk");
  });

  it("operations queued under protocol 2 and sent inside a protocol 4 request are applied (the gate is per request)", () => {
    const store = new MemoryServerStore();
    const queued = [
      { ...op.addTyped(A, at(1), "a1", "item-milk", "Milk"), protocol: 2 },
      { ...op.rename(A, at(2), "item-milk", "Whole milk"), protocol: 2 },
      { ...op.dontSuggest(A, at(3), "item-milk", true), protocol: 2 },
    ] as Op[];
    const response = serve(store, queued, { protocol: 4 });
    expect(response.outcomes.map((o) => o.status)).toEqual(["applied", "applied", "applied"]);
    expect(store.getItem("item-milk")).toMatchObject({ name: "Whole milk", dontSuggest: true });
    expect(store.logEntries().map((entry) => entry.op?.protocol)).toEqual([2, 2, 2]);
  });

  it("a retried store-add that was not applied is answered with the original reason, and logs one entry", () => {
    const store = new MemoryServerStore();
    serve(store, [op.storeAdd(A, at(1), "corner", "Corner Shop")]);
    const clash = op.storeAdd(B, at(2), "other", "corner shop");
    const first = serve(store, [clash]);
    expect(first.outcomes[0]).toEqual({
      opId: clash.id,
      status: "not-applied",
      reason: "store-name-taken",
      ownerStoreId: "corner",
    });
    expect(first.rows.map((r) => r.table)).toEqual(["store"]);
    const retry = serve(store, [clash]);
    expect(retry.outcomes[0]).toEqual({
      opId: clash.id,
      status: "already-applied",
      original: { status: "not-applied", reason: "store-name-taken", ownerStoreId: "corner" },
    });
    expect(store.getStore("other")).toBeUndefined();
    expect(store.logEntries().filter((e) => e.opId === clash.id)).toHaveLength(1);
  });

  it("a store-limit refusal is logged and retried the same way", () => {
    const store = new MemoryServerStore();
    for (let n = 0; n < 27; n++) serve(store, [op.storeAdd(A, at(n), `s-${n}`, `Store ${n}`)]);
    const over = op.storeAdd(A, at(50), "one-more", "One More");
    expect(serve(store, [over]).outcomes[0]).toEqual({
      opId: over.id,
      status: "not-applied",
      reason: "store-limit",
      limit: "live",
    });
    expect(serve(store, [over]).outcomes[0]).toEqual({
      opId: over.id,
      status: "already-applied",
      original: { status: "not-applied", reason: "store-limit", limit: "live" },
    });
  });

  it("store operations are reduced, logged and pulled like the others; an invalid one is quarantined", () => {
    const store = new MemoryServerStore();
    const bad = op.storeRemove(A, at(3), "builtin-grocery");
    const response = serve(store, [
      op.storeAdd(A, at(1), "corner", "Corner Shop"),
      op.addTyped(A, at(2), "a1", "item-milk", "Milk", { storeId: "corner" }),
      bad,
      op.setStore(A, at(4), "item-milk", "builtin-target"),
    ]);
    expect(response.outcomes.map((o) => o.status)).toEqual([
      "applied",
      "applied",
      "quarantined",
      "applied",
    ]);
    expect(store.getLogEntry(bad.id)?.outcome).toEqual({ status: "quarantined", code: "invalid" });
    expect(response.rows.map((r) => r.table).sort()).toEqual(["add", "item", "store"]);
    expect(store.getItem("item-milk")?.storeId).toBe("builtin-target");
  });

  it("a rename that was not applied is not tried again later, even after the owner moves on", () => {
    const store = new MemoryServerStore();
    serve(store, [
      op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
      op.addTyped(B, at(1), "a2", "item-oat", "Oat milk"),
    ]);
    const rename = op.rename(A, at(5), "item-milk", "Oat milk");
    serve(store, [rename, op.rename(B, at(6), "item-oat", "Oats")]);
    serve(store, [rename]);
    expect((store.getItem("item-milk") as ItemRow).name).toBe("Milk");
  });

  it("a rename re-delivered after its item was combined away does not rename the survivor", () => {
    const store = new MemoryServerStore();
    serve(store, [
      op.addTyped(A, at(1), "a1", "item-x", "Flour"),
      op.addTyped(A, at(1), "a2", "item-y", "Plain flour"),
    ]);
    const rename = op.rename(A, at(5), "item-x", "White flour");
    serve(store, [rename, op.combine(A, at(6), "item-x", "item-y")]);
    const before = JSON.stringify(store.snapshot());
    serve(store, [rename]);
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("a quarantined operation delivered again is answered with its quarantine", () => {
    const store = new MemoryServerStore();
    const bad = op.edit(A, at(1), ["a1"], { note: "n".repeat(501) });
    expect(serve(store, [bad]).outcomes[0]).toEqual({
      opId: bad.id,
      status: "quarantined",
      code: "invalid",
    });
    expect(serve(store, [bad]).outcomes[0]).toEqual({
      opId: bad.id,
      status: "already-applied",
      original: { status: "quarantined", code: "invalid" },
    });
  });
});

describe("quarantine", () => {
  it("the fourth of ten operations cannot be applied: it is quarantined, the other nine apply", () => {
    const store = new MemoryServerStore();
    const ops: Op[] = [op.addTyped(A, at(1), "a1", "item-milk", "Milk")];
    for (let i = 2; i <= 10; i++) {
      ops.push(
        i === 4
          ? op.edit(A, at(i), ["a1"], { note: "n".repeat(501) })
          : op.edit(A, at(i), ["a1"], { note: `note ${i}` }),
      );
    }
    const response = serve(store, ops);
    expect(response.outcomes.map((o) => o.status)).toEqual([
      "applied",
      "applied",
      "applied",
      "quarantined",
      "applied",
      "applied",
      "applied",
      "applied",
      "applied",
      "applied",
    ]);
    expect(response.outcomes[3]).toEqual({
      opId: ops[3]?.id,
      status: "quarantined",
      code: "invalid",
    });
    expect((store.getAdd("a1") as AddRow).note).toBe("note 10");
    expect(store.logEntries()).toHaveLength(10);
    expect(store.getLogEntry(ops[3]?.id as string)?.outcome).toEqual({
      status: "quarantined",
      code: "invalid",
    });
  });

  it("a tile tap for an item the data lacks (after a wipe) is quarantined and stores no add", () => {
    const store = new MemoryServerStore();
    serve(store, [op.addTyped(A, at(1), "a1", "item-milk", "Milk")]);
    store.wipe("epoch-2");
    const tap = op.add(A, at(2), "a2", "item-milk");
    const response = serve(store, [tap], { epoch: "epoch-2" });
    expect(response.outcomes).toEqual([{ opId: tap.id, status: "quarantined", code: "invalid" }]);
    expect(store.snapshot().adds).toEqual([]);
    expect(response.rows).toEqual([]);
  });

  it("an operation over the size limit is quarantined and its content is not in the log", () => {
    const store = new MemoryServerStore();
    const secret = "tomatoes-and-basil";
    const big = op.edit(A, at(1), ["a1"], { note: secret });
    (big as { addIds: string[] }).addIds = Array.from(
      { length: 150 },
      (_, i) => `${"x".repeat(150)}-${i}`,
    );
    const response = serve(store, [big, op.addTyped(A, at(2), "a1", "item-milk", "Milk")]);
    expect(response.outcomes.map((o) => o.status)).toEqual(["quarantined", "applied"]);
    expect(response.outcomes[0]).toMatchObject({ code: "too-large" });
    const entry = store.getLogEntry(big.id);
    expect(entry?.op).toBeNull();
    expect(JSON.stringify(entry)).not.toContain(secret);
    expect(entry?.outcome).toEqual({ status: "quarantined", code: "too-large" });
  });

  it("an operation with too many IDs is quarantined with its own code", () => {
    const store = new MemoryServerStore();
    const many = op.remove(
      A,
      at(1),
      Array.from({ length: 201 }, (_, i) => `a${i}`),
    );
    expect(serve(store, [many]).outcomes[0]).toMatchObject({
      status: "quarantined",
      code: "too-many-ids",
    });
  });

  it("garbage that is not an operation is quarantined, and one with no usable ID is answered without a log entry", () => {
    const store = new MemoryServerStore();
    const noId = { type: "remove", addIds: ["a1"] } as unknown as Op;
    const notAnObject = "hello" as unknown as Op;
    const response = serve(store, [noId, notAnObject]);
    expect(response.outcomes).toEqual([
      { opId: "", status: "quarantined", code: "invalid" },
      { opId: "", status: "quarantined", code: "invalid" },
    ]);
    expect(store.logEntries()).toEqual([]);
    const unknown = { ...op.remove(A, at(1), ["a1"]), type: "teleport" } as unknown as Op;
    expect(serve(store, [unknown]).outcomes[0]).toMatchObject({
      status: "quarantined",
      code: "invalid",
    });
  });

  it("an operation that cannot be turned into JSON is quarantined and logged without content", () => {
    const store = new MemoryServerStore();
    const bad = { ...op.remove(A, at(1), ["a1"]), deviceTime: 10n } as unknown as Op;
    expect(serve(store, [bad]).outcomes[0]).toMatchObject({
      status: "quarantined",
      code: "invalid",
    });
    expect(store.getLogEntry(bad.id)?.op).toBeNull();
  });

  it("an unexpected error from the reducer itself is quarantined as failed, and writes nothing", () => {
    const store = new MemoryServerStore();
    const rigged = op.remove(A, at(1), ["a1"]);
    // Fine for the size check, then it throws when the reducer path reads it.
    let reads = 0;
    Object.defineProperty(rigged, "stamp", {
      enumerable: true,
      get() {
        reads += 1;
        if (reads === 2) throw new TypeError("boom");
        return stampAt(at(1), A);
      },
    });
    const response = serve(store, [rigged, op.addTyped(A, at(2), "a2", "item-milk", "Milk")]);
    expect(response.outcomes.map((o) => o.status)).toEqual(["quarantined", "applied"]);
    expect(response.outcomes[0]).toMatchObject({ code: "failed" });
  });
});

describe("atomic steps", () => {
  it("a failure after the row write and before the log append leaves nothing, and the retry applies", () => {
    const store = new MemoryServerStore();
    const add = op.addTyped(A, at(1), "a1", "item-milk", "Milk");
    const headBefore = store.head();
    store.beforeAppendLog = () => {
      store.beforeAppendLog = undefined;
      throw new Error("disk failed");
    };
    expect(() => serve(store, [add])).toThrow("disk failed");
    expect(store.getAdd("a1")).toBeUndefined();
    expect(store.getItem("item-milk")).toBeUndefined();
    expect(store.getKeyOwner("milk")).toBeUndefined();
    expect(store.getLogEntry(add.id)).toBeUndefined();
    expect(store.readChanges(0, 10)).toEqual([]);
    expect(store.head()).toBe(headBefore);

    const retry = serve(store, [add]);
    expect(retry.outcomes).toEqual([{ opId: add.id, status: "applied" }]);
    expect(store.getAdd("a1")).toBeDefined();
    expect(store.getLogEntry(add.id)).toBeDefined();
  });

  it("a store failure is not turned into a quarantine, and earlier operations in the request stay applied", () => {
    const store = new MemoryServerStore();
    const first = op.addTyped(A, at(1), "a1", "item-milk", "Milk");
    const second = op.add(A, at(2), "a2", "item-milk");
    store.beforeAppendLog = (entry) => {
      if (entry.opId === second.id) throw new Error("disk failed");
    };
    expect(() => serve(store, [first, second])).toThrow("disk failed");
    expect(store.getLogEntry(first.id)).toBeDefined();
    expect(store.getLogEntry(second.id)).toBeUndefined();
    expect(store.getAdd("a2")).toBeUndefined();
    store.beforeAppendLog = undefined;
    const retry = serve(store, [first, second]);
    expect(retry.outcomes.map((o) => o.status)).toEqual(["already-applied", "applied"]);
  });
});

describe("clamping stamps", () => {
  it("an operation stamped an hour ahead is stored with its physical time clamped to five minutes ahead", () => {
    const store = new MemoryServerStore();
    const future = op.addTyped(B, NOW + 3_600_000, "a1", "item-milk", "Milk");
    serve(store, [future]);
    const stored = store.getAdd("a1") as AddRow;
    expect(stored.stamp < stampAt(NOW + 3_600_000, B)).toBe(true);
    expect(stored.stamp.startsWith(String(NOW + 5 * 60_000).padStart(15, "0"))).toBe(true);
    // The raw operation, as sent, is what the log keeps.
    expect(store.getLogEntry(future.id)?.op).toEqual(future);
  });

  it("clamps before reducing: a fast-clock edit does not beat a later honest one from the same moment", () => {
    const store = new MemoryServerStore();
    serve(store, [op.addTyped(A, at(1), "a1", "item-milk", "Milk")]);
    serve(store, [op.edit(B, NOW + 3_600_000, ["a1"], { note: "fast clock" })]);
    // Ten minutes later by the server's clock, an honest edit arrives.
    const later = applySync(
      store,
      request([op.edit(A, NOW + 600_000, ["a1"], { note: "honest" })]),
      { now: NOW + 600_000 },
    );
    expect(later.kind).toBe("ok");
    expect((store.getAdd("a1") as AddRow).note).toBe("honest");
  });

  it("an un-check still finds a check whose stamp the server clamped", () => {
    const store = new MemoryServerStore();
    serve(store, [op.addTyped(A, at(1), "a1", "item-milk", "Milk")]);
    const check = op.check(B, NOW + 3_600_000, ["a1"]);
    serve(store, [check]);
    const stored = (store.getAdd("a1") as AddRow).checks[0];
    expect(stored?.id).toBe(check.id);
    expect(stored?.stamp).not.toBe(check.stamp);
    // The checking phone never saw the clamped stamp: its un-check names the check by ID.
    serve(store, [op.uncheck(B, NOW + 3_600_001, [{ addId: "a1", checks: [check.id] }])]);
    expect((store.getAdd("a1") as AddRow).cancelled).toEqual([check.id]);
  });
});

describe("rows on the wire", () => {
  it("a combined-away item travels as a pointer, and the item row is never returned again", () => {
    const store = new MemoryServerStore();
    const first = serve(store, [
      op.addTyped(A, at(1), "a1", "item-x", "Oat milk"),
      op.addTyped(A, at(2), "a2", "item-y", "Milk"),
    ]);
    expect(first.rows.filter((r) => r.table === "item")).toHaveLength(2);
    const second = serve(store, [op.combine(A, at(3), "item-x", "item-y")], {
      cursor: first.cursor,
    });
    expect(second.rows.map((r) => `${r.table}:${(r.row as { id: string }).id}`)).toEqual([
      "item:item-y",
      "pointer:item-x",
    ]);
    // A phone that never saw item-x at all gets the pointer and no item row for it.
    const fresh = serve(store, []);
    const ids = fresh.rows.map((r) => `${r.table}:${(r.row as { id: string }).id}`);
    expect(ids).not.toContain("item:item-x");
    expect(ids).toContain("pointer:item-x");
    expect(store.getItem("item-x")).toBeUndefined();
  });

  it("a proposed item ID that lost to an existing name travels as a pointer", () => {
    const store = new MemoryServerStore();
    const first = serve(store, [op.addTyped(A, at(1), "a1", "item-1", "Hummus")]);
    const response = serve(store, [op.addTyped(B, at(2), "a2", "item-2", "hummus")], {
      cursor: first.cursor,
    });
    expect(response.rows.map((r) => r.table).sort()).toEqual(["add", "pointer"]);
  });

  it("carries imported purchases", () => {
    const store = new MemoryServerStore();
    store.importPurchase({ id: "p1", itemId: "item-1", date: "2026-11-01" });
    const response = serve(store, []);
    expect(response.rows).toEqual([
      { table: "purchase", row: { id: "p1", itemId: "item-1", date: "2026-11-01" } },
    ]);
  });
});

describe("pull pages", () => {
  function fill(store: MemoryServerStore, count: number): void {
    const ops: Op[] = [op.addTyped(A, at(1), "a0", "item-milk", "Milk")];
    for (let i = 1; i < count; i++) ops.push(op.add(A, at(1 + i), `a${i}`, "item-milk"));
    for (let from = 0; from < ops.length; from += 50) serve(store, ops.slice(from, from + 50));
  }

  it("pages in sequence order: full pages say more, the last one does not, and the cursor walks forward", () => {
    const store = new MemoryServerStore();
    fill(store, 24); // 24 adds + 1 item = 25 rows
    let cursor = 0;
    const sizes: number[] = [];
    const seen: string[] = [];
    for (let guard = 0; guard < 10; guard++) {
      const page = serve(store, [], { cursor, pageSize: 10 });
      sizes.push(page.rows.length);
      for (const row of page.rows) seen.push(`${row.table}:${(row.row as { id: string }).id}`);
      expect(page.cursor).toBeGreaterThanOrEqual(cursor);
      cursor = page.cursor;
      if (!page.more) break;
    }
    expect(sizes).toEqual([10, 10, 5]);
    expect(new Set(seen).size).toBe(25);
  });

  it("a page of exactly the page size with nothing after it reports no more", () => {
    const store = new MemoryServerStore();
    fill(store, 9); // 10 rows
    const page = serve(store, [], { pageSize: 10 });
    expect(page.rows).toHaveLength(10);
    expect(page.more).toBe(false);
  });

  it("a row changed between page 2 and page 3 reappears later with a higher sequence", () => {
    const store = new MemoryServerStore();
    fill(store, 24);
    const one = serve(store, [], { pageSize: 10 });
    const two = serve(store, [], { cursor: one.cursor, pageSize: 10 });
    // Another phone edits an add the first two pages already delivered.
    const early = one.rows.find((r) => r.table === "add") as { row: AddRow };
    serve(store, [op.edit(B, at(500), [early.row.id], { note: "late edit" })], {
      cursor: two.cursor,
      pageSize: 10,
    });
    const three = serve(store, [], { cursor: two.cursor, pageSize: 10 });
    const again = three.rows.find(
      (r) => r.table === "add" && (r.row as AddRow).id === early.row.id,
    );
    expect(again?.row).toMatchObject({ note: "late edit" });
    const rest = three.more ? serve(store, [], { cursor: three.cursor, pageSize: 10 }).rows : [];
    const ids = [...three.rows, ...rest].map((r) => (r.row as { id: string }).id);
    expect(ids.filter((id) => id === early.row.id)).toHaveLength(1);
  });

  it("keeps the page size in range", () => {
    const store = new MemoryServerStore();
    fill(store, 5);
    expect(serve(store, [], { pageSize: 0 }).rows).toHaveLength(6);
    expect(serve(store, [], { pageSize: 2 }).rows).toHaveLength(2);
    expect(MAX_PAGE_SIZE).toBeGreaterThanOrEqual(100);
  });
});

describe("sequences", () => {
  it("every row write takes the next number, in order, and carries on after a wipe", () => {
    const store = new MemoryServerStore();
    const response = serve(store, [
      op.addTyped(A, at(1), "a1", "item-milk", "Milk"),
      op.add(A, at(2), "a2", "item-milk"),
    ]);
    const rowSequences = store.readChanges(0, 10).map((c) => c.sequence);
    expect(rowSequences).toEqual([...rowSequences].sort((a, b) => a - b));
    expect(new Set(rowSequences).size).toBe(rowSequences.length);
    const head = store.head();
    store.wipe("epoch-2");
    expect(store.head()).toBe(head);
    const next = applySync(
      store,
      request([op.addTyped(A, at(3), "a9", "item-eggs", "Eggs")], { epoch: "epoch-2" }),
      { now: NOW },
    ) as SyncOk;
    expect(Math.min(...store.readChanges(0, 10).map((c) => c.sequence))).toBeGreaterThan(head);
    expect(response.cursor).toBeLessThanOrEqual(head);
    expect(next.rows).toHaveLength(2);
  });
});

describe("the response types", () => {
  it("every refusal is plain JSON", () => {
    const store = new MemoryServerStore();
    const responses: SyncResponse[] = [
      applySync(store, request([], { protocol: 0 }), { now: NOW }),
      applySync(store, request([], { epoch: "x" }), { now: NOW }),
      applySync(store, request([]), { now: NOW, bodyBytes: 10 ** 9 }),
    ];
    for (const response of responses) {
      expect(JSON.parse(JSON.stringify(response))).toEqual(response);
    }
  });
});

describe("store used by the reducer", () => {
  it("the in-memory server store keeps the key index in step with its rows", () => {
    const store = new MemoryServerStore();
    serve(store, [
      op.addTyped(A, at(1), "a1", "item-x", "Oat milk"),
      op.addTyped(A, at(2), "a2", "item-y", "Milk"),
      op.combine(A, at(3), "item-x", "item-y"),
    ]);
    const mirror = new MemoryStore();
    for (const change of store.readChanges(0, 100)) {
      if (change.row.table === "item") mirror.putItem(change.row.row);
    }
    expect(store.snapshot().keys).toEqual(mirror.snapshot().keys);
  });
});
