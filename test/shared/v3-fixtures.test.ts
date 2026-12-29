// These fixtures are frozen: never edit anything under test/fixtures/v3/. They are what a phone on
// protocol 4 (the first that names its household) sends, and what the Worker answers when that is not
// the caller's household. A later change adds a v4 file beside them and either keeps v3 readable or
// refuses it on purpose (and then this test says so, instead of the fixture changing).
//
//   request.json          one sync request as a protocol 4 phone writes it
//   wrong-household.json  the answer to a request that names another household

import { describe, expect, it } from "vitest";
import { learnHousehold, mergeResponse } from "../../shared/client-merge.ts";
import {
  MIN_SUPPORTED_PROTOCOL,
  PROTOCOL_VERSION,
  parseSyncRequest,
  type SyncRequest,
  type SyncResponse,
} from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import requestText from "../fixtures/v3/request.json?raw";
import wrongHouseholdText from "../fixtures/v3/wrong-household.json?raw";
import { MemoryClientState } from "./memory-client-state.ts";
import { MemoryServerStore } from "./memory-server-store.ts";

const NOW = Date.UTC(2026, 11, 28, 9, 0, 0);
const request = () => JSON.parse(requestText) as Record<string, unknown>;

describe("version 4 request", () => {
  it("is a protocol 4 request that still passes the shape check and applies", () => {
    expect(request().protocol).toBe(4);
    // The protocol it was written under still reads; a later one must say so here.
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(4);
    expect(MIN_SUPPORTED_PROTOCOL).toBeLessThanOrEqual(4);
    const parsed = parseSyncRequest(request());
    expect(parsed).not.toBeNull();
    const store = new MemoryServerStore();
    store.epoch = "epoch-1";
    const response = applySync(store, parsed as SyncRequest, { now: NOW });
    expect(response.kind).toBe("ok");
    expect(store.snapshot().adds.map((row) => row.id)).toEqual(["add-1"]);
  });

  it("without a household id it is a shape error, never read as an empty one", () => {
    const { householdId: _omitted, ...without } = request();
    expect(parseSyncRequest(without)).toBeNull();
    for (const bad of [null, 7, ["household"], "x".repeat(65), "has space", "../x"]) {
      expect(parseSyncRequest({ ...request(), householdId: bad })).toBeNull();
    }
    // An empty one is a well-formed request from a phone that has not learned its household; the
    // Worker answers it "wrong-household" before any object is reached.
    expect(parseSyncRequest({ ...request(), householdId: "" })).not.toBeNull();
  });

  it("the same request at protocol 3 is told to update, and nothing it carried is applied", () => {
    const store = new MemoryServerStore();
    store.epoch = "epoch-1";
    const old = { ...request(), protocol: 3 } as unknown as SyncRequest;
    expect(applySync(store, old, { now: NOW })).toEqual({
      kind: "update-required",
      minProtocol: MIN_SUPPORTED_PROTOCOL,
    });
    expect(store.snapshot().adds).toEqual([]);
  });
});

describe("the wrong-household answer", () => {
  const answer = JSON.parse(wrongHouseholdText) as SyncResponse;

  it("names the caller's household", () => {
    expect(answer).toEqual({ kind: "wrong-household", householdId: "household" });
  });

  it("binds a phone that has no household and keeps its queue", () => {
    const state = new MemoryClientState();
    state.enqueue({
      id: "op-1",
      deviceId: "d",
      stamp: "s",
      deviceTime: 0,
      protocol: 4,
      type: "dont-suggest",
      itemId: "i",
      value: true,
    });
    expect(mergeResponse(state, answer)).toEqual({
      kind: "wrong-household",
      householdId: "household",
      change: "bound",
    });
    expect(state.getHouseholdId()).toBe("household");
    expect(state.getQueue().map((queued) => queued.id)).toEqual(["op-1"]);
  });

  it("starts a phone of another household over, queue included", () => {
    const state = new MemoryClientState();
    learnHousehold(state, "other");
    state.enqueue({
      id: "op-1",
      deviceId: "d",
      stamp: "s",
      deviceTime: 0,
      protocol: 4,
      type: "dont-suggest",
      itemId: "i",
      value: true,
    });
    state.setEpoch("old");
    state.setCursor(9);
    expect(mergeResponse(state, answer)).toMatchObject({
      kind: "wrong-household",
      change: "rebound",
    });
    expect(state.getHouseholdId()).toBe("household");
    expect(state.getQueue()).toEqual([]);
    expect(state.getEpoch()).toBe("");
    expect(state.getCursor()).toBe(0);
  });
});
