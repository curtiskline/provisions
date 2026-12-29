// One server, two phones, scripted schedules. The R20 tests have both phones
// OFFLINE when they act (nothing reaches the server until they sync), and run
// each syncing order.

import { describe, expect, it } from "vitest";
import { buildRequest, mergeResponse } from "../../shared/client-merge.ts";
import type { AddRow } from "../../shared/model.ts";
import { MIN_SUPPORTED_PROTOCOL, PROTOCOL_VERSION, type SyncOk } from "../../shared/protocol.ts";
import { purchase, standingChecks, status } from "../../shared/status.ts";
import { op } from "./op-helpers.ts";
import { MINUTE, quietProblems, Sim } from "./sim-harness.ts";

const DAY = 24 * 60 * MINUTE;

/** Both phones know Milk and Eggs, and are fully synced. */
function seeded(options: { skewA?: number; skewB?: number } = { skewB: 3000 }): Sim {
  const sim = new Sim(options);
  sim.A.addText("Milk");
  sim.A.addText("Eggs");
  sim.settle();
  sim.advance(MINUTE);
  return sim;
}

function line(sim: Sim, name: string) {
  const found = sim.serverLine(name);
  if (found === undefined) throw new Error(`no line ${name} on the server`);
  return found;
}

function fail(message: string): never {
  throw new Error(message);
}

function answers(flight: { response: unknown }): SyncOk {
  return flight.response as SyncOk;
}

/**
 * Run `act` on a fresh simulation (the phones only act locally: the server must
 * not move), then sync the phones in each order, settle, and hand each result to
 * `check`.
 */
function eachSyncOrder(
  make: () => Sim,
  act: (sim: Sim) => void,
  check: (sim: Sim, first: "A" | "B") => void,
): void {
  for (const first of ["A", "B"] as const) {
    const sim = make();
    const head = sim.server.head();
    act(sim);
    expect(sim.server.head(), "phones acted offline").toBe(head);
    sim[first].syncToEnd();
    sim[first === "A" ? "B" : "A"].syncToEnd();
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
    check(sim, first);
  }
}

describe("sync simulation: the protocol", () => {
  it("happy path: one phone adds and syncs; the other syncs and shows the line", () => {
    const sim = new Sim({ skewB: 2500 });
    sim.A.addText("Hummus", { note: "large" });
    expect(sim.A.line("Hummus")?.open).toHaveLength(1); // shown at once, before any sync
    expect(sim.B.line("Hummus")).toBeUndefined();
    sim.A.syncToEnd();
    sim.B.syncToEnd();
    const shown = sim.B.line("Hummus");
    expect(shown?.open.map((a) => a.note)).toEqual(["large"]);
    expect(sim.B.state.isInitialised()).toBe(true);
    expect(sim.A.state.getQueue()).toEqual([]);
    expect(quietProblems(sim)).toEqual([]);
  });

  it("a phone that has never met the server learns its epoch on the first sync, keeps its queue, and then pushes", () => {
    const sim = new Sim();
    sim.A.state.setEpoch("");
    sim.A.addText("Hummus");
    expect(sim.A.sync()).toEqual({ kind: "epoch-changed" });
    expect(sim.A.state.getEpoch()).toBe(sim.server.getEpoch());
    expect(sim.A.state.getQueue()).toHaveLength(1);
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
    expect(sim.B.line("Hummus")?.open).toHaveLength(1);
  });

  it("an object that is still empty answers server problem, and the phone stays usable", () => {
    const sim = new Sim();
    sim.server.state = "empty";
    sim.A.addText("Hummus");
    expect(sim.A.sync()).toEqual({ kind: "server-problem" });
    expect(sim.A.line("Hummus")?.open).toHaveLength(1);
    expect(sim.server.logEntries()).toEqual([]);
  });

  it("a phone that synced the empty list, then queued adds, ends with the imported rows and delivers its adds after the list is imported", () => {
    const sim = new Sim();
    sim.A.state.setEpoch("");
    expect(sim.A.sync()).toEqual({ kind: "epoch-changed" });
    sim.settle();
    expect(sim.A.names()).toEqual([]);
    expect(sim.A.state.isInitialised()).toBe(true);

    sim.A.addText("Hummus");
    // The import begins: the phone is told, keeps its queue and shows its own add.
    sim.server.state = "importing";
    expect(sim.A.sync()).toEqual({ kind: "server-problem" });
    expect(sim.A.state.getQueue()).toHaveLength(1);
    expect(sim.A.names()).toEqual(["Hummus"]);

    // The import finishes: the same rows under a new epoch, with the imported items.
    sim.server.wipe("epoch-2");
    sim.server.state = "ready";
    sim.deliver({
      protocol: PROTOCOL_VERSION,
      epoch: "epoch-2",
      deviceId: "importer",
      householdId: "",
      operations: [op.addTyped("importer", sim.wall, "imported-add", "imported-rice", "Rice")],
      cursor: 0,
    });
    expect(sim.A.sync()).toEqual({ kind: "epoch-changed" });
    expect(sim.A.state.getQueue()).toHaveLength(1);
    sim.settle();
    expect(quietProblems(sim, { logCoversEveryOperation: false })).toEqual([]);
    expect(sim.A.state.getQueue()).toEqual([]);
    expect(sim.A.names().sort()).toEqual(["Hummus", "Rice"]);
    expect(sim.serverLine("Hummus")?.open).toHaveLength(1);
    expect(sim.B.names().sort()).toEqual(["Hummus", "Rice"]);
  });

  it("a response is dropped after the server applied the batch: the retry is answered already-applied, nothing is applied twice, the queue empties", () => {
    const sim = new Sim();
    const added = sim.A.addText("Hummus");
    sim.A.sync({ dropResponse: true });
    expect(sim.server.getAdd(`add-phone-a-1`)).toBeDefined(); // the server applied it
    expect(sim.A.state.getQueue()).toHaveLength(1); // the phone never heard
    expect(sim.A.line("Hummus")?.open).toHaveLength(1); // and still shows it

    const retry = sim.A.send();
    expect(answers(retry).outcomes).toEqual([
      { opId: added.id, status: "already-applied", original: { status: "applied" } },
    ]);
    sim.A.receive(retry);
    expect(sim.A.state.getQueue()).toEqual([]);
    expect(sim.server.logEntries()).toHaveLength(1);
    expect(sim.serverRows().adds).toHaveLength(1);
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
  });

  it("a request is dropped on the way: nothing happens, and the retry applies", () => {
    const sim = new Sim();
    sim.A.addText("Hummus");
    sim.A.sync({ dropRequest: true });
    expect(sim.server.logEntries()).toEqual([]);
    expect(sim.A.state.getQueue()).toHaveLength(1);
    sim.A.syncToEnd();
    expect(sim.server.logEntries()).toHaveLength(1);
  });

  it("a request is delivered twice: the second changes nothing", () => {
    const sim = new Sim();
    sim.A.addText("Hummus");
    sim.A.check("Hummus");
    sim.A.sync({ duplicate: true });
    expect(sim.delivered).toHaveLength(2);
    expect(sim.server.logEntries()).toHaveLength(2);
    const adds = sim.serverRows().adds;
    expect(adds).toHaveLength(1);
    expect((adds[0] as AddRow).checks).toHaveLength(1);
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
  });

  it("a response arriving after a newer one was stored is ignored", () => {
    const sim = new Sim();
    sim.A.addText("Hummus");
    const slow = sim.A.send();
    const fast = sim.A.send();
    expect(sim.A.receive(fast)).toMatchObject({ kind: "ok" });
    const cursor = sim.A.state.getCursor();
    const held = JSON.stringify(sim.A.state.snapshot());
    expect(sim.A.receive(slow)).toEqual({ kind: "stale" });
    expect(sim.A.state.getCursor()).toBe(cursor);
    expect(JSON.stringify(sim.A.state.snapshot())).toBe(held);
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
  });

  it("responses heard out of order and twice leave the phone where the newest put it", () => {
    const sim = seeded();
    sim.B.addText("Rice");
    sim.A.addText("Flour");
    const first = sim.A.send();
    sim.B.syncToEnd();
    const second = sim.A.send();
    const third = sim.A.send({ pageSize: 1 });
    for (const flight of [third, first, second, first, third]) sim.A.receive(flight);
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
    expect(sim.A.names()).toEqual(["Eggs", "Flour", "Milk", "Rice"]);
  });

  it("a first pull of 50 rows with a page size of 10 delivers every row once and is marked initialised only at the end", () => {
    const sim = new Sim();
    sim.A.addText("Milk");
    for (let i = 0; i < 48; i++) sim.A.addItem("Milk", { note: `n${i}` });
    sim.A.syncToEnd();
    expect(sim.serverRows().adds).toHaveLength(49);
    expect(sim.server.readChanges(0, 1000)).toHaveLength(50); // 49 adds + 1 item
    const delivered: string[] = [];
    const flags: boolean[] = [];
    let moreFlags: boolean[] = [];
    for (let page = 0; page < 10; page++) {
      const flight = sim.B.send({ pageSize: 10 });
      const response = answers(flight);
      if (response.kind === "ok") {
        for (const wire of response.rows) delivered.push(`${wire.table}:${wire.row.id}`);
        moreFlags.push(response.more);
      }
      sim.B.receive(flight);
      flags.push(sim.B.state.isInitialised());
      if (response.kind === "ok" && !response.more) break;
    }
    expect(delivered).toHaveLength(50);
    expect(new Set(delivered).size).toBe(50);
    expect(moreFlags).toEqual([true, true, true, true, false]);
    expect(flags.slice(-5)).toEqual([false, false, false, false, true]);
    moreFlags = [];
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
  });

  it("a row is changed by the other phone between page 2 and page 3 of a pull: the puller ends with the changed row", () => {
    const sim = new Sim({ skewB: 1500 });
    sim.A.addText("Milk");
    for (let i = 0; i < 24; i++) sim.A.addItem("Milk", { note: `n${i}` });
    sim.A.syncToEnd(); // 25 adds + 1 item = 26 rows
    for (let page = 0; page < 2; page++) sim.B.sync({ pageSize: 10 }); // pages 1 and 2 of 3
    expect(sim.B.state.isInitialised()).toBe(false);
    const early = sim.B.state.listAdds()[0] as AddRow;
    sim.advance(MINUTE);
    // Phone A edits a row B already holds, while B is part way through.
    sim.A.queueOp({ type: "edit", addIds: [early.id], note: "changed meanwhile" });
    sim.A.syncToEnd();
    sim.B.syncToEnd({ pageSize: 10 });
    expect(sim.B.state.getAdd(early.id)?.note).toBe("changed meanwhile");
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
  });

  it("the fourth of ten operations cannot be applied: it is quarantined, the other nine apply, and its outcome says so", () => {
    const sim = seeded();
    const ops = [];
    for (let i = 1; i <= 10; i++) {
      ops.push(
        i === 4
          ? sim.A.queueOp({ type: "edit", addIds: ["nothing"], note: "n".repeat(501) })
          : sim.A.addText(`Item ${i}`),
      );
    }
    const flight = sim.A.send();
    expect(answers(flight).outcomes.map((o) => o.status)).toEqual([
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
    sim.A.receive(flight);
    expect(sim.A.state.getQueue()).toEqual([]);
    expect(sim.A.state.getMarks().map((m) => m.opId)).toEqual([ops[3]?.id]);
    expect(sim.serverRows().items).toHaveLength(2 + 9);
    sim.settle();
    expect(quietProblems(sim, { allowQuarantine: [ops[3]?.id as string] })).toEqual([]);
    expect(sim.B.names()).toContain("Item 10");
  });

  it("an operation over the size limit is quarantined and its content is not in the log", () => {
    const sim = seeded();
    const addId = (sim.A.line("Milk")?.open[0] ?? fail("no Milk")).id;
    const big = sim.A.queueOp({
      type: "remove",
      addIds: Array.from({ length: 150 }, (_, i) => `cucumber-${"x".repeat(150)}-${i}`).concat(
        addId,
      ),
    });
    const small = sim.A.addText("Rice");
    const flight = sim.A.send();
    expect(answers(flight).outcomes.map((o) => o.status)).toEqual(["quarantined", "applied"]);
    sim.A.receive(flight);
    const entry = sim.server.getLogEntry(big.id);
    expect(entry?.op).toBeNull();
    expect(JSON.stringify(sim.server.logEntries())).not.toContain("cucumber");
    expect(sim.A.state.getMarks()[0]).toMatchObject({
      opId: big.id,
      outcome: "quarantined",
      code: "too-large",
    });
    expect(sim.server.getLogEntry(small.id)?.outcome.status).toBe("applied");
    sim.settle();
    expect(quietProblems(sim, { allowQuarantine: [big.id] })).toEqual([]);
  });

  it("a request over the operations-per-request limit is refused with nothing applied, and the client resends in smaller batches", () => {
    const sim = new Sim();
    sim.A.addText("Milk");
    for (let i = 0; i < 149; i++) sim.A.addItem("Milk", { note: `n${i}` });
    sim.A.maxOperations = 150; // a client that does not know the server's limit
    const refused = sim.A.send();
    expect(refused.response).toEqual({ kind: "too-many-operations", maxOperations: 100 });
    sim.A.receive(refused);
    expect(sim.A.maxOperations).toBe(100);
    expect(sim.server.logEntries()).toEqual([]);
    expect(sim.A.state.getQueue()).toHaveLength(150);

    const sizes: number[] = [];
    for (let i = 0; i < 5 && sim.A.state.getQueue().length > 0; i++) {
      const flight = sim.A.send();
      sizes.push(flight.request.operations.length);
      sim.A.receive(flight);
    }
    expect(sizes).toEqual([100, 50]);
    expect(sim.serverRows().adds).toHaveLength(150);
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
  });

  it("a phone keeps its own queue in order when the queue is longer than one request", () => {
    const sim = new Sim();
    sim.A.addText("Milk");
    for (let i = 0; i < 119; i++) sim.A.addItem("Milk", { note: `n${i}` });
    sim.A.syncToEnd({ pageSize: 7 });
    const order = sim.server.logEntries().map((entry) => entry.opId);
    expect(order).toEqual(sim.A.made.map((made) => made.id));
  });

  it("an atomic step fails midway: neither the row change nor the log entry exists, and a retry applies the operation", () => {
    const sim = seeded();
    const added = sim.A.addText("Hummus");
    const before = JSON.stringify(sim.server.snapshot());
    const logged = sim.server.logEntries().length;
    sim.server.beforeAppendLog = () => {
      sim.server.beforeAppendLog = undefined;
      throw new Error("storage failed");
    };
    expect(() => sim.A.send()).toThrow("storage failed");
    expect(JSON.stringify(sim.server.snapshot())).toBe(before);
    expect(sim.server.logEntries()).toHaveLength(logged);
    expect(sim.server.getLogEntry(added.id)).toBeUndefined();
    expect(sim.A.state.getQueue()).toHaveLength(1);
    sim.A.syncToEnd();
    expect(sim.server.getLogEntry(added.id)?.outcome.status).toBe("applied");
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
    expect(sim.B.line("Hummus")?.open).toHaveLength(1);
  });

  it("a protocol version below the floor returns update required and applies nothing", () => {
    const sim = seeded();
    sim.A.addText("Hummus");
    const head = sim.server.head();
    const request = { ...buildRequest(sim.A.state, { deviceId: "phone-a" }), protocol: 0 };
    const response = sim.deliver(request);
    expect(response).toEqual({ kind: "update-required", minProtocol: MIN_SUPPORTED_PROTOCOL });
    expect(sim.server.head()).toBe(head);
    expect(mergeResponse(sim.A.state, response)).toEqual({ kind: "update-required" });
    expect(sim.A.state.getStatus()).toBe("update-required");
    expect(sim.A.state.getQueue()).toHaveLength(1);
    expect(sim.A.line("Hummus")).toBeDefined();
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(MIN_SUPPORTED_PROTOCOL);
  });

  it("a sync while the object is importing returns server problem, applies nothing, keeps the queue, and recovers when ready", () => {
    const sim = seeded();
    sim.A.addText("Hummus");
    sim.server.state = "importing";
    const head = sim.server.head();
    expect(sim.A.sync()).toEqual({ kind: "server-problem" });
    expect(sim.server.head()).toBe(head);
    expect(sim.A.state.getStatus()).toBe("server-problem");
    expect(sim.A.state.getQueue()).toHaveLength(1);
    sim.server.state = "ready";
    sim.settle();
    expect(sim.A.state.getStatus()).toBe("ok");
    expect(quietProblems(sim)).toEqual([]);
    expect(sim.B.line("Hummus")?.open).toHaveLength(1);
  });

  it("after an epoch change, a queued add is applied to the new data; a queued check for an add that no longer exists has no effect", () => {
    const sim = seeded();
    const rowsOfMilk = (sim.A.line("Milk")?.open[0] ?? fail("no Milk")).id;
    sim.A.check("Milk");
    sim.A.addText("Rice");
    const headBefore = sim.server.head();
    // The household data is wiped and replaced (an import); the new data has a Rice of its own.
    sim.server.wipe("epoch-2");
    sim.deliver({
      protocol: PROTOCOL_VERSION,
      epoch: "epoch-2",
      deviceId: "importer",
      householdId: "",
      operations: [op.addTyped("importer", sim.wall, "imported-add", "imported-rice", "Rice")],
      cursor: 0,
    });
    expect(sim.A.sync()).toEqual({ kind: "epoch-changed" });
    expect(sim.A.state.listAdds()).toEqual([]);
    expect(sim.A.state.getQueue()).toHaveLength(2); // kept
    sim.settle();
    expect(quietProblems(sim, { logCoversEveryOperation: false })).toEqual([]);
    // The check named an add that is gone: no effect. The typed add landed on the new Rice.
    const finalRows = sim.serverRows();
    expect(finalRows.adds.some((a) => a.id === rowsOfMilk)).toBe(false);
    expect(finalRows.items.map((i) => i.name)).toEqual(["Rice"]);
    expect(sim.serverLine("Rice")?.open).toHaveLength(2);
    expect(finalRows.pointers).toHaveLength(1);
    expect(sim.B.names()).toEqual(["Rice"]);
    expect(sim.server.head()).toBeGreaterThan(headBefore); // sequences carried on
    expect(Math.min(...sim.server.readChanges(0, 100).map((c) => c.sequence))).toBeGreaterThan(
      headBefore,
    );
  });

  it("a phone holds a queued add from a tile while the other combines that item into another: after both sync, the add shows under the survivor on both", () => {
    const make = () => {
      const sim = seeded();
      sim.A.addText("Oat milk");
      sim.settle();
      sim.advance(MINUTE);
      return sim;
    };
    eachSyncOrder(
      make,
      (sim) => {
        sim.A.addItem("Oat milk", { note: "2" });
        sim.advance(1000);
        sim.B.combine("Oat milk", "Milk");
      },
      (sim) => {
        for (const rows of [sim.serverRows(), sim.A.viewRows(), sim.B.viewRows()]) {
          expect(rows.items.map((i) => i.name).sort()).toEqual(["Eggs", "Milk"]);
          expect(rows.pointers.map((p) => p.target)).toEqual([sim.B.itemIdNamed("Milk")]);
        }
        // Milk's own add, the add made earlier under "Oat milk", and the tile add.
        expect(
          line(sim, "Milk")
            .open.map((a) => a.note)
            .sort(),
        ).toEqual(["", "", "2"]);
        expect(sim.A.line("Milk")?.open).toHaveLength(3);
        expect(sim.B.line("Milk")?.open).toHaveLength(3);
      },
    );
  });

  it("a rename that is not applied returns to the renaming phone with the item that owns the name, and its view shows the old name", () => {
    const make = () => seeded();
    const sim = make();
    sim.A.rename("Milk", "Oat milk");
    expect(sim.A.names()).toContain("Oat milk"); // shown at once
    sim.B.addText("Oat milk");
    sim.B.syncToEnd(); // the name is taken before A's rename reaches the server
    const flight = sim.A.send();
    const outcome = answers(flight).outcomes[0];
    const owner = sim.B.itemIdNamed("Oat milk");
    expect(outcome).toMatchObject({
      status: "not-applied",
      reason: "name-taken",
      ownerItemId: owner,
    });
    sim.A.receive(flight);
    expect(sim.A.state.getMarks()).toHaveLength(1);
    expect(sim.A.state.getMarks()[0]).toMatchObject({
      outcome: "not-applied",
      ownerItemId: owner,
      op: { type: "rename" },
    });
    expect(sim.A.names()).toEqual(["Eggs", "Milk", "Oat milk"]); // old name is back
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
    // Retrying the lost answer gives the same owner.
    const retry = sim.A.send();
    expect(answers(retry).outcomes).toEqual([]);
  });

  it("a rename collision whose answer was lost is answered again with the same owner", () => {
    const sim = seeded();
    sim.A.rename("Milk", "Oat milk");
    sim.B.addText("Oat milk");
    sim.B.syncToEnd();
    sim.A.sync({ dropResponse: true });
    const retry = sim.A.send();
    expect(answers(retry).outcomes[0]).toMatchObject({
      status: "already-applied",
      original: { status: "not-applied", ownerItemId: sim.B.itemIdNamed("Oat milk") },
    });
    sim.A.receive(retry);
    expect(sim.A.state.getMarks()[0]).toMatchObject({ outcome: "not-applied" });
  });

  it("a queued operation that throws in the phone's replay is skipped and marked, and the rest of the view renders", () => {
    const sim = seeded();
    const bad = sim.A.queueOp({ type: "edit", addIds: ["x"], note: "n".repeat(501) });
    sim.A.addText("Rice");
    const view = sim.A.view();
    expect(view.skipped.map((s) => s.opId)).toEqual([bad.id]);
    expect(sim.A.names()).toEqual(["Eggs", "Milk", "Rice"]);
    sim.A.syncToEnd();
    expect(sim.A.state.getMarks()[0]).toMatchObject({ opId: bad.id, outcome: "quarantined" });
    expect(sim.A.view().skipped).toEqual([]);
    sim.settle();
    expect(quietProblems(sim, { allowQuarantine: [bad.id] })).toEqual([]);
  });
});

describe("sync simulation: clocks", () => {
  it("a phone whose clock is an hour fast does not win every conflict: the server clamps its stamp", () => {
    const sim = seeded({ skewA: 0, skewB: 60 * MINUTE });
    sim.B.edit("Milk", { note: "fast clock" });
    sim.advance(MINUTE);
    sim.B.syncToEnd();
    sim.advance(10 * MINUTE);
    sim.A.edit("Milk", { note: "honest, ten minutes later" });
    sim.A.syncToEnd();
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
    expect(line(sim, "Milk").open[0]?.note).toBe("honest, ten minutes later");
  });

  it("a check and its un-check made with a fast clock in one batch still cancel: identity is the operation ID, not the stamp", () => {
    const sim = seeded({ skewA: 0, skewB: 60 * MINUTE });
    const checked = sim.B.check("Milk");
    sim.B.uncheck("Milk");
    sim.B.syncToEnd();
    sim.settle();
    expect(quietProblems(sim)).toEqual([]);
    const milk = line(sim, "Milk");
    expect(milk.open).toHaveLength(1);
    expect(milk.open[0]?.cancelled).toEqual([checked.id]);
    expect(milk.open[0]?.checks[0]?.stamp).not.toBe(checked.stamp); // the server clamped it
  });

  it("a phone folds the server's clock in, so its next stamp orders after what it has seen", () => {
    const sim = seeded({ skewA: 0, skewB: -30 * MINUTE }); // B's clock is half an hour slow
    sim.advance(MINUTE);
    sim.A.edit("Milk", { note: "from A" });
    sim.A.syncToEnd();
    sim.B.syncToEnd();
    sim.B.edit("Milk", { note: "from B, after seeing A" });
    sim.B.syncToEnd();
    sim.settle();
    expect(line(sim, "Milk").open[0]?.note).toBe("from B, after seeing A");
  });
});

describe("sync simulation: R20, both phones offline when they act", () => {
  it("R20 row 1, the same item added on both phones: one item, both adds kept with both notes, urgent if either was", () => {
    eachSyncOrder(
      () => seeded(),
      (sim) => {
        sim.A.addText("Hummus", { note: "2" });
        sim.advance(2000);
        sim.B.addText("hummus", { note: "large", urgent: true });
      },
      (sim) => {
        const rows = sim.serverRows();
        expect(rows.items.filter((i) => i.key === "hummus")).toHaveLength(1);
        expect(rows.pointers).toHaveLength(1);
        const hummus = rows.items.find((i) => i.key === "hummus");
        expect(hummus).toBeDefined();
        const lineOfHummus = line(sim, hummus?.name as string);
        expect(lineOfHummus.open.map((a) => a.note).sort()).toEqual(["2", "large"]);
        expect(lineOfHummus.open.some((a) => a.urgent)).toBe(true);
        for (const phone of [sim.A, sim.B]) {
          expect(phone.line(hummus?.name as string)?.open).toHaveLength(2);
        }
      },
    );
  });

  it("R20 row 2, both phones check off the same entry: checked, one purchase", () => {
    eachSyncOrder(
      () => seeded(),
      (sim) => {
        sim.A.check("Milk");
        sim.advance(1000);
        sim.B.check("Milk");
      },
      (sim) => {
        const milk = line(sim, "Milk");
        expect(milk.open).toEqual([]);
        expect(milk.checked).toHaveLength(1);
        const add = milk.checked[0] as AddRow;
        expect(standingChecks(add)).toHaveLength(2);
        const purchases = new Set(
          milk.checked.map((a) => {
            const p = purchase(a);
            return `${p?.itemId}/${p?.date}`;
          }),
        );
        expect(purchases.size).toBe(1);
        expect(sim.A.line("Milk")?.checked).toHaveLength(1);
        expect(sim.B.line("Milk")?.checked).toHaveLength(1);
      },
    );
  });

  it("R20 row 3, one phone checks and the other un-checks: a later check beats an earlier un-check", () => {
    const make = () => {
      const sim = seeded();
      sim.A.check("Milk");
      sim.settle();
      sim.advance(MINUTE);
      return sim;
    };
    eachSyncOrder(
      make,
      (sim) => {
        sim.A.uncheck("Milk"); // 10:00, the check both had seen
        sim.advance(MINUTE);
        sim.B.uncheck("Milk"); // 10:01
        sim.advance(MINUTE);
        sim.B.check("Milk"); // 10:02, a new check
      },
      (sim) => {
        const milk = line(sim, "Milk");
        expect(milk.checked).toHaveLength(1);
        expect(standingChecks(milk.checked[0] as AddRow)).toHaveLength(1);
        expect(sim.A.line("Milk")?.checked).toHaveLength(1);
        expect(sim.B.line("Milk")?.checked).toHaveLength(1);
      },
    );
  });

  it("R20 row 3, one phone checks and the other un-checks: an un-check that saw the check wins over it, whichever phone syncs first", () => {
    const make = () => {
      const sim = seeded();
      sim.A.check("Milk");
      sim.settle();
      sim.advance(MINUTE);
      return sim;
    };
    eachSyncOrder(
      make,
      (sim) => {
        sim.A.uncheck("Milk");
        sim.advance(MINUTE);
        sim.B.uncheck("Milk");
      },
      (sim) => {
        const milk = line(sim, "Milk");
        expect(milk.open).toHaveLength(1);
        expect(milk.checked).toEqual([]);
        expect(status(milk.open[0] as AddRow)).toBe("open");
      },
    );
  });

  it("R20 row 3, one phone checks and the other un-checks: an un-check never undoes a check it had not seen, even when it is later", () => {
    eachSyncOrder(
      () => seeded(),
      (sim) => {
        sim.A.check("Milk"); // 10:00
        sim.advance(MINUTE);
        sim.B.check("Milk"); // 10:01, which A never saw
        sim.advance(MINUTE);
        sim.A.uncheck("Milk"); // 10:02, undoes only A's own check
      },
      (sim) => {
        const milk = line(sim, "Milk");
        expect(milk.checked).toHaveLength(1);
        const standing = standingChecks(milk.checked[0] as AddRow);
        expect(standing).toHaveLength(1);
        expect(standing[0]?.id).toBe(sim.B.made[sim.B.made.length - 1]?.id);
      },
    );
  });

  it("R20 row 4, one phone removes and the other checks off: checked, purchase recorded (the check made before or after the removal)", () => {
    for (const checkFirst of [true, false]) {
      eachSyncOrder(
        () => seeded(),
        (sim) => {
          if (checkFirst) {
            sim.B.check("Milk");
            sim.advance(MINUTE);
            sim.A.remove("Milk");
          } else {
            sim.A.remove("Milk");
            sim.advance(MINUTE);
            sim.B.check("Milk");
          }
        },
        (sim) => {
          const milk = line(sim, "Milk");
          expect(milk.checked).toHaveLength(1);
          const add = milk.checked[0] as AddRow;
          expect(add.removedStamp).not.toBeNull(); // the removal is stored, and loses
          expect(purchase(add)).toMatchObject({ itemId: milk.itemId });
          expect(sim.A.line("Milk")?.checked).toHaveLength(1);
          expect(sim.B.line("Milk")?.checked).toHaveLength(1);
        },
      );
    }
  });

  it("R20 row 5, one phone removes and the other edits the note or urgent flag: removed, the edit stored", () => {
    eachSyncOrder(
      () => seeded(),
      (sim) => {
        sim.A.remove("Milk");
        sim.advance(MINUTE);
        sim.B.edit("Milk", { note: "oat, 2", urgent: true });
      },
      (sim) => {
        const milk = line(sim, "Milk");
        expect(milk.open).toEqual([]);
        expect(milk.checked).toEqual([]);
        expect(milk.removed).toHaveLength(1);
        expect(milk.removed[0]).toMatchObject({ note: "oat, 2", urgent: true });
        expect(sim.A.line("Milk")?.removed).toHaveLength(1);
        expect(sim.B.line("Milk")?.removed).toHaveLength(1);
      },
    );
  });

  it("R20 row 6, an item added offline while the other phone bought and cleared it: the offline add appears as a new unchecked entry", () => {
    eachSyncOrder(
      () => seeded(),
      (sim) => {
        sim.A.addItem("Milk", { note: "1 litre" }); // offline add
        sim.advance(MINUTE);
        sim.B.check("Milk"); // the other phone bought it
      },
      (sim) => {
        sim.advance(DAY); // the overnight clear is a view rule; it moves no data
        const milk = line(sim, "Milk");
        expect(milk.checked).toHaveLength(1);
        expect(milk.open.map((a) => a.note)).toEqual(["1 litre"]);
        for (const phone of [sim.A, sim.B]) {
          expect(phone.line("Milk")?.open.map((a) => a.note)).toEqual(["1 litre"]);
          expect(phone.line("Milk")?.checked).toHaveLength(1);
        }
      },
    );
  });
});

describe("sync simulation: stores", () => {
  const storeOf = (sim: Sim, name: string) =>
    sim.server.snapshot().items.find((item) => item.name === name)?.storeId;

  it("two phones set different stores offline: the later stamp wins on both, whichever syncs first", () => {
    for (const [first, second, winner] of [
      ["builtin-drugstore", "builtin-target", "builtin-target"],
      ["builtin-target", "builtin-drugstore", "builtin-drugstore"],
    ] as const) {
      eachSyncOrder(
        () => seeded(),
        (sim) => {
          sim.A.setStore("Milk", first);
          sim.advance(10_000); // clearly later than phone B's 3 s of clock skew
          sim.B.setStore("Milk", second);
        },
        (sim) => {
          expect(storeOf(sim, "Milk")).toBe(winner);
          for (const phone of [sim.A, sim.B]) {
            const milk = phone.viewRows().items.find((item) => item.name === "Milk");
            expect(milk?.storeId).toBe(winner);
          }
          expect(sim.server.snapshot().items.find((i) => i.name === "Eggs")).not.toHaveProperty(
            "storeId",
          );
        },
      );
    }
  });

  it("a store added on one phone shows on the other, with an item moved into it, and a rename follows", () => {
    const sim = seeded();
    const { storeId } = sim.A.addStore("Corner Shop");
    sim.A.setStore("Milk", storeId);
    sim.settle();
    expect(sim.B.stores().map((row) => row.name)).toEqual(["Corner Shop"]);
    expect(sim.B.viewRows().items.find((i) => i.name === "Milk")?.storeId).toBe(storeId);
    sim.advance(MINUTE);
    sim.B.renameStore(storeId, "Corner Market");
    sim.settle();
    expect(sim.A.stores().map((row) => row.name)).toEqual(["Corner Market"]);
    expect(quietProblems(sim)).toEqual([]);
  });

  it("remove on one phone and rename on another converge on a removed store, whichever syncs first", () => {
    eachSyncOrder(
      () => {
        const sim = seeded();
        sim.A.addStore("Corner Shop");
        sim.settle();
        return sim;
      },
      (sim) => {
        const id = sim.A.stores()[0]?.id as string;
        sim.A.removeStore(id);
        sim.advance(10_000);
        sim.B.renameStore(id, "Corner Market");
      },
      (sim) => {
        const rows = sim.server.snapshot().stores;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.removedStamp).not.toBeNull();
        expect(rows[0]?.name).toBe("Corner Market");
      },
    );
  });

  it("two phones add a store of the same name: the first to arrive keeps it, the other gets a mark and its items read as the default", () => {
    const sim = seeded();
    const a = sim.A.addStore("Corner Shop");
    sim.A.setStore("Milk", a.storeId);
    const b = sim.B.addStore("corner shop");
    sim.B.setStore("Eggs", b.storeId);
    sim.A.syncToEnd();
    sim.B.syncToEnd();
    sim.settle();
    expect(sim.server.snapshot().stores.map((row) => row.id)).toEqual([a.storeId]);
    // B's phone dropped the refused operation from its queue and was told who owns the name.
    expect(sim.B.state.getMarks()).toHaveLength(1);
    expect(sim.B.state.getMarks()[0]).toMatchObject({
      outcome: "not-applied",
      reason: "store-name-taken",
      ownerStoreId: a.storeId,
      op: { type: "store-add" },
    });
    expect(sim.B.state.getQueue()).toEqual([]);
    // Eggs still points at the store that was never created; it reads as the default.
    expect(storeOf(sim, "Eggs")).toBe(b.storeId);
    expect(sim.B.stores().map((row) => row.id)).toEqual([a.storeId]);
    expect(quietProblems(sim)).toEqual([]);
  });

  it("a phone that adds a store and uses it before syncing sees it at once, and the server agrees after", () => {
    const sim = seeded();
    const { storeId } = sim.A.addStore("Corner Shop");
    sim.A.setStore("Milk", storeId);
    expect(sim.A.stores().map((row) => row.id)).toEqual([storeId]);
    expect(sim.A.viewRows().items.find((i) => i.name === "Milk")?.storeId).toBe(storeId);
    expect(sim.A.state.listStores()).toEqual([]); // the server rows are not touched by the replay
    sim.settle();
    expect(sim.server.snapshot().stores.map((row) => row.id)).toEqual([storeId]);
  });

  it("a typed add with a store, queued on a phone that never meets an existing item of that name, creates the item in the store on both phones", () => {
    const sim = seeded();
    sim.A.addText("Bandages", { storeId: "builtin-drugstore" });
    sim.settle();
    expect(storeOf(sim, "Bandages")).toBe("builtin-drugstore");
    expect(sim.B.viewRows().items.find((i) => i.name === "Bandages")?.storeId).toBe(
      "builtin-drugstore",
    );
  });
});
