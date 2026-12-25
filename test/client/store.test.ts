import { describe, expect, it } from "vitest";
import { buildRequest, type Mark, mergeResponse } from "../../shared/client-merge.ts";
import { operationLimitProblem } from "../../shared/limits.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { AddOp, CheckOp, Op, UncheckOp } from "../../shared/ops.ts";
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import type { CheckedLine, OpenLine } from "../../shared/views.ts";
import type { LocalStore } from "../../src/data/store.ts";
import { MemoryServerStore } from "../shared/memory-server-store.ts";
import {
  addRow,
  dbName,
  dump,
  flakyDisk,
  gatedDisk,
  itemRow,
  okResponse,
  openStore,
  quarantined,
  START,
  testClock,
} from "./helpers.ts";

const nodeImmediate = (globalThis as unknown as { setImmediate(callback: () => void): void })
  .setImmediate;
const tick = () => new Promise<void>((resolve) => nodeImmediate(resolve));

function openLine(store: LocalStore, name: string): OpenLine {
  const line = store.getList().find((l) => l.name === name && l.kind === "open");
  if (line?.kind !== "open") throw new Error(`no open line ${name}`);
  return line;
}

function checkedLine(store: LocalStore, name: string): CheckedLine {
  const line = store.getList().find((l) => l.name === name && l.kind === "checked");
  if (line?.kind !== "checked") throw new Error(`no checked line ${name}`);
  return line;
}

function seed(store: LocalStore, names: string[]): void {
  store.transaction(() => {
    for (const [i, name] of names.entries()) store.putItem(itemRow(`item-${i}`, name));
  });
}

describe("offline basics", () => {
  it("adding an item while offline shows it at once and leaves one queued operation", async () => {
    const store = await openStore(dbName());
    const result = store.addText("hummus");
    expect(result.kind).toBe("added");
    expect(store.getList().map((l) => l.name)).toEqual(["hummus"]);
    expect(store.getQueue()).toHaveLength(1);
  });

  it("the queue, marks, cursor, epoch, clock, status and device ID survive a close and reopen", async () => {
    const name = dbName();
    const store = await openStore(name, { clock: testClock() });
    store.addText("hummus");
    store.transaction(() => {
      store.setEpoch("e7");
      store.setCursor(12);
      store.setStatus("server-problem");
      store.setInitialised(true);
      store.putMark(quarantined(store.getQueue()[0] as Op));
    });
    await store.close();
    const again = await openStore(name);
    expect(dump(again)).toEqual(dump(store));
    expect(again.getEpoch()).toBe("e7");
    expect(again.getCursor()).toBe(12);
    expect(again.getStatus()).toBe("server-problem");
    expect(again.getClock().ms).toBe(START);
    expect(again.getMarks()).toHaveLength(1);
    expect(again.phase).toBe("ready");
  });

  it("an add followed by a note edit before any sync is two queued operations and the view shows the note", async () => {
    const store = await openStore(dbName());
    store.addText("hummus");
    store.editLine(openLine(store, "hummus"), { note: "spicy" });
    expect(store.getQueue().map((op) => op.type)).toEqual(["add", "edit"]);
    expect(openLine(store, "hummus").note).toBe("spicy");
  });

  it("the queue keeps its order across a reload", async () => {
    const name = dbName();
    const store = await openStore(name);
    for (const text of ["a1", "b2", "c3", "d4", "e5", "f6"]) store.addText(text);
    await store.whenPersisted();
    const again = await openStore(name);
    expect(again.getQueue().map((op) => (op as AddOp).name)).toEqual([
      "a1",
      "b2",
      "c3",
      "d4",
      "e5",
      "f6",
    ]);
  });
});

describe("loading and epochs", () => {
  it("a first pull interrupted midway stays in the loading phase across a reload, never an empty list", async () => {
    const name = dbName();
    const store = await openStore(name);
    expect(mergeResponse(store, { kind: "epoch-changed", epoch: "e1" }).kind).toBe("epoch-changed");
    mergeResponse(
      store,
      okResponse({ rows: [{ table: "item", row: itemRow("i1", "Milk") }], cursor: 1, more: true }),
    );
    await store.close();
    const again = await openStore(name);
    expect(again.phase).toBe("loading");
    expect(again.getSnapshot().initialised).toBe(false);
    expect(again.getView().input().items).toHaveLength(1);
    mergeResponse(again, okResponse({ baseCursor: 1, cursor: 1, more: false }));
    expect(again.phase).toBe("ready");
    await again.close();
    expect((await openStore(name)).phase).toBe("ready");
  });

  it("an epoch change drops server rows and the cursor in ONE transaction and keeps the queue", async () => {
    const name = dbName();
    const flaky = flakyDisk();
    const store = await openStore(name, { openDisk: flaky.open });
    store.setEpoch("e1");
    store.addText("hummus");
    mergeResponse(
      store,
      okResponse({ rows: [{ table: "item", row: itemRow("i1", "Milk") }], cursor: 3 }),
    );
    await store.whenPersisted();
    const commits = flaky.commits.length;
    mergeResponse(store, { kind: "epoch-changed", epoch: "e2" });
    await store.whenPersisted();
    expect(flaky.commits.length).toBe(commits + 1);
    const again = await openStore(name);
    expect(again.listItems()).toEqual([]);
    expect(again.getCursor()).toBe(0);
    expect(again.getEpoch()).toBe("e2");
    expect(again.isInitialised()).toBe(false);
    expect(again.getQueue()).toHaveLength(1);
  });
});

describe("marks", () => {
  it("a quarantined operation moves from the queue to the marks with its item's name, in one commit", async () => {
    const name = dbName();
    const flaky = flakyDisk();
    const store = await openStore(name, { openDisk: flaky.open });
    store.setEpoch("e1");
    store.addText("hummus");
    const op = store.getQueue()[0] as Op;
    await store.whenPersisted();
    const commits = flaky.commits.length;
    mergeResponse(
      store,
      okResponse({ outcomes: [{ opId: op.id, status: "quarantined", code: "invalid" }] }),
    );
    expect(store.getQueue()).toEqual([]);
    expect(store.getList()).toEqual([]);
    expect(store.getSnapshot().marks[0]).toMatchObject({ opType: "add", itemName: "hummus" });
    await store.whenPersisted();
    expect(flaky.commits.length).toBe(commits + 1);
    const again = await openStore(name);
    expect(again.getSnapshot().marks[0]).toMatchObject({ itemName: "hummus" });
  });

  it("dismissing a mark removes it and persists", async () => {
    const name = dbName();
    const store = await openStore(name);
    store.addText("hummus");
    store.transaction(() => store.putMark(quarantined(store.getQueue()[0] as Op)));
    const id = store.getMarks()[0]?.opId as string;
    store.dismissMark(id);
    expect(store.getSnapshot().marks).toEqual([]);
    await store.whenPersisted();
    expect((await openStore(name)).getMarks()).toEqual([]);
  });

  it("names the item for every operation type after the operation has left the queue", async () => {
    const store = await openStore(dbName());
    store.transaction(() => {
      store.putItem(itemRow("i1", "Milk"));
      store.putItem(itemRow("i2", "Oat milk"));
      store.putAdd(addRow("a1", "i1"));
    });
    const base = { deviceId: "d", stamp: "s", deviceTime: 0, protocol: 1 };
    const ops: Op[] = [
      {
        ...base,
        id: "o1",
        type: "add",
        addId: "a9",
        itemId: "n1",
        name: "Kale",
        note: "",
        urgent: false,
      },
      { ...base, id: "o2", type: "add", addId: "a8", itemId: "i1", note: "", urgent: false },
      { ...base, id: "o3", type: "edit", addIds: ["gone", "a1"], note: "x" },
      { ...base, id: "o4", type: "check", addIds: ["a1"], date: "2026-12-24" },
      { ...base, id: "o5", type: "remove", addIds: ["a1"] },
      { ...base, id: "o6", type: "uncheck", targets: [{ addId: "a1", checks: ["c"] }] },
      { ...base, id: "o7", type: "rename", itemId: "i1", name: "Oat milk" },
      { ...base, id: "o8", type: "combine", sourceId: "i1", targetId: "i2" },
      { ...base, id: "o9", type: "dont-suggest", itemId: "i1", value: true },
    ];
    const notices = ops.map((op) => store.describeMark(quarantined(op)));
    expect(notices.map((n) => n.itemName)).toEqual([
      "Kale",
      "Milk",
      "Milk",
      "Milk",
      "Milk",
      "Milk",
      "Milk",
      "Milk",
      "Milk",
    ]);
    expect(notices[6]?.requestedName).toBe("Oat milk");
    expect(notices[7]?.requestedName).toBe("Oat milk");
    const taken: Mark = {
      opId: "o7",
      op: ops[6] as Op,
      outcome: "not-applied",
      ownerItemId: "i2",
    };
    expect(store.describeMark(taken).ownerName).toBe("Oat milk");
    const unknown = store.describeMark(
      quarantined({ ...base, id: "ox", type: "remove", addIds: ["zz"] }),
    );
    expect(unknown.itemName).toBeNull();
  });
});

describe("view cache and subscription", () => {
  it("keeps the view's identity until rows, the queue or the marks change", async () => {
    const store = await openStore(dbName());
    const view = store.getView();
    const snap = store.getSnapshot();
    expect(store.getView()).toBe(view);
    expect(store.getSnapshot()).toBe(snap);
    store.setCursor(4); // not view data
    expect(store.getView()).toBe(view);
    expect(store.getSnapshot()).not.toBe(snap);
    store.addText("rice");
    const next = store.getView();
    expect(next).not.toBe(view);
    expect(store.getView()).toBe(next);
    store.transaction(() => store.putMark(quarantined(store.getQueue()[0] as Op)));
    expect(store.getView()).not.toBe(next);
  });

  it("notifies after every change, and not for unsubscribed listeners", async () => {
    const store = await openStore(dbName());
    let calls = 0;
    const off = store.subscribe(() => {
      calls += 1;
    });
    store.addText("rice");
    expect(calls).toBe(1);
    store.transaction(() => {
      store.setCursor(1);
      store.setStatus("server-problem");
    });
    expect(calls).toBe(2);
    off();
    store.addText("beans");
    expect(calls).toBe(2);
  });

  it("a listener that throws does not stop the others", async () => {
    const store = await openStore(dbName());
    let calls = 0;
    store.subscribe(() => {
      throw new Error("bad");
    });
    store.subscribe(() => {
      calls += 1;
    });
    store.addText("rice");
    expect(calls).toBe(1);
  });
});

describe("actions", () => {
  it("each action queues exactly the expected operations with strictly increasing stamps, and the view reflects it at once", async () => {
    const clock = testClock();
    const store = await openStore(dbName(), { clock, newId: counterIds() });
    seed(store, ["Milk", "Flour"]);

    const tapped = store.addItem("item-0", { note: "2%", urgent: true });
    expect(store.getQueue().at(-1)).toMatchObject({
      type: "add",
      addId: tapped.addId,
      itemId: "item-0",
      note: "2%",
      urgent: true,
      deviceId: store.getDeviceId(),
      deviceTime: START,
      protocol: PROTOCOL_VERSION,
    });
    expect(openLine(store, "Milk")).toMatchObject({ note: "2%", urgent: true });

    store.addItem("item-1");
    store.editLine(openLine(store, "Flour"), { note: "bread", urgent: true });
    expect(store.getQueue().at(-1)).toMatchObject({
      type: "edit",
      addIds: openLine(store, "Flour").addIds,
      note: "bread",
      urgent: true,
    });

    clock.offset = -300; // UTC-5: 1_800_000_000_000 is 2027-01-15 08:00 UTC
    store.checkLine(openLine(store, "Flour"));
    const check = store.getQueue().at(-1) as CheckOp;
    expect(check).toMatchObject({ type: "check", date: "2027-01-15" });
    expect(check.addIds).toHaveLength(1);
    const checked = checkedLine(store, "Flour");

    store.uncheckLine(checked);
    const uncheck = store.getQueue().at(-1) as UncheckOp;
    expect(uncheck.targets).toEqual(checked.checks);
    expect(checked.checks[0]?.checks).toEqual([check.id]);
    expect(openLine(store, "Flour").addIds).toEqual(checked.addIds);

    store.removeLine(openLine(store, "Flour"));
    expect(store.getQueue().at(-1)).toMatchObject({ type: "remove", addIds: checked.addIds });
    expect(store.getList().map((l) => l.name)).toEqual(["Milk"]);

    // A pasted control character (here U+0085 and U+001F) is cleaned like any other spacing.
    store.renameItem("item-0", "  Whole\u0085  milk\u001f ");
    expect(store.getQueue().at(-1)).toMatchObject({
      type: "rename",
      itemId: "item-0",
      name: "Whole milk",
    });
    store.combineItems("item-1", "item-0");
    expect(store.getQueue().at(-1)).toMatchObject({
      type: "combine",
      sourceId: "item-1",
      targetId: "item-0",
    });
    store.setDontSuggest("item-0", true);
    expect(store.getQueue().at(-1)).toMatchObject({
      type: "dont-suggest",
      itemId: "item-0",
      value: true,
    });

    const ops = store.getQueue();
    const stamps = ops.map((op) => op.stamp);
    expect([...stamps].sort()).toEqual(stamps);
    expect(new Set(stamps).size).toBe(stamps.length);
    expect(new Set(ops.map((op) => op.id)).size).toBe(ops.length);
    await store.whenPersisted();
  });

  it("the date of a check is the device-local date at the offset", async () => {
    const clock = testClock(Date.UTC(2026, 11, 24, 2, 0), 0);
    const store = await openStore(dbName(), { clock });
    seed(store, ["Milk"]);
    store.addItem("item-0");
    clock.offset = -300; // still the 23rd locally
    store.checkLine(openLine(store, "Milk"));
    expect((store.getQueue().at(-1) as CheckOp).date).toBe("2026-12-23");
  });

  it("replaceLineItem removes the adds shown and adds the new item with the same note and urgent flag, in one commit", async () => {
    const flaky = flakyDisk();
    const store = await openStore(dbName(), { openDisk: flaky.open });
    store.addText("hummus", { urgent: true });
    store.editLine(openLine(store, "hummus"), { note: "garlic" });
    await store.whenPersisted();
    const before = flaky.commits.length;
    const line = openLine(store, "hummus");
    const result = store.replaceLineItem(line, "tahini");
    expect(result).toMatchObject({ kind: "added", isNew: true, name: "tahini", note: "garlic" });
    await store.whenPersisted();
    expect(flaky.commits.length).toBe(before + 1);
    const [remove, add] = store.getQueue().slice(-2);
    expect(remove).toMatchObject({ type: "remove", addIds: line.addIds });
    expect(add).toMatchObject({ type: "add", name: "tahini", note: "garlic", urgent: true });
    expect(store.getList().map((l) => l.name)).toEqual(["tahini"]);
  });

  it("replaceLineItem onto an existing item adds that item (no name sent)", async () => {
    const store = await openStore(dbName());
    seed(store, ["Flour"]);
    store.addText("hummus");
    const result = store.replaceLineItem(openLine(store, "hummus"), "flours");
    expect(result).toMatchObject({ kind: "added", isNew: false, itemId: "item-0", name: "Flour" });
    expect("name" in (store.getQueue().at(-1) as AddOp)).toBe(false);
  });

  it("refuses unusable input without writing", async () => {
    const store = await openStore(dbName());
    seed(store, ["Milk"]);
    expect(() => store.addItem("nope")).toThrow(/invalid/);
    expect(() => store.addItem("item-0", { note: "x".repeat(501) })).toThrow(/invalid/);
    expect(() => store.combineItems("item-0", "item-0")).toThrow(/invalid/);
    expect(() => store.renameItem("item-0", "   ")).toThrow(/invalid/);
    expect(store.addText("   ")).toEqual({ kind: "empty" });
    expect(store.addText("x".repeat(121))).toMatchObject({ kind: "invalid", field: "name" });
    expect(store.getQueue()).toEqual([]);
  });

  it("a line over the id limit is split across operations", async () => {
    const store = await openStore(dbName());
    store.transaction(() => {
      store.putItem(itemRow("i1", "Milk"));
      for (let i = 0; i < 250; i++) store.putAdd(addRow(`a${String(i).padStart(3, "0")}`, "i1"));
    });
    store.removeLine(openLine(store, "Milk"));
    expect(store.getQueue().map((op) => (op as { addIds: string[] }).addIds.length)).toEqual([
      200, 50,
    ]);
  });

  it("refuses actions in the error state and when not open, and writes nothing", async () => {
    const flaky = flakyDisk([1]);
    const store = await openStore(dbName(), { openDisk: flaky.open });
    seed(store, ["Milk"]);
    await store.whenPersisted().catch(() => undefined);
    expect(store.phase).toBe("error");
    const actions: Array<() => unknown> = [
      () => store.addItem("item-0"),
      () => store.addText("rice"),
      () => store.renameItem("item-0", "x"),
      () => store.setDontSuggest("item-0", true),
      () => store.dismissMark("x"),
    ];
    for (const action of actions)
      expect(action).toThrow(expect.objectContaining({ code: "commit-failed" }));
    expect(flaky.attempts()).toBe(1);
  });
});

describe("typed text", () => {
  it("matches an existing item by singular/plural and takes a quantity as the note", async () => {
    const store = await openStore(dbName());
    seed(store, ["Flour", "Olive"]);
    const plural = store.addText("flours");
    expect(plural).toMatchObject({ kind: "added", itemId: "item-0", isNew: false, note: "" });
    const quantity = store.addText("2 cups flour");
    expect(quantity).toMatchObject({
      kind: "added",
      itemId: "item-0",
      isNew: false,
      note: "2 cups",
      name: "Flour",
    });
    const op = store.getQueue().at(-1) as AddOp;
    expect(op).toMatchObject({ itemId: "item-0", note: "2 cups" });
    expect(op.name).toBeUndefined();
    expect(store.addText("olives")).toMatchObject({ itemId: "item-1", isNew: false });
  });

  it("proposes a new item under a fresh ID when nothing matches, and the next typing finds it", async () => {
    const store = await openStore(dbName());
    const first = store.addText("2 cups quinoa");
    if (first.kind !== "added") throw new Error("expected added");
    expect(first).toMatchObject({ isNew: true, name: "quinoa", note: "2 cups" });
    const op = store.getQueue()[0] as AddOp;
    expect(op).toMatchObject({ name: "quinoa", itemId: first.itemId, note: "2 cups" });
    expect(first.itemId).toMatch(/^[0-9a-f-]{36}$/);
    const second = store.addText("quinoas");
    expect(second).toMatchObject({ kind: "added", isNew: false, itemId: first.itemId });
    expect(matchKey("quinoas")).toBe(matchKey("quinoa"));
  });
});

describe("two phones against the in-memory server", () => {
  async function syncAll(store: LocalStore, server: MemoryServerStore, now: number) {
    for (let round = 0; round < 10; round++) {
      const request = JSON.parse(
        JSON.stringify(buildRequest(store, { deviceId: store.getDeviceId() })),
      );
      const response = JSON.parse(JSON.stringify(applySync(server, request, { now })));
      const result = mergeResponse(store, response);
      if (result.kind === "ok" && !result.more && store.getQueue().length === 0) break;
    }
    await store.whenPersisted();
  }

  it("add, sync, check, sync: both converge, and a reload shows the same", async () => {
    const server = new MemoryServerStore();
    const clockA = testClock(START, 0);
    const clockB = testClock(START + 1000, 0);
    const nameA = dbName();
    const nameB = dbName();
    const a = await openStore(nameA, { clock: clockA });
    const b = await openStore(nameB, { clock: clockB });
    expect(a.getDeviceId()).not.toBe(b.getDeviceId());

    a.addText("hummus");
    a.addText("2 cups flour");
    await syncAll(a, server, START + 10);
    await syncAll(b, server, START + 20);
    expect(b.phase).toBe("ready");
    expect(b.getList().map((l) => l.name)).toEqual(["hummus", "flour"]);

    clockB.ms += 5000;
    b.checkLine(openLine(b, "hummus"));
    expect(b.getList().find((l) => l.name === "hummus")?.kind).toBe("checked");
    await syncAll(b, server, START + 30);
    await syncAll(a, server, START + 40);
    expect(a.getList().find((l) => l.name === "hummus")?.kind).toBe("checked");
    expect(a.getQueue()).toEqual([]);
    expect(b.getQueue()).toEqual([]);

    const rows = (s: LocalStore) => ({
      adds: [...s.listAdds()].sort((x, y) => (x.id < y.id ? -1 : 1)),
      items: [...s.listItems()].sort((x, y) => (x.id < y.id ? -1 : 1)),
    });
    expect(rows(a)).toEqual(rows(b));
    const snapshot = server.snapshot();
    expect(rows(a).adds).toEqual(snapshot.adds);
    expect(rows(a).items).toEqual(snapshot.items);

    await a.close();
    const again = await openStore(nameA, { clock: clockA });
    expect(dump(again)).toEqual(dump(a));
    expect(again.phase).toBe("ready");
    expect(again.getList()).toEqual(a.getList());
  });
});

describe("performance", () => {
  it("opens a database with 1,500 items, 3,000 adds and 8,000 purchases and builds the first view quickly", async () => {
    const name = dbName();
    const seedStore = await openStore(name);
    const items = Array.from({ length: 1500 }, (_, i) => itemRow(`i${i}`, `grocery ${i}`));
    seedStore.transaction(() => {
      seedStore.setInitialised(true);
      for (const row of items) seedStore.putItem(row);
      for (let i = 0; i < 3000; i++) {
        seedStore.putAdd(addRow(`a${i}`, `i${i % 1500}`, i % 3 === 0 ? { removedStamp: "z" } : {}));
      }
      for (let i = 0; i < 8000; i++) {
        seedStore.putPurchase({
          id: `p${i}`,
          itemId: `i${i % 1500}`,
          date: `2026-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
        });
      }
    });
    await seedStore.close();

    const start = performance.now();
    const store = await openStore(name, { clock: testClock(Date.UTC(2026, 11, 24, 12)) });
    const view = store.getView();
    const grid = store.getGrid();
    const list = store.getList();
    const elapsed = performance.now() - start;
    expect(store.listPurchases()).toHaveLength(8000);
    expect(view.input().adds).toHaveLength(3000);
    expect(grid.length).toBeGreaterThan(0);
    expect(list.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(5000);
  });
});

describe("operations stay inside the server's size limit", () => {
  it("un-checking a line of 400 checked adds makes operations that each pass the limits", async () => {
    const store = await openStore(dbName());
    seed(store, ["Flour"]);
    for (let i = 0; i < 400; i++) store.addItem("item-0");
    store.checkLine(openLine(store, "Flour"));
    const checked = checkedLine(store, "Flour");
    expect(checked.checks).toHaveLength(400);

    const before = store.getQueue().length;
    store.uncheckLine(checked);
    const unchecks = store.getQueue().slice(before) as UncheckOp[];
    expect(unchecks.length).toBeGreaterThan(2); // the old 200-per-operation chunks were too big
    for (const op of unchecks) expect(operationLimitProblem(op)).toBeNull();
    expect(unchecks.flatMap((op) => op.targets)).toEqual(checked.checks);
  });

  it("checking and removing 400 adds also pass the limits", async () => {
    const store = await openStore(dbName());
    seed(store, ["Flour"]);
    for (let i = 0; i < 400; i++) store.addItem("item-0");
    let before = store.getQueue().length;
    store.checkLine(openLine(store, "Flour"));
    for (const op of store.getQueue().slice(before)) expect(operationLimitProblem(op)).toBeNull();
    store.uncheckLine(checkedLine(store, "Flour"));
    before = store.getQueue().length;
    store.removeLine(openLine(store, "Flour"));
    for (const op of store.getQueue().slice(before)) expect(operationLimitProblem(op)).toBeNull();
  });
});

describe("whenSettled", () => {
  it("waits for a commit queued while it was waiting", async () => {
    const gate = gatedDisk();
    const store = await openStore(dbName(), { openDisk: gate.open });
    gate.holding = true;
    store.addText("milk");
    let settled = false;
    const waiting = store.whenSettled().then(() => {
      settled = true;
    });
    store.addText("eggs"); // queued behind the first, after whenSettled was called
    await tick(); // both commits are now parked at the gate or behind it
    gate.releaseOne();
    for (let i = 0; i < 20; i++) await tick();
    expect(settled).toBe(false);
    gate.holding = false;
    gate.releaseOne();
    await waiting;
    expect(settled).toBe(true);
    expect(gate.pending()).toBe(0);
  });
});

function counterIds(): () => string {
  let n = 0;
  return () => `id-${String(++n).padStart(4, "0")}`;
}
