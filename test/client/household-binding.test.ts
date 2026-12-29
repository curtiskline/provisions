// The phone is bound to the household its data came from. A phone that holds household A's list and
// unsent operations and then meets a session of household B must never send A's operations anywhere,
// must not show A's list as B's, and must end up holding exactly B's list.
//
// The servers here follow the Worker's rule (a request that names another household is answered
// "wrong-household" and applies nothing) over the real sync logic, and keep every request body the
// phone sends, so "nothing of A's was sent" is read off the wire and not off the phone's own state.

import { afterEach, describe, expect, it, vi } from "vitest";
import { formatStamp } from "../../shared/clock.ts";
import type { Op } from "../../shared/ops.ts";
import { PROTOCOL_VERSION, type SyncRequest } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import type { SessionResult } from "../../src/auth/client.ts";
import { type DiskSnapshot, openDisk } from "../../src/data/db.ts";
import { LocalStore } from "../../src/data/store.ts";
import {
  classifyResponse,
  createSyncEngine,
  type FetchLike,
  type SyncEngine,
  type SyncEnvironment,
  type SyncTiming,
} from "../../src/data/sync.ts";
import { MemoryServerStore } from "../shared/memory-server-store.ts";
import { op } from "../shared/op-helpers.ts";
import {
  channelBus,
  cleanupMounted,
  fakeAuth,
  makeApp,
  settle,
  settleUntil,
} from "./app-helpers.tsx";
import { addRow, dbName, itemRow, START, testClock } from "./helpers.ts";

const engines: SyncEngine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
  await cleanupMounted();
  vi.restoreAllMocks();
});

const handlers = { onVersionChange: () => undefined, onClose: () => undefined };
const A = "household-a";
const B = "household-b";
const C = "household-c";
/** The operations household A's phone holds unsent, and what they say. */
const A_OPS = ["a-op-1", "a-op-2"];
const A_TEXT = ["Apricot jam", "Apple"];

/** One household's object, as the Worker would serve it. */
class Household {
  readonly store = new MemoryServerStore();
  readonly id: string;
  constructor(id: string) {
    this.id = id;
    this.store.epoch = `epoch-${id}`;
  }
  /** Put one item on this household's list, as one of its own phones would. */
  seed(name: string, addId: string): void {
    const response = applySync(
      this.store,
      {
        protocol: PROTOCOL_VERSION,
        epoch: this.store.epoch,
        deviceId: `phone-of-${this.id}`,
        householdId: this.id,
        operations: [op.addTyped(`phone-of-${this.id}`, START, addId, `item-${addId}`, name)],
        cursor: 0,
      },
      { now: START },
    );
    expect(response.kind).toBe("ok");
  }
}

/** Households behind one fake network. The caller's household is `session`. */
class Network {
  readonly households = new Map<string, Household>();
  /** Every request body any phone sent, as sent. */
  readonly bodies: string[] = [];
  /** The household the cookie belongs to; null answers a JSON 401. */
  session: string | null;
  /** Answers instead of the server's, for the request numbered n (1-based), when it returns one. */
  override: ((request: SyncRequest, n: number) => unknown) | null = null;
  /** While set, a request waits for it after it was sent and before the server answers. */
  hold: Promise<void> | null = null;
  constructor(ids: string[], session: string | null) {
    for (const id of ids) this.households.set(id, new Household(id));
    this.session = session;
  }
  household(id: string): Household {
    return this.households.get(id) as Household;
  }
  get requests(): SyncRequest[] {
    return this.bodies.map((body) => JSON.parse(body) as SyncRequest);
  }
  /** A fetch for one tab, which also keeps that tab's own bodies. */
  fetchFor(own: string[] = []): FetchLike {
    return async (_url, init) => {
      this.bodies.push(init.body);
      own.push(init.body);
      const number = this.bodies.length;
      const request = JSON.parse(init.body) as SyncRequest;
      const reply = (value: unknown, status = 200) => ({
        status,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify(value),
      });
      if (this.hold !== null) await this.hold;
      const overridden = this.override?.(request, number);
      if (overridden !== undefined) return reply(overridden);
      if (this.session === null) return reply({ error: "unauthorized" }, 401);
      if (request.householdId !== this.session) {
        return reply({ kind: "wrong-household", householdId: this.session });
      }
      return reply(applySync(this.household(this.session).store, request, { now: START }));
    };
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function idle(...running: SyncEngine[]): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await tick();
    await Promise.all(running.map((engine) => engine.whenIdle()));
  }
}

function makeEngine(
  store: LocalStore,
  net: Network,
  options: {
    bus?: ReturnType<typeof channelBus>;
    tabId?: string;
    own?: string[];
    timing?: Partial<SyncTiming>;
    env?: Partial<SyncEnvironment>;
  } = {},
): SyncEngine {
  const engine = createSyncEngine(store, {
    env: {
      fetch: net.fetchFor(options.own),
      createChannel: options.bus === undefined ? () => null : options.bus.create,
      locks: null,
      isVisible: () => true,
      isOnline: () => true,
      ...options.env,
    },
    timing: { pollMs: 3_600_000, ...options.timing },
    ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
  });
  engines.push(engine);
  return engine;
}

function aOp(id: string, addId: string, name: string): Op {
  return {
    ...op.addTyped("phone-a", START + 10, addId, `item-${addId}`, name),
    id,
    stamp: formatStamp(START + 10, 0, "phone-a"),
  };
}

/**
 * A database as a phone bound to household A leaves it: A's rows, A's epoch and cursor, two unsent
 * operations and a notice about one. Written straight to the disk, so these tests do not depend on
 * how the store itself binds.
 */
async function phoneBoundToA(name: string, householdId = A): Promise<void> {
  const disk = await openDisk(name, handlers);
  const queued = [
    aOp(A_OPS[0] as string, "add-a1", "Apricot jam"),
    aOp(A_OPS[1] as string, "add-a2", "Apple"),
  ];
  await disk.commit([
    { kind: "put", store: "items", value: itemRow("item-a0", "Almond milk") },
    { kind: "put", store: "adds", value: addRow("add-a0", "item-a0") },
    ...queued.map((queuedOp, index) => ({
      kind: "put" as const,
      store: "queue" as const,
      value: {
        key: `${queuedOp.stamp}|00000000${index + 1}|${queuedOp.id}`,
        op: queuedOp,
        householdId,
      },
    })),
    {
      kind: "put",
      store: "marks",
      value: { opId: A_OPS[0], op: queued[0], outcome: "quarantined", code: "invalid" },
    },
    { kind: "meta", key: "householdId", value: householdId },
    { kind: "meta", key: "epoch", value: `epoch-${householdId}` },
    { kind: "meta", key: "cursor", value: 5 },
    { kind: "meta", key: "initialised", value: true },
    { kind: "meta", key: "clock", value: { ms: START + 10, counter: 0 } },
  ]);
  disk.close();
}

async function readDisk(name: string): Promise<DiskSnapshot> {
  const disk = await openDisk(name, handlers);
  const snapshot = await disk.readAll();
  disk.close();
  return snapshot;
}

const openedStore = async (name: string): Promise<LocalStore> => {
  const store = new LocalStore({ name, clock: testClock() });
  await store.open();
  return store;
};

function sessionOf(householdId: string | null): SessionResult {
  return { kind: "signed-in", email: "birch-owner@example.com", householdId };
}

function authAnswering(answer: () => SessionResult): ReturnType<typeof fakeAuth> {
  const auth = fakeAuth();
  auth.session.mockImplementation(async () => answer());
  return auth;
}

/** Nothing of household A's is left in the store: not in memory, not on disk. */
async function expectNothingOfA(store: LocalStore, name: string): Promise<void> {
  expect(store.getQueue()).toEqual([]);
  expect(store.getMarks()).toEqual([]);
  expect(JSON.stringify([store.listItems(), store.listAdds()])).not.toMatch(/Almond|Apricot|Apple/);
  const onDisk = await readDisk(name);
  expect(onDisk.queue).toEqual([]);
  expect(onDisk.marks).toEqual([]);
  expect(JSON.stringify([onDisk.items, onDisk.adds])).not.toMatch(/Almond|Apricot|Apple/);
}

describe("the leak: a phone bound to A meets a session of B", () => {
  it("start-up with a cached list: sends nothing of A's under B's id, holds nothing of A's, loads B's list", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], B);
    net.household(B).seed("Blueberry tart", "add-b1");

    const store = new LocalStore({ name, clock: testClock() });
    const engine = makeEngine(store, net);
    const app = makeApp({ store, engine, auth: authAnswering(() => sessionOf(B)) });
    await app.session.start();
    await settle();
    await idle(engine);

    // Until the session answer arrives the engine may ask under A's id (as it did before this
    // change); the server refuses that and applies nothing. Every request made under B's id carries
    // nothing of A's.
    const asked = net.requests.map((request, index) => ({
      request,
      body: net.bodies[index] as string,
    }));
    expect(asked.some(({ request }) => request.householdId === B)).toBe(true);
    for (const { request, body } of asked) {
      if (request.householdId !== B) continue;
      for (const id of A_OPS) expect(body).not.toContain(id);
      for (const text of A_TEXT) expect(body).not.toContain(text);
      expect(body).not.toContain(`epoch-${A}`);
    }
    // B's object holds only what B put there; A's was never touched.
    expect(
      net
        .household(B)
        .store.snapshot()
        .adds.map((row) => row.id),
    ).toEqual(["add-b1"]);
    expect(net.household(A).store.snapshot().adds).toEqual([]);
    // The phone: B's list, nothing of A's, in memory and on disk.
    await expectNothingOfA(store, name);
    expect(store.getHouseholdId()).toBe(B);
    expect(store.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
    expect(store.getEpoch()).toBe(`epoch-${B}`);
    expect((await readDisk(name)).meta.householdId).toBe(B);
  });

  it("a sign-in on this page load: the session is asked first, so A's list is never shown as B's and nothing of A's is sent", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], null);
    net.household(B).seed("Blueberry tart", "add-b1");
    const store = new LocalStore({ name, clock: testClock() });
    const engine = makeEngine(store, net);
    let answer: SessionResult = { kind: "signed-out" };
    const app = makeApp({ store, engine, auth: authAnswering(() => answer) });
    await app.session.start();
    await idle(engine);
    // The old session was refused: A's list and queue are kept (an ended session loses nothing).
    expect(engine.getSnapshot().state).toBe("signed-out");
    expect(store.getHouseholdId()).toBe(A);
    expect(store.getQueue().map((queued) => queued.id)).toEqual(A_OPS);
    net.bodies.length = 0;

    // Signing in as a member of B. Watch what the list holds at the moment it is shown again.
    net.session = B;
    answer = sessionOf(B);
    app.session.showSignIn(); // "Sign in to sync", as the banner does
    let shown: unknown = null;
    app.session.subscribe(() => {
      if (app.session.getSnapshot().phase.kind === "ready" && shown === null) {
        shown = { items: store.listItems().map((row) => row.name), queue: store.getQueue().length };
      }
    });
    await app.session.signedIn("birch-owner@example.com");
    await idle(engine);

    expect(shown).toEqual({ items: [], queue: 0 });
    expect(net.bodies.length).toBeGreaterThan(0);
    for (const body of net.bodies) {
      for (const id of A_OPS) expect(body).not.toContain(id);
      for (const text of A_TEXT) expect(body).not.toContain(text);
    }
    expect(net.household(A).store.snapshot().adds).toEqual([]);
    expect(
      net
        .household(B)
        .store.snapshot()
        .adds.map((row) => row.id),
    ).toEqual(["add-b1"]);
    await expectNothingOfA(store, name);
    expect(store.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
  });

  it("the same household again keeps the list and the queue and sends the queue", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], A);
    const store = new LocalStore({ name, clock: testClock() });
    const engine = makeEngine(store, net);
    const app = makeApp({ store, engine, auth: authAnswering(() => sessionOf(A)) });
    await app.session.start();
    await idle(engine);
    expect(store.getHouseholdId()).toBe(A);
    expect(
      net
        .household(A)
        .store.snapshot()
        .adds.map((row) => row.id)
        .sort(),
    ).toEqual(["add-a1", "add-a2"]);
    expect(store.getQueue()).toEqual([]);
  });
});

describe("binding", () => {
  it("a fresh phone binds on its first session answer, before it syncs", async () => {
    const net = new Network([B], B);
    net.household(B).seed("Blueberry tart", "add-b1");
    const name = dbName();
    const store = new LocalStore({ name, clock: testClock() });
    const engine = makeEngine(store, net);
    const app = makeApp({ store, engine, auth: authAnswering(() => sessionOf(B)) });
    await app.session.start();
    await idle(engine);
    expect(store.getHouseholdId()).toBe(B);
    // The first request already carried the household: no wrong-household round was needed.
    expect(net.requests[0]?.householdId).toBe(B);
    expect(store.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
    expect((await readDisk(name)).meta.householdId).toBe(B);
  });

  it("a session answer with no household id leaves the phone unbound until the server names it", async () => {
    const net = new Network([B], B);
    net.household(B).seed("Blueberry tart", "add-b1");
    const store = new LocalStore({ name: dbName(), clock: testClock() });
    const engine = makeEngine(store, net);
    const app = makeApp({ store, engine, auth: authAnswering(() => sessionOf(null)) });
    await app.session.start();
    await idle(engine);
    expect(net.requests[0]?.householdId).toBe("");
    expect(store.getHouseholdId()).toBe(B);
    expect(store.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
  });

  it("wrong-household with an empty stored id binds, keeps the queue and sends it", async () => {
    const net = new Network([B], B);
    const store = await openedStore(dbName());
    store.addText("Oat milk");
    store.addText("Rice");
    await store.whenPersisted();
    expect(store.getHouseholdId()).toBe("");
    expect(store.getQueue()).toHaveLength(2);

    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);

    expect(net.requests[0]?.householdId).toBe("");
    expect(store.getHouseholdId()).toBe(B);
    // Both operations are in B's list, once each, and the phone's queue is answered.
    expect(net.household(B).store.snapshot().adds).toHaveLength(2);
    expect(store.getQueue()).toEqual([]);
    for (const request of net.requests.slice(1)) expect(request.householdId).toBe(B);
  });

  it("operations made while unbound are stamped with the household when the phone binds", async () => {
    const name = dbName();
    const store = await openedStore(name);
    store.addText("Oat milk");
    await store.whenPersisted();
    expect((await readDisk(name)).queue.map((record) => record.householdId)).toEqual([""]);
    expect(await store.learnHousehold(B)).toBe("bound");
    expect(store.getQueue()).toHaveLength(1);
    expect((await readDisk(name)).queue.map((record) => record.householdId)).toEqual([B]);
    store.addText("Rice");
    await store.whenPersisted();
    expect((await readDisk(name)).queue.map((record) => record.householdId)).toEqual([B, B]);
  });
});

describe("operations of another household", () => {
  /** A queue record stamped with a household other than the database's own (it should never exist). */
  async function withForeignOperation(name: string): Promise<void> {
    await phoneBoundToA(name);
    const foreign = aOp("foreign-op-1", "add-f1", "Fig jam");
    const disk = await openDisk(name, handlers);
    await disk.commit([
      {
        kind: "put",
        store: "queue",
        value: { key: `${foreign.stamp}|000000009|${foreign.id}`, op: foreign, householdId: C },
      },
    ]);
    disk.close();
  }

  it("are never in a request, in the queue the screens count, or in what is replayed", async () => {
    const name = dbName();
    await withForeignOperation(name);
    const store = await openedStore(name);
    expect(store.getQueue().map((queued) => queued.id)).toEqual(A_OPS);
    expect(store.getSnapshot().queueLength).toBe(2);
    expect(JSON.stringify(store.getView().input().items)).not.toContain("Fig jam");
    const net = new Network([A], A);
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(net.bodies.length).toBeGreaterThan(0);
    for (const body of net.bodies) expect(body).not.toContain("foreign-op-1");
    expect(
      net
        .household(A)
        .store.snapshot()
        .adds.map((row) => row.id)
        .sort(),
    ).toEqual(["add-a1", "add-a2"]);
  });

  it("are deleted when the phone rebinds, not skipped for ever", async () => {
    const name = dbName();
    await withForeignOperation(name);
    const store = await openedStore(name);
    expect((await readDisk(name)).queue).toHaveLength(3);
    await store.learnHousehold(B);
    expect((await readDisk(name)).queue).toEqual([]);
  });
});

describe("rebinding", () => {
  it("wrong-household with a different stored id wipes everything of the old household and carries on", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], B);
    net.household(B).seed("Blueberry tart", "add-b1");
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);

    // The one request made under A's id was refused and applied nothing; nothing of A's after it.
    expect(net.requests[0]?.householdId).toBe(A);
    for (const body of net.bodies.slice(1)) {
      for (const id of A_OPS) expect(body).not.toContain(id);
      for (const text of A_TEXT) expect(body).not.toContain(text);
    }
    expect(net.household(A).store.snapshot().adds).toEqual([]);
    expect(
      net
        .household(B)
        .store.snapshot()
        .adds.map((row) => row.id),
    ).toEqual(["add-b1"]);
    await expectNothingOfA(store, name);
    expect(store.getHouseholdId()).toBe(B);
    expect(store.getEpoch()).toBe(`epoch-${B}`);
    expect(store.getList().map((line) => line.name)).toEqual(["Blueberry tart"]);
    expect(engine.getSnapshot().state).toBe("idle");
  });

  it("the wipe is one store transaction: rows, queue, notices, epoch, cursor and the id change together", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const store = await openedStore(name);
    expect(store.getList().length).toBeGreaterThan(0); // builds the memoised view the wipe must drop
    const commits: number[] = [];
    const original = store.transaction.bind(store);
    vi.spyOn(store, "transaction").mockImplementation(((fn: () => unknown) => {
      commits.push(1);
      return original(fn);
    }) as typeof store.transaction);

    expect(await store.learnHousehold(B)).toBe("rebound");
    expect(commits).toHaveLength(1);
    expect(store.getList()).toEqual([]);
    expect(store.getView().input().items).toEqual([]);
    expect(store.getEpoch()).toBe("");
    expect(store.getCursor()).toBe(0);
    expect(store.isInitialised()).toBe(false);
    expect(store.getSnapshot().phase).toBe("loading");
    expect(store.getSnapshot().queueLength).toBe(0);
    expect(store.getSnapshot().marks).toEqual([]);
    const onDisk = await readDisk(name);
    expect(onDisk.meta).toMatchObject({ householdId: B, epoch: "", cursor: 0, initialised: false });
    // The device and its clock are the device's, not the household's.
    expect(store.getDeviceId()).not.toBe("");
  });

  it("a household the store already holds changes nothing, and nothing is written", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const store = await openedStore(name);
    const writes = vi.spyOn(store, "transaction");
    expect(await store.learnHousehold(A)).toBe("same");
    expect(writes).not.toHaveBeenCalled();
    expect(store.getQueue()).toHaveLength(2);
  });

  it("the loop guard: the same household named again stops the engine and wipes nothing a second time", async () => {
    // A server that keeps saying "B", whatever the request names.
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], B);
    net.override = () => ({ kind: "wrong-household", householdId: B });
    const store = await openedStore(name);
    const reset = vi.spyOn(store, "resetForHousehold");
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot().state).toBe("server-problem");
    // Work done after the one rebind survives the repeated answers.
    store.addText("Pears");
    await store.whenPersisted();
    await engine.syncNow();
    await idle(engine);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(store.getQueue()).toHaveLength(1);
    expect(engine.getSnapshot().state).toBe("server-problem");
  });

  it("the loop guard trips on the THIRD wrong-household answer in a row, after two wipes", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B, C], B);
    const flip = [B, C, B, C, B, C];
    net.override = (_request, n) => ({ kind: "wrong-household", householdId: flip[n - 1] });
    const store = await openedStore(name);
    const reset = vi.spyOn(store, "resetForHousehold");
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(reset).toHaveBeenCalledTimes(2);
    expect(store.getHouseholdId()).toBe(C);
    expect(engine.getSnapshot().state).toBe("server-problem");
  });

  it("two legitimate household changes straight after one another (A to B to C) end bound to C, one wipe each, syncing", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B, C], C);
    net.household(C).seed("Cherry pie", "add-c1");
    net.override = (_request, n) =>
      n === 1
        ? { kind: "wrong-household", householdId: B }
        : n === 2
          ? { kind: "wrong-household", householdId: C }
          : undefined;
    const store = await openedStore(name);
    const reset = vi.spyOn(store, "resetForHousehold");
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(reset).toHaveBeenCalledTimes(2);
    expect(store.getHouseholdId()).toBe(C);
    expect(store.listItems().map((row) => row.name)).toEqual(["Cherry pie"]);
    expect(engine.getSnapshot().state).toBe("idle");
  });

  it("a phone the guard stopped recovers by itself, with a fresh count, when the server answers properly", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B, C], C);
    net.household(C).seed("Cherry pie", "add-c1");
    const flip = [B, C, B];
    net.override = (_request, n) =>
      n <= 3 ? { kind: "wrong-household", householdId: flip[n - 1] } : undefined;
    const store = await openedStore(name);
    const reset = vi.spyOn(store, "resetForHousehold");
    const engine = makeEngine(store, net, { timing: { backoffBaseMs: 1, backoffCapMs: 2 } });
    engine.start();
    await settleUntil(() => engine.getSnapshot().state === "idle" && store.isInitialised());
    // Two wipes before the guard tripped; the retry after the backoff started a fresh count.
    expect(reset).toHaveBeenCalledTimes(2);
    expect(store.getHouseholdId()).toBe(C);
    expect(store.listItems().map((row) => row.name)).toEqual(["Cherry pie"]);
  });

  it("after the guard trips, the retry starts a fresh count: a legitimate change is followed, not refused", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B, C], B);
    net.household(B).seed("Blueberry tart", "add-b1");
    const flip = [B, C, C, B];
    // Requests 1 and 2 are two household changes; request 3 names the household it carried (a trip);
    // request 4 (after the backoff) is a real change back to B.
    net.override = (_request, n) =>
      n <= 4 ? { kind: "wrong-household", householdId: flip[n - 1] } : undefined;
    const store = await openedStore(name);
    const reset = vi.spyOn(store, "resetForHousehold");
    const engine = makeEngine(store, net, { timing: { backoffBaseMs: 1, backoffCapMs: 2 } });
    engine.start();
    await settleUntil(() => engine.getSnapshot().state === "idle" && store.isInitialised());
    expect(reset).toHaveBeenCalledTimes(3);
    expect(store.getHouseholdId()).toBe(B);
    expect(store.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
  });

  it("an answer that names the household the request already carried trips the guard at once", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A], A);
    net.override = () => ({ kind: "wrong-household", householdId: A });
    const store = await openedStore(name);
    const reset = vi.spyOn(store, "resetForHousehold");
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(reset).not.toHaveBeenCalled();
    expect(engine.getSnapshot().state).toBe("server-problem");
    expect(store.getQueue()).toHaveLength(2);
  });

  it("a wrong-household answer whose id is not an id is a malformed answer, never a bind", async () => {
    for (const id of ["../x", "has space", "x".repeat(65), ""]) {
      const body = JSON.stringify({ kind: "wrong-household", householdId: id });
      expect(classifyResponse(200, "application/json", body)).toEqual({ kind: "offline" });
    }
    const name = dbName();
    const net = new Network([B], B);
    net.override = () => ({ kind: "wrong-household", householdId: "../x" });
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(store.getHouseholdId()).toBe("");
  });

  it("the guard clears after an ordinary answer, so a later, real switch still works", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B, C], B);
    net.household(B).seed("Blueberry tart", "add-b1");
    net.household(C).seed("Cherry pie", "add-c1");
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(store.getHouseholdId()).toBe(B);
    net.session = C;
    await engine.syncNow();
    await idle(engine);
    expect(store.getHouseholdId()).toBe(C);
    expect(store.listItems().map((row) => row.name)).toEqual(["Cherry pie"]);
  });
});

describe("in flight", () => {
  it("a response that arrives after the rebind adds no rows, moves no cursor and removes nothing", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], A);
    net.household(A).seed("Almond butter", "add-a9");
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.start();
    await idle();
    // The request under A's id is on its way (A's server will answer it ok, with A's rows).
    expect(net.requests).toHaveLength(1);
    expect(net.requests[0]?.householdId).toBe(A);

    // Meanwhile the session answer names B, and the phone rebinds.
    net.session = B;
    await engine.learnHousehold(B);
    expect(store.getHouseholdId()).toBe(B);
    net.hold = null;
    release();
    await idle(engine);

    // Nothing of that answer reached the store; the phone then synced under B's id.
    expect(net.requests.slice(1).every((request) => request.householdId === B)).toBe(true);
    expect(store.listItems()).toEqual([]);
    expect(store.getEpoch()).toBe(`epoch-${B}`);
    await expectNothingOfA(store, name);
  });
});

describe("in flight, whatever the answer", () => {
  it("an epoch-changed answer of the old household, arriving after the rebind, is not applied either", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], A);
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    net.override = (request) =>
      request.householdId === A ? { kind: "epoch-changed", epoch: "epoch-a-restored" } : undefined;
    engine.start();
    await idle();
    expect(net.requests).toHaveLength(1);
    await store.learnHousehold(B);
    // After the rebind nothing more is answered (a 401), so the state stays exactly as the rebind left it.
    net.session = null;
    net.hold = null;
    release();
    await idle(engine);
    expect(store.getHouseholdId()).toBe(B);
    expect(store.getEpoch()).not.toBe("epoch-a-restored");
    expect((await readDisk(name)).meta.epoch).not.toBe("epoch-a-restored");
  });
});

/** Time that moves only when told to: timers fire in order, and the app settles between them. */
class FakeTime {
  ms = 0;
  /** Every delay asked for, in order. */
  readonly delays: number[] = [];
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();
  readonly env = {
    setTimeout: (callback: () => void, delay: number): unknown => {
      this.delays.push(delay);
      const id = this.nextId++;
      this.timers.set(id, { at: this.ms + delay, callback });
      return id;
    },
    clearTimeout: (handle: unknown): void => {
      this.timers.delete(handle as number);
    },
    now: (): number => START + this.ms,
    random: (): number => 1,
  };
  async advance(total: number, step: number, settle: () => Promise<void>): Promise<void> {
    const end = this.ms + total;
    while (this.ms < end) {
      this.ms = Math.min(end, this.ms + step);
      for (const [id, timer] of [...this.timers]) {
        if (timer.at <= this.ms) {
          this.timers.delete(id);
          timer.callback();
        }
      }
      await settle();
    }
  }
}

describe("a server that keeps flipping the household", () => {
  const flip = (request: SyncRequest) => ({
    kind: "wrong-household",
    householdId: request.householdId === B ? C : B,
  });

  it("is waited for longer after each trip: about a hundred wipes an hour, not thousands, and one ok answer returns the wait to the base", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B, C], B);
    net.override = flip;
    const store = await openedStore(name);
    const reset = vi.spyOn(store, "resetForHousehold");
    const time = new FakeTime();
    const engine = makeEngine(store, net, {
      env: time.env,
      timing: { backoffBaseMs: 3000, backoffCapMs: 60_000 },
    });
    const settle = () => idle(engine);
    engine.start();
    await settle();
    await time.advance(3_600_000, 10_000, settle);
    expect(reset.mock.calls.length).toBeGreaterThan(20);
    expect(reset.mock.calls.length).toBeLessThanOrEqual(200);
    expect(Math.max(...time.delays.filter((delay) => delay <= 60_000))).toBe(60_000);
    // The server answers properly once: the count of trips starts again.
    net.override = null;
    net.session = store.getHouseholdId();
    await time.advance(70_000, 5000, settle);
    expect(engine.getSnapshot().state).toBe("idle");
    net.override = flip;
    const before = time.delays.length;
    store.addText("Rice");
    await time.advance(20_000, 1000, settle);
    const waits = time.delays.slice(before).filter((delay) => delay >= 3000 && delay <= 60_000);
    expect(waits).toContain(3000);
    expect(waits).not.toContain(60_000);
  }, 60_000);
});

describe("races inside one tab", () => {
  it("A to B to A while a request made under A is in flight: its late answer moves no epoch or cursor and adds no rows", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], A);
    net.household(A).seed("Almond butter", "add-a9");
    net.override = (request, n) =>
      n === 1 && request.householdId === A
        ? { kind: "epoch-changed", epoch: "epoch-a-restored" }
        : undefined;
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.start();
    await idle();
    expect(net.requests).toHaveLength(1);
    await store.learnHousehold(B);
    await store.learnHousehold(A);
    // Back under A's id, but not the phone the request was made from.
    expect(store.getHouseholdId()).toBe(A);
    net.session = null;
    net.hold = null;
    release();
    await idle(engine);
    expect(store.getEpoch()).toBe("");
    expect(store.getCursor()).toBe(0);
    expect(store.listItems()).toEqual([]);
    expect((await readDisk(name)).meta.epoch).toBe("");
  });

  it("a reload that finds another household drops an answer still on its way (A, reload B, reload A)", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], A);
    net.override = (request, n) =>
      n === 1 && request.householdId === A
        ? { kind: "epoch-changed", epoch: "epoch-a-restored" }
        : undefined;
    const store = await openedStore(name);
    const other = await openedStore(name);
    const engine = makeEngine(store, net);
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.start();
    await idle();
    expect(net.requests).toHaveLength(1);
    const generation = store.householdGeneration;
    await other.learnHousehold(B);
    await store.reloadFromDisk();
    expect(store.householdGeneration).toBeGreaterThan(generation);
    await other.learnHousehold(A);
    await store.reloadFromDisk();
    expect(store.getHouseholdId()).toBe(A);
    net.session = null;
    net.hold = null;
    release();
    await idle(engine);
    expect(store.getEpoch()).not.toBe("epoch-a-restored");
    expect(store.listItems()).toEqual([]);
  });

  it("a reload that finds the same household bumps nothing, and an answer across it is applied", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A], A);
    net.override = (request) =>
      request.householdId === A ? { kind: "epoch-changed", epoch: "epoch-a-restored" } : undefined;
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.start();
    await idle();
    const generation = store.householdGeneration;
    await store.reloadFromDisk();
    expect(store.householdGeneration).toBe(generation);
    net.hold = null;
    release();
    await idle(engine);
    expect(store.getEpoch()).toBe("epoch-a-restored");
  });

  it("an action made just before, or during, a rebind never reaches the new household's queue or a request", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], B);
    const store = await openedStore(name);
    const line = store.getList()[0];
    store.addText("Late milk");
    const learning = store.learnHousehold(B);
    store.addText("Mid milk"); // made while the rebind waits for the disk
    if (line?.kind === "open") store.checkLine(line);
    await learning;
    await store.whenSettled();
    expect(store.getQueue()).toEqual([]);
    expect((await readDisk(name)).queue).toEqual([]);
    // An action made after the rebind is the new household's, and is sent.
    store.addText("Rice");
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    for (const body of net.bodies) {
      expect(body).not.toContain("Late milk");
      expect(body).not.toContain("Mid milk");
    }
    expect(net.household(B).store.snapshot().adds).toHaveLength(1);
  });
});

describe("two tabs", () => {
  /** Two tabs of one phone bound to A. */
  async function twoTabs(withChannel: boolean) {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], B);
    net.household(B).seed("Blueberry tart", "add-b1");
    const bus = withChannel ? channelBus() : undefined;
    const bodies = { one: [] as string[], two: [] as string[] };
    const one = await openedStore(name);
    const two = await openedStore(name);
    const engineOne = makeEngine(one, net, { bus, tabId: "tab-one", own: bodies.one });
    const engineTwo = makeEngine(two, net, { bus, tabId: "tab-two", own: bodies.two });
    return { name, net, one, two, engineOne, engineTwo, bodies };
  }

  it("with the message: the other tab stops, reloads and restarts, ending in the same state and sending nothing of A's", async () => {
    const { name, net, one, two, engineOne, engineTwo, bodies } = await twoTabs(true);
    // Hold the network so neither tab has an answer yet when tab one's session says B.
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    engineOne.start();
    engineTwo.start();
    await idle();
    expect(bodies.two).toHaveLength(1);
    await engineOne.learnHousehold(B);
    await idle();
    net.hold = null;
    release();
    await idle(engineOne, engineTwo);

    expect(one.getHouseholdId()).toBe(B);
    expect(two.getHouseholdId()).toBe(B);
    expect(two.getQueue()).toEqual([]);
    // Tab two's one request under A's id was in flight before the message; everything after carries
    // B's id and nothing of A's.
    const requests = bodies.two.map((body) => JSON.parse(body) as SyncRequest);
    expect(requests[0]?.householdId).toBe(A);
    for (const [index, request] of requests.entries()) {
      if (index === 0) continue;
      expect(request.householdId).toBe(B);
      expect(bodies.two[index]).not.toContain("a-op-");
    }
    await expectNothingOfA(two, name);
    expect(two.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
    expect(two.getEpoch()).toBe(one.getEpoch());
  });

  it("without the message: the other tab finds out from the server's answer, takes over the disk and wipes nothing itself", async () => {
    const { name, net, one, two, engineTwo, bodies } = await twoTabs(false);
    const reset = vi.spyOn(two, "resetForHousehold");
    // Tab one rebinds; tab two's memory still says A until it asks.
    await one.learnHousehold(B);
    expect(two.getHouseholdId()).toBe(A);
    engineTwo.start();
    await idle(engineTwo);

    // Its one request under A's id was refused; it read the disk, found B, and carried on from there.
    expect((JSON.parse(bodies.two[0] as string) as SyncRequest).householdId).toBe(A);
    expect(reset).not.toHaveBeenCalled();
    expect(two.getHouseholdId()).toBe(B);
    expect(two.getQueue()).toEqual([]);
    for (const body of bodies.two.slice(1)) {
      for (const id of A_OPS) expect(body).not.toContain(id);
    }
    await expectNothingOfA(two, name);
    expect(net.household(A).store.snapshot().adds).toEqual([]);
    expect(two.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
  });

  it("its next disk read also takes it over, whatever the server says", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const one = await openedStore(name);
    const two = await openedStore(name);
    await one.learnHousehold(B);
    expect(two.getHouseholdId()).toBe(A);
    await two.reloadFromDisk();
    expect(two.getHouseholdId()).toBe(B);
    expect(two.getQueue()).toEqual([]);
    expect(two.listItems()).toEqual([]);
  });

  it("a tab with out-of-date memory cannot write the old household's work into the rebound database, and carries on without an error screen", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const one = await openedStore(name);
    const two = await openedStore(name);
    await one.learnHousehold(B);
    one.addText("Cocoa");
    await one.whenPersisted();
    // Tab two still thinks it is A's phone and queues an operation: the write is refused whole.
    const result = two.addText("Late milk");
    if (result.kind !== "added") throw new Error("expected an add");
    await result.persisted;
    await two.whenSettled();
    const onDisk = await readDisk(name);
    expect(JSON.stringify(onDisk)).not.toContain("Late milk");
    expect(onDisk.meta.householdId).toBe(B);
    // Not the storage error: the tab shows the household the disk now belongs to, and works.
    expect(two.getSnapshot().error).toBeNull();
    expect(two.getHouseholdId()).toBe(B);
    expect(two.getQueue().map((queued) => (queued as { name?: string }).name)).toEqual(["Cocoa"]);
    two.addText("Rice");
    await two.whenSettled();
    expect((await readDisk(name)).queue).toHaveLength(2);
    expect(two.getSnapshot().error).toBeNull();
  });

  it("the first binding stamps what ANOTHER tab queued while unbound, so it is not hidden for ever", async () => {
    const name = dbName();
    const one = await openedStore(name);
    const two = await openedStore(name);
    two.addText("Oat milk");
    await two.whenSettled();
    // Tab one's memory has not read that operation.
    expect(one.getQueue()).toEqual([]);
    expect(await one.learnHousehold(B)).toBe("bound");
    expect((await readDisk(name)).queue.map((record) => record.householdId)).toEqual([B]);
    expect(one.getQueue()).toHaveLength(1);
    await one.close();
    const again = await openedStore(name);
    expect(again.getQueue()).toHaveLength(1);
    // And it is sent.
    const net = new Network([B], B);
    const engine = makeEngine(again, net);
    engine.start();
    await idle(engine);
    expect(net.household(B).store.snapshot().adds).toHaveLength(1);
  });

  it("an action made in a tab that has not heard of the first binding is kept under the household the disk now holds", async () => {
    const name = dbName();
    const one = await openedStore(name);
    const two = await openedStore(name);
    expect(await one.learnHousehold(B)).toBe("bound");
    const result = two.addText("Late milk");
    if (result.kind !== "added") throw new Error("expected an add");
    await result.persisted;
    await two.whenSettled();
    expect(two.getSnapshot().error).toBeNull();
    expect(two.getHouseholdId()).toBe(B);
    expect(two.getList().map((line) => line.name)).toEqual(["Late milk"]);
    const onDisk = await readDisk(name);
    expect(onDisk.queue).toHaveLength(1);
    expect(onDisk.queue.map((record) => record.householdId)).toEqual([B]);
    expect(two.getQueue()).toHaveLength(1);
    // Either tab sends it once; the server holds it once.
    const net = new Network([B], B);
    const bodiesTwo: string[] = [];
    const engineTwo = makeEngine(two, net, { own: bodiesTwo });
    engineTwo.start();
    await idle(engineTwo);
    await one.reloadFromDisk();
    const bodiesOne: string[] = [];
    const engineOne = makeEngine(one, net, { own: bodiesOne });
    engineOne.start();
    await idle(engineOne);
    const opId =
      (two.getQueue()[0] ?? onDisk.queue[0]?.op)?.id ?? (onDisk.queue[0] as { op: Op }).op.id;
    for (const body of [...bodiesTwo, ...bodiesOne]) {
      expect(body.split(opId).length - 1).toBeLessThanOrEqual(1);
    }
    expect(bodiesTwo[0]?.split(opId).length).toBe(2);
    expect(net.household(B).store.snapshot().adds).toHaveLength(1);
  });

  it("a tab whose engine is not running still reloads on household-changed", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const bus = channelBus();
    const net = new Network([A, B], A);
    const storeOne = new LocalStore({ name, clock: testClock() });
    const storeTwo = new LocalStore({ name, clock: testClock() });
    const engineOne = makeEngine(storeOne, net, { tabId: "one" });
    const engineTwo = makeEngine(storeTwo, net, { tabId: "two" });
    const appOne = makeApp({
      store: storeOne,
      engine: engineOne,
      bus,
      tabId: "one",
      auth: authAnswering(() => sessionOf(A)),
    });
    const appTwo = makeApp({
      store: storeTwo,
      engine: engineTwo,
      bus,
      tabId: "two",
      auth: authAnswering(() => sessionOf(A)),
    });
    await appOne.session.start();
    await appTwo.session.start();
    await engineTwo.stop();
    await engineOne.stop();
    expect(engineTwo.isRunning).toBe(false);
    expect(storeTwo.getHouseholdId()).toBe(A);
    // A change made through tab one's engine is announced to every tab, running engine or not.
    await engineOne.learnHousehold(B);
    await settleUntil(() => storeTwo.getHouseholdId() === B);
    expect(storeTwo.getQueue()).toEqual([]);
    expect(storeTwo.listItems()).toEqual([]);
  });

  it("a restart after the message does not start the engine again if it was stopped meanwhile (a sign-out)", async () => {
    const { net, one, two, engineOne, engineTwo, bodies } = await twoTabs(true);
    void one;
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    engineOne.start();
    engineTwo.start();
    await idle();
    await engineOne.learnHousehold(B);
    await idle();
    // The restart is under way (waiting for the held request). Sign-out stops the engine.
    const stopping = engineTwo.stop();
    net.hold = null;
    release();
    await stopping;
    await idle(engineOne);
    const sent = bodies.two.length;
    expect(engineTwo.isRunning).toBe(false);
    await idle(engineOne);
    expect(bodies.two).toHaveLength(sent);
    await two.close();
    await idle();
    expect(bodies.two).toHaveLength(sent);
  });
});

describe("an ended session and the update", () => {
  it("a 401 keeps the household, the list and the queue, as before", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A], null);
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(engine.getSnapshot().state).toBe("signed-out");
    expect(store.getHouseholdId()).toBe(A);
    expect(store.getQueue().map((queued) => queued.id)).toEqual(A_OPS);
    expect(store.listItems().map((row) => row.name)).toEqual(["Almond milk"]);
    expect(store.getMarks()).toHaveLength(1);
  });

  /** The phone of household A, syncing, with one change made since and not yet sent. */
  async function runningWithAChange() {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A, B], A);
    net.household(B).seed("Blueberry tart", "add-b1");
    const store = new LocalStore({ name, clock: testClock() });
    // No debounce: the change below waits until the engine is told to run again.
    const engine = makeEngine(store, net, { timing: { debounceMs: 3_600_000 } });
    let answer: SessionResult = sessionOf(A);
    const app = makeApp({ store, engine, auth: authAnswering(() => answer) });
    await app.session.start();
    await idle(engine);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(store.getQueue()).toEqual([]);
    store.addText("Cumin");
    expect(store.getQueue()).toHaveLength(1);
    return { name, net, store, engine, app, setAnswer: (next: SessionResult) => (answer = next) };
  }

  it("the real session and engine: a session that ended, then a sign-in as the same address, runs again with the list and the queue as they were", async () => {
    const { net, store, engine, app } = await runningWithAChange();
    const listed = store.listItems().map((row) => row.name);
    const queued = store.getQueue().map((queuedOp) => queuedOp.id);
    net.bodies.length = 0;

    net.session = null;
    app.session.sessionExpired();
    await idle(engine);
    expect(engine.getSnapshot().state).toBe("signed-out");
    expect(app.session.getSnapshot().phase).toMatchObject({ kind: "sign-in", canCancel: true });
    // Nothing is sent or lost while signed out.
    expect(net.bodies).toEqual([]);
    expect(store.getQueue().map((queuedOp) => queuedOp.id)).toEqual(queued);
    expect(store.listItems().map((row) => row.name)).toEqual(listed);

    net.session = A;
    await app.session.signedIn("birch-owner@example.com");
    await idle(engine);
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(engine.isRunning).toBe(true);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(store.getHouseholdId()).toBe(A);
    expect(store.listItems().map((row) => row.name)).toEqual(listed);
    // The waiting change went out, once, under A.
    expect(net.bodies.filter((body) => body.includes(queued[0] as string))).toHaveLength(1);
    expect(store.getQueue()).toEqual([]);
    expect(
      net
        .household(A)
        .store.snapshot()
        .adds.map((row) => row.id),
    ).toContain(store.listAdds().find((row) => row.itemId !== "item-a0")?.id);
  });

  it("the real session and engine: a session that ended, then a sign-in as a member of ANOTHER household, takes the wrong-household path: nothing of A's is sent, the list becomes B's", async () => {
    const { name, net, store, engine, app, setAnswer } = await runningWithAChange();
    net.bodies.length = 0;
    net.session = null;
    app.session.sessionExpired();
    await idle(engine);
    expect(engine.getSnapshot().state).toBe("signed-out");

    net.session = B;
    setAnswer(sessionOf(B));
    let shown: unknown = null;
    app.session.subscribe(() => {
      if (app.session.getSnapshot().phase.kind === "ready" && shown === null) {
        shown = { items: store.listItems().map((row) => row.name), queue: store.getQueue().length };
      }
    });
    await app.session.signedIn("birch-owner@example.com");
    await idle(engine);

    expect(shown).toEqual({ items: [], queue: 0 });
    expect(engine.getSnapshot().state).toBe("idle");
    expect(net.bodies.length).toBeGreaterThan(0);
    for (const body of net.bodies) {
      for (const id of A_OPS) expect(body).not.toContain(id);
      for (const text of A_TEXT) expect(body).not.toContain(text);
      expect(body).not.toContain("Cumin");
    }
    expect(
      net
        .household(B)
        .store.snapshot()
        .adds.map((row) => row.id),
    ).toEqual(["add-b1"]);
    await expectNothingOfA(store, name);
    expect(store.getHouseholdId()).toBe(B);
    expect(store.listItems().map((row) => row.name)).toEqual(["Blueberry tart"]);
  });

  it("a request at protocol 3 is told to update and applies nothing; the updated phone then sends what it had", async () => {
    const name = dbName();
    await phoneBoundToA(name);
    const net = new Network([A], A);
    const old = applySync(
      net.household(A).store,
      { protocol: 3, epoch: `epoch-${A}`, deviceId: "d", operations: [], cursor: 0 } as never,
      { now: START },
    );
    expect(old).toEqual({ kind: "update-required", minProtocol: PROTOCOL_VERSION });
    expect(net.household(A).store.snapshot().adds).toEqual([]);
    const store = await openedStore(name);
    const engine = makeEngine(store, net);
    engine.start();
    await idle(engine);
    expect(
      net
        .household(A)
        .store.snapshot()
        .adds.map((row) => row.id)
        .sort(),
    ).toEqual(["add-a1", "add-a2"]);
    expect(net.requests[0]?.protocol).toBe(PROTOCOL_VERSION);
  });
});
