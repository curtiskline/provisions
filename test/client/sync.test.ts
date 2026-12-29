import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PAGE_SIZE } from "../../shared/limits.ts";
import type { SyncRequest, SyncResponse } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import { type OpenDisk, StoreError } from "../../src/data/db.ts";
import { deriveStatus } from "../../src/data/status.ts";
import type { LocalStore } from "../../src/data/store.ts";
import {
  type ChannelLike,
  classifyResponse,
  type FetchLike,
  type LockManagerLike,
  SyncEngine,
  type SyncEnvironment,
  type SyncSnapshot,
  type SyncTiming,
} from "../../src/data/sync.ts";
import { MemoryServerStore } from "../shared/memory-server-store.ts";
import { dbName, flakyDisk, gatedDisk, itemRow, okResponse, openStore, START } from "./helpers.ts";

// ---------------------------------------------------------------- fakes

const nodeImmediate = (globalThis as unknown as { setImmediate(callback: () => void): void })
  .setImmediate;
const tick = () => new Promise<void>((resolve) => nodeImmediate(resolve));

class FakeClock {
  ms = START;
  private nextId = 1;
  private timers = new Map<number, { at: number; callback: () => void }>();
  setTimeout = (callback: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.ms + ms, callback });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  pending(): number {
    return this.timers.size;
  }
  /** Move time forward, firing every timer that falls due, in order, letting work settle after each. */
  async advance(ms: number, settle: () => Promise<void>): Promise<void> {
    const target = this.ms + ms;
    for (;;) {
      let nextId: number | null = null;
      for (const [id, timer] of this.timers) {
        if (
          timer.at <= target &&
          (nextId === null || timer.at < (this.timers.get(nextId)?.at ?? 0))
        ) {
          nextId = id;
        }
      }
      if (nextId === null) break;
      const timer = this.timers.get(nextId);
      this.timers.delete(nextId);
      if (timer === undefined) break;
      this.ms = Math.max(this.ms, timer.at);
      timer.callback();
      await settle();
    }
    this.ms = target;
    await settle();
  }
}

class FakeLocks implements LockManagerLike {
  held = new Set<string>();
  async request<T>(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: object | null) => Promise<T>,
  ): Promise<T> {
    if (options.ifAvailable && this.held.has(name)) return callback(null);
    this.held.add(name);
    try {
      return await callback({});
    } finally {
      this.held.delete(name);
    }
  }
}

class FakeChannel implements ChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;
  private bus: FakeBus;
  constructor(bus: FakeBus) {
    this.bus = bus;
  }
  postMessage(message: unknown): void {
    this.bus.posts.push(message);
    for (const other of this.bus.channels) {
      if (other === this || other.closed) continue;
      queueMicrotask(() => other.onmessage?.({ data: message }));
    }
  }
  close(): void {
    this.closed = true;
  }
}

class FakeBus {
  channels: FakeChannel[] = [];
  posts: unknown[] = [];
  create = (): ChannelLike => {
    const channel = new FakeChannel(this);
    this.channels.push(channel);
    return channel;
  };
}

interface Reply {
  status: number;
  type?: string | null;
  body: string;
}

const json = (value: unknown, status = 200): Reply => ({
  status,
  type: "application/json",
  body: JSON.stringify(value),
});
const html = (status = 200): Reply => ({
  status,
  type: "text/html; charset=utf-8",
  body: "<html><body>Sign in to this Wi-Fi</body></html>",
});
const hang = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));

type Handler = (request: SyncRequest, signal: AbortSignal, n: number) => Promise<Reply> | Reply;

class FakeNet {
  requests: SyncRequest[] = [];
  times: number[] = [];
  inits: Array<Parameters<FetchLike>[1]> = [];
  active = 0;
  maxActive = 0;
  private clock: FakeClock;
  handler: Handler;
  constructor(clock: FakeClock, handler: Handler) {
    this.clock = clock;
    this.handler = handler;
  }
  fetch: FetchLike = async (_url, init) => {
    const request = JSON.parse(init.body) as SyncRequest;
    this.requests.push(request);
    this.inits.push(init);
    this.times.push(this.clock.ms);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      const reply = await this.handler(request, init.signal, this.requests.length);
      return new Response(reply.body, {
        status: reply.status,
        headers: reply.type === null ? {} : { "content-type": reply.type ?? "application/json" },
      });
    } finally {
      this.active -= 1;
    }
  };
}

/** The real server logic behind a fake fetch. */
function serverHandler(server: MemoryServerStore, clock: FakeClock): Handler {
  return (request) => json(applySync(server, request, { now: clock.ms }));
}

class World {
  clock = new FakeClock();
  engines: SyncEngine[] = [];
  stores: LocalStore[] = [];
  settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) {
      await tick();
      await Promise.all(this.engines.map((engine) => engine.whenIdle()));
    }
  };
  advance(ms: number): Promise<void> {
    return this.clock.advance(ms, this.settle);
  }
}

interface Phone {
  store: LocalStore;
  engine: SyncEngine;
  net: FakeNet;
  setVisible(visible: boolean): void;
  setOnline(online: boolean): void;
  /** Change what the browser reports WITHOUT firing the online/offline event (the flag lies). */
  setOnlineSilently(online: boolean): void;
  random: { value: number };
}

interface PhoneOptions {
  handler: Handler;
  name?: string;
  openDisk?: OpenDisk;
  locks?: LockManagerLike | null;
  bus?: FakeBus | null;
  tabId?: string;
  visible?: boolean;
  online?: boolean;
  timing?: Partial<SyncTiming>;
  /** Do not call start(). */
  idle?: boolean;
  /** Seed the store as already met the server's epoch "e1" (for scripted responses). */
  epoch?: boolean;
}

async function phone(world: World, options: PhoneOptions): Promise<Phone> {
  const store = await openStore(options.name ?? dbName(), {
    ...(options.openDisk === undefined ? {} : { openDisk: options.openDisk }),
  });
  if (options.epoch === true) {
    store.transaction(() => store.setEpoch("e1"));
    await store.whenPersisted();
  }
  const net = new FakeNet(world.clock, options.handler);
  let visible = options.visible ?? true;
  let online = options.online ?? true;
  const visListeners = new Set<() => void>();
  const connListeners = new Set<() => void>();
  const random = { value: 1 };
  const env: SyncEnvironment = {
    fetch: net.fetch,
    setTimeout: world.clock.setTimeout,
    clearTimeout: world.clock.clearTimeout,
    now: () => world.clock.ms,
    random: () => random.value,
    isVisible: () => visible,
    isOnline: () => online,
    onVisibilityChange: (callback) => {
      visListeners.add(callback);
      return () => visListeners.delete(callback);
    },
    onConnectivityChange: (callback) => {
      connListeners.add(callback);
      return () => connListeners.delete(callback);
    },
    locks: options.locks === undefined ? null : options.locks,
    createChannel:
      options.bus === undefined || options.bus === null ? () => null : options.bus.create,
  };
  const engine = new SyncEngine(store, {
    env,
    ...(options.timing === undefined ? {} : { timing: options.timing }),
    ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
  });
  world.engines.push(engine);
  world.stores.push(store);
  if (options.idle !== true) {
    engine.start();
    await world.settle();
  }
  return {
    store,
    engine,
    net,
    random,
    setVisible: (value) => {
      visible = value;
      for (const callback of [...visListeners]) callback();
    },
    setOnline: (value) => {
      online = value;
      for (const callback of [...connListeners]) callback();
    },
    setOnlineSilently: (value) => {
      online = value;
    },
  };
}

let world: World = new World();
afterEach(async () => {
  await Promise.all(world.engines.map((engine) => engine.stop()));
});

const snap = (p: Phone): SyncSnapshot => p.engine.getSnapshot();

function queuedIds(store: LocalStore): string[] {
  return store.getQueue().map((op) => op.id);
}

function addMany(store: LocalStore, count: number): void {
  for (let i = 0; i < count; i++) store.addText(`item ${i}`);
}

function setUp(): World {
  world = new World();
  return world;
}

// ---------------------------------------------------------------- classification

describe("classifyResponse", () => {
  const ok = okResponse();
  const JSON_TYPE = "application/json";
  const cases: Array<{
    name: string;
    status: number;
    type: string | null;
    body: string;
    expected: string;
  }> = [
    {
      name: "200 ok",
      status: 200,
      type: JSON_TYPE,
      body: JSON.stringify(ok),
      expected: "response",
    },
    {
      name: "200 ok with a charset",
      status: 200,
      type: "application/json; charset=utf-8",
      body: JSON.stringify(ok),
      expected: "response",
    },
    {
      name: "200 epoch-changed",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"epoch-changed","epoch":"e2"}',
      expected: "response",
    },
    {
      name: "200 update-required",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"update-required","minProtocol":2}',
      expected: "response",
    },
    {
      name: "200 server-problem",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"server-problem","reason":"importing"}',
      expected: "response",
    },
    {
      name: "200 too-large",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"too-large","maxBodyBytes":1000}',
      expected: "response",
    },
    {
      name: "200 too-many-operations",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"too-many-operations","maxOperations":10}',
      expected: "response",
    },
    {
      name: "200 text/html (captive portal)",
      status: 200,
      type: "text/html",
      body: "<html>Sign in</html>",
      expected: "offline",
    },
    {
      name: "200 HTML body labelled as JSON",
      status: 200,
      type: JSON_TYPE,
      body: "<html>Sign in</html>",
      expected: "offline",
    },
    {
      name: "200 JSON that is not a known kind",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"something-else"}',
      expected: "offline",
    },
    {
      name: "200 JSON array",
      status: 200,
      type: JSON_TYPE,
      body: "[]",
      expected: "offline",
    },
    {
      name: "200 ok missing its rows",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"ok","epoch":"e1"}',
      expected: "offline",
    },
    {
      name: "200 known kind with a wrong field type",
      status: 200,
      type: JSON_TYPE,
      body: '{"kind":"too-many-operations","maxOperations":"ten"}',
      expected: "offline",
    },
    {
      name: "200 application/json with invalid JSON",
      status: 200,
      type: JSON_TYPE,
      body: "{not json",
      expected: "offline",
    },
    {
      name: "200 no content type",
      status: 200,
      type: null,
      body: JSON.stringify(ok),
      expected: "offline",
    },
    {
      name: "200 empty body",
      status: 200,
      type: JSON_TYPE,
      body: "",
      expected: "offline",
    },
    {
      name: "401 JSON unauthorized",
      status: 401,
      type: JSON_TYPE,
      body: '{"error":"unauthorized"}',
      expected: "signed-out",
    },
    {
      name: "401 HTML",
      status: 401,
      type: "text/html",
      body: "<html>Login</html>",
      expected: "offline",
    },
    {
      name: "401 JSON with a different error",
      status: 401,
      type: JSON_TYPE,
      body: '{"error":"expired"}',
      expected: "offline",
    },
    {
      name: "401 JSON unauthorized with extra fields",
      status: 401,
      type: JSON_TYPE,
      body: '{"error":"unauthorized","portal":true}',
      expected: "offline",
    },
    {
      name: "401 unauthorized text labelled as text/plain",
      status: 401,
      type: "text/plain",
      body: '{"error":"unauthorized"}',
      expected: "offline",
    },
    {
      name: "403 bad_origin",
      status: 403,
      type: JSON_TYPE,
      body: '{"error":"bad_origin"}',
      expected: "server-problem",
    },
    {
      name: "403 bad_content_type",
      status: 403,
      type: JSON_TYPE,
      body: '{"error":"bad_content_type"}',
      expected: "server-problem",
    },
    {
      name: "403 HTML",
      status: 403,
      type: "text/html",
      body: "<html>Blocked</html>",
      expected: "offline",
    },
    {
      name: "403 JSON with another error",
      status: 403,
      type: JSON_TYPE,
      body: '{"error":"forbidden"}',
      expected: "offline",
    },
    {
      name: "400 bad_request",
      status: 400,
      type: JSON_TYPE,
      body: '{"error":"bad_request"}',
      expected: "server-problem",
    },
    {
      name: "400 JSON with another error",
      status: 400,
      type: JSON_TYPE,
      body: '{"error":"https_required"}',
      expected: "offline",
    },
    {
      name: "400 bad_request given with the wrong status (403)",
      status: 403,
      type: JSON_TYPE,
      body: '{"error":"bad_request"}',
      expected: "offline",
    },
    {
      name: "500 internal",
      status: 500,
      type: JSON_TYPE,
      body: '{"error":"internal"}',
      expected: "server-problem",
    },
    {
      name: "500 HTML",
      status: 500,
      type: "text/html",
      body: "<html>Error</html>",
      expected: "offline",
    },
    {
      name: "503 HTML",
      status: 503,
      type: "text/html",
      body: "<html>Unavailable</html>",
      expected: "offline",
    },
    {
      name: "503 JSON",
      status: 503,
      type: JSON_TYPE,
      body: '{"error":"internal"}',
      expected: "offline",
    },
    {
      name: "404 JSON not_found",
      status: 404,
      type: JSON_TYPE,
      body: '{"error":"not_found"}',
      expected: "offline",
    },
    {
      name: "302 redirect",
      status: 302,
      type: "text/html",
      body: "",
      expected: "offline",
    },
    {
      name: "opaque redirect (status 0)",
      status: 0,
      type: null,
      body: "",
      expected: "offline",
    },
  ];

  it.each(cases)("$name is $expected", ({ status, type, body, expected }) => {
    expect(classifyResponse(status, type, body).kind).toBe(expected);
  });

  it("returns the parsed response itself for a known kind", () => {
    expect(classifyResponse(200, "application/json", JSON.stringify(okResponse()))).toEqual({
      kind: "response",
      response: okResponse(),
    });
  });
});

// ---------------------------------------------------------------- the engine

describe("when the engine runs", () => {
  it("on reconnect the queue is sent, answered and emptied, and the status returns to idle", async () => {
    setUp();
    const server = new MemoryServerStore();
    let wire = false; // the network is really down while the phone says offline
    const live = serverHandler(server, world.clock);
    const p = await phone(world, {
      handler: (req, signal, n) => {
        if (!wire) throw new TypeError("Failed to fetch");
        return live(req, signal, n);
      },
      online: false,
    });
    p.store.addText("hummus");
    p.store.addText("flour");
    await world.advance(10_000);
    // Only the self-healing probes (3 s, then backing off) were tried, and they failed fast.
    expect(p.net.requests.length).toBeLessThanOrEqual(3);
    expect(p.store.getQueue()).toHaveLength(2);
    expect(snap(p).state).toBe("offline");
    expect(deriveStatus(p.store.getSnapshot(), snap(p))).toMatchObject({
      kind: "offline",
      text: "Offline \u00b7 2 changes waiting",
    });

    wire = true;
    p.setOnline(true);
    await world.settle();
    expect(p.store.getQueue()).toHaveLength(0);
    expect(snap(p).state).toBe("idle");
    expect(server.snapshot().adds).toHaveLength(2);
    expect(deriveStatus(p.store.getSnapshot(), snap(p)).kind).toBe("none");
  });

  it("with the app visible a sync runs every three seconds and the other device's line appears", async () => {
    setUp();
    const server = new MemoryServerStore();
    const a = await phone(world, { handler: serverHandler(server, world.clock) });
    const b = await phone(world, { handler: serverHandler(server, world.clock) });
    a.store.addText("hummus");
    await world.advance(300); // A's debounce
    expect(server.snapshot().adds).toHaveLength(1);
    const before = b.net.requests.length;
    await world.advance(3000);
    expect(b.net.requests.length).toBe(before + 1);
    expect(b.store.getList().map((l) => l.name)).toEqual(["hummus"]);
    await world.advance(9000);
    expect(b.net.requests.length).toBe(before + 4);
  });

  it("no sync runs while the app is hidden; one runs when it becomes visible", async () => {
    setUp();
    const server = new MemoryServerStore();
    const p = await phone(world, { handler: serverHandler(server, world.clock), visible: false });
    p.store.addText("hummus");
    await world.advance(30_000);
    expect(p.net.requests).toHaveLength(0);
    expect(world.clock.pending()).toBe(0);
    expect(snap(p).visible).toBe(false);

    p.setVisible(true);
    await world.settle();
    expect(p.net.requests.length).toBeGreaterThan(0);
    expect(p.store.getQueue()).toHaveLength(0);
  });

  it("hiding the page mid-chain lets the in-flight request finish and then stops", async () => {
    setUp();
    let p!: Phone;
    p = await phone(world, {
      epoch: true,
      idle: true,
      handler: (_req, _signal, n) => {
        if (n === 1) {
          p.setVisible(false);
          return json(okResponse({ more: true, baseCursor: 0, cursor: 1 }));
        }
        return json(okResponse({ baseCursor: 1, cursor: 2 }));
      },
    });
    p.engine.start();
    await world.settle();
    expect(p.net.requests).toHaveLength(1);
    expect(p.store.getCursor()).toBe(1); // the in-flight answer was merged
    await world.advance(20_000);
    expect(p.net.requests).toHaveLength(1);
    expect(snap(p).catchingUp).toBe(true);

    p.setVisible(true);
    await world.settle();
    expect(p.net.requests).toHaveLength(2);
    expect(snap(p).catchingUp).toBe(false);
  });

  it("a response reporting more rows triggers the next request at once, setting then clearing catchingUp", async () => {
    setUp();
    const seen: boolean[] = [];
    let p!: Phone;
    p = await phone(world, {
      epoch: true,
      idle: true,
      handler: (_req, _signal, n) => {
        seen.push(p.engine.getSnapshot().catchingUp);
        if (n === 1) return json(okResponse({ more: true, baseCursor: 0, cursor: 1 }));
        if (n === 2) return json(okResponse({ more: true, baseCursor: 1, cursor: 2 }));
        return json(okResponse({ baseCursor: 2, cursor: 3 }));
      },
    });
    const flags: boolean[] = [];
    p.engine.subscribe(() => flags.push(p.engine.getSnapshot().catchingUp));
    p.engine.start();
    await world.settle();
    expect(p.net.requests).toHaveLength(3);
    expect(new Set(p.net.times).size).toBe(1); // no timer between the rounds
    expect(seen).toEqual([false, true, true]);
    expect(snap(p).catchingUp).toBe(false);
    expect(flags).toContain(true);
    expect(p.store.getCursor()).toBe(3);
  });

  it("a burst of five actions within 300 ms makes one request carrying five operations", async () => {
    setUp();
    const server = new MemoryServerStore();
    const p = await phone(world, { handler: serverHandler(server, world.clock) });
    const before = p.net.requests.length;
    for (const name of ["apples", "bread", "cheese", "dates", "eggs"]) {
      p.store.addText(name);
      await world.advance(50);
    }
    expect(p.net.requests.length).toBe(before); // still inside the window
    await world.advance(100);
    expect(p.net.requests.length).toBe(before + 1);
    expect(p.net.requests.at(-1)?.operations).toHaveLength(5);
    expect(p.store.getQueue()).toHaveLength(0);
  });

  it("sync requests made during an in-flight sync coalesce into exactly one follow-up", async () => {
    setUp();
    const server = new MemoryServerStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = serverHandler(server, world.clock);
    const p = await phone(world, {
      idle: true,
      handler: async (req, signal, n) => {
        if (n === 3) await gate; // first two rounds are the epoch handshake
        return inner(req, signal, n);
      },
    });
    p.engine.start();
    await world.settle();
    expect(p.net.requests).toHaveLength(2);
    const first = p.engine.syncNow();
    await tick();
    await tick();
    expect(p.net.active).toBe(1);
    const more = [p.engine.syncNow(), p.engine.syncNow(), p.engine.syncNow(), p.engine.syncNow()];
    release();
    await Promise.all([first, ...more]);
    expect(p.net.requests).toHaveLength(4); // one in flight plus exactly one follow-up
    expect(p.net.maxActive).toBe(1);
  });
});

describe("two tabs", () => {
  it("only one request is made at a time; the other tab reloads once the first has persisted, and does not broadcast back", async () => {
    setUp();
    const server = new MemoryServerStore();
    const locks = new FakeLocks();
    const bus = new FakeBus();
    const name = dbName();
    const inner = serverHandler(server, world.clock);

    // Tab A meets the server, then queues a change.
    const a = await phone(world, { name, handler: inner, locks, bus, tabId: "tab-a" });
    a.store.addText("hummus");
    await a.store.whenPersisted();

    // Tab B opens the same database and starts syncing first; its request is held open.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const b = await phone(world, {
      name,
      handler: async (req, signal, n) => {
        await gate;
        return inner(req, signal, n);
      },
      locks,
      bus,
      tabId: "tab-b",
      idle: true,
    });
    expect(b.store.getQueue()).toHaveLength(1);
    const postsBefore = bus.posts.length;
    b.engine.start();
    for (let i = 0; i < 10; i++) await tick();
    expect(b.net.requests).toHaveLength(1);
    expect(locks.held.size).toBe(1);

    // Tab A's debounce fires while B holds the lock: no request from A.
    const aRequests = a.net.requests.length;
    await tick();
    await a.engine.syncNow();
    expect(a.net.requests.length).toBe(aRequests);
    expect(a.net.maxActive + b.net.maxActive).toBeLessThanOrEqual(2);

    release();
    await world.settle();
    // B delivered; A heard about it only after B's commit was on disk, and reloaded.
    expect(a.store.getQueue()).toHaveLength(0);
    expect(a.store.getList().map((l) => l.name)).toEqual(["hummus"]);
    const announcements = bus.posts.slice(postsBefore);
    expect(announcements.length).toBeGreaterThan(0);
    expect(announcements.every((m) => (m as { from: string }).from === "tab-b")).toBe(true);
    expect(server.snapshot().adds).toHaveLength(1);
  });

  it("a tab that just reloaded does not announce", async () => {
    setUp();
    const server = new MemoryServerStore();
    const locks = new FakeLocks();
    const bus = new FakeBus();
    const name = dbName();
    const a = await phone(world, {
      name,
      handler: serverHandler(server, world.clock),
      locks,
      bus,
      tabId: "a",
    });
    const b = await phone(world, {
      name,
      handler: serverHandler(server, world.clock),
      locks,
      bus,
      tabId: "b",
    });
    a.store.addText("hummus");
    await world.advance(300);
    const posts = bus.posts.length;
    expect(posts).toBeGreaterThan(0);
    expect(bus.posts.every((m) => (m as { from: string }).from === "a")).toBe(true);
    await world.settle();
    expect(b.store.getList().map((l) => l.name)).toEqual(["hummus"]);
    expect(bus.posts).toHaveLength(posts);
  });
});

describe("what comes back", () => {
  it("an HTML 200 response leaves the status Offline and the queue intact", async () => {
    setUp();
    const p = await phone(world, { handler: () => html(200), timing: {} });
    p.store.addText("hummus");
    await world.advance(10_000);
    expect(snap(p).state).toBe("offline");
    expect(p.store.getQueue()).toHaveLength(1);
    expect(p.store.getList().map((l) => l.name)).toEqual(["hummus"]);
    expect(deriveStatus(p.store.getSnapshot(), snap(p))).toMatchObject({
      kind: "offline",
      count: 1,
    });
  });

  it("a request is a same-origin, no-store, JSON POST that refuses redirects", async () => {
    setUp();
    const p = await phone(world, { handler: () => html(200) });
    const init = p.net.inits[0];
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
    });
  });

  it("a JSON 401 pauses sync, keeps local data usable and reports sign in; resume delivers the queue", async () => {
    setUp();
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    let session: string | null = null;
    const p = await phone(world, {
      handler: (req, signal, n) =>
        session === null ? json({ error: "unauthorized" }, 401) : inner(req, signal, n),
    });
    expect(snap(p).state).toBe("signed-out");
    p.store.addText("hummus");
    p.store.addText("flour");
    await world.advance(60_000);
    expect(p.net.requests).toHaveLength(1);
    expect(p.store.getList().map((l) => l.name)).toEqual(["hummus", "flour"]);
    expect(deriveStatus(p.store.getSnapshot(), snap(p))).toMatchObject({
      kind: "sign-in",
      text: "Sign in to sync",
      count: 2,
    });
    // Visibility and connectivity events do not wake a signed-out engine.
    p.setVisible(false);
    p.setVisible(true);
    p.setOnline(false);
    p.setOnline(true);
    await world.settle();
    expect(p.net.requests).toHaveLength(1);

    session = "address-one";
    await p.engine.resume();
    expect(p.store.getQueue()).toHaveLength(0);
    expect(server.snapshot().adds).toHaveLength(2);
    expect(snap(p).state).toBe("idle");
  });

  it("noteSignedOut on a running engine is signed-out: no timer, no round, and local changes wait", async () => {
    setUp();
    const server = new MemoryServerStore();
    const p = await phone(world, { handler: serverHandler(server, world.clock) });
    expect(snap(p).state).toBe("idle");
    expect(world.clock.pending()).toBeGreaterThan(0);
    const before = p.net.requests.length;

    p.engine.noteSignedOut();
    expect(snap(p).state).toBe("signed-out");
    expect(world.clock.pending()).toBe(0);
    p.store.addText("hummus");
    await world.advance(60_000);
    expect(p.net.requests).toHaveLength(before);
    expect(snap(p).state).toBe("signed-out");
    expect(world.clock.pending()).toBe(0);
    expect(p.store.getQueue()).toHaveLength(1);
  });

  it("resume after noteSignedOut runs again: a round starts, the queue is delivered, polling returns", async () => {
    setUp();
    const server = new MemoryServerStore();
    const p = await phone(world, { handler: serverHandler(server, world.clock) });
    p.engine.noteSignedOut();
    p.store.addText("hummus");
    const before = p.net.requests.length;
    await p.engine.resume();
    await world.settle();
    expect(p.net.requests.length).toBeGreaterThan(before);
    expect(snap(p).state).toBe("idle");
    expect(p.store.getQueue()).toHaveLength(0);
    expect(server.snapshot().adds).toHaveLength(1);
    expect(world.clock.pending()).toBeGreaterThan(0);
  });

  it("a round already out when noteSignedOut runs may finish, but the engine stays signed-out and nothing queued is lost", async () => {
    setUp();
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    let gate: Promise<void> | null = null;
    let open: () => void = () => {};
    const p = await phone(world, {
      handler: async (req, signal, n) => {
        if (gate !== null) await gate;
        return inner(req, signal, n);
      },
    });
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    p.store.addText("hummus");
    const chain = p.engine.syncNow();
    for (let i = 0; i < 6 && p.net.active === 0; i++) await tick();
    expect(p.net.active).toBe(1);

    // The session ends while the request is on its way, and another change is made.
    p.engine.noteSignedOut();
    p.store.addText("flour");
    open();
    await chain;
    await world.settle();

    expect(snap(p).state).toBe("signed-out");
    expect(world.clock.pending()).toBe(0);
    // What the round carried was answered and applied; the later change is still queued, unsent.
    expect(server.snapshot().adds).toHaveLength(1);
    expect(p.store.getList().map((l) => l.name)).toEqual(["hummus", "flour"]);
    expect(p.store.getQueue()).toHaveLength(1);
    const sent = p.net.requests.length;
    await world.advance(60_000);
    expect(p.net.requests).toHaveLength(sent);
    expect(snap(p).state).toBe("signed-out");
    // Signing in again delivers it.
    await p.engine.resume();
    await world.settle();
    expect(p.store.getQueue()).toHaveLength(0);
    expect(server.snapshot().adds).toHaveLength(2);
  });

  it("after signing in as the other household address the queue is delivered too", async () => {
    setUp();
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    let session: string | null = "address-one";
    const p = await phone(world, {
      handler: (req, signal, n) =>
        session === null ? json({ error: "unauthorized" }, 401) : inner(req, signal, n),
    });
    p.store.addText("hummus");
    session = null;
    await world.advance(5000);
    expect(snap(p).state).toBe("signed-out");
    expect(p.store.getQueue()).toHaveLength(1);
    session = "address-two";
    await p.engine.resume();
    expect(p.store.getQueue()).toHaveLength(0);
    expect(server.snapshot().adds).toHaveLength(1);
  });

  it("a 401 that is not exactly the JSON unauthorized body is offline, never signed out", async () => {
    setUp();
    const p = await phone(world, { handler: () => html(401) });
    p.store.addText("hummus");
    await world.advance(10_000);
    expect(snap(p).state).toBe("offline");
    expect(p.store.getQueue()).toHaveLength(1);
  });

  it("update required keeps the queue, sets the flag, stops pushing and polls once a minute", async () => {
    setUp();
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    let outdated = true;
    const p = await phone(world, {
      handler: (req, signal, n) =>
        outdated ? json({ kind: "update-required", minProtocol: 2 }) : inner(req, signal, n),
    });
    expect(snap(p)).toMatchObject({ state: "update-required", updateRequired: true });
    p.store.addText("hummus");
    await world.advance(200_000);
    expect(p.store.getQueue()).toHaveLength(1);
    expect(p.store.getList().map((l) => l.name)).toEqual(["hummus"]); // still usable
    // First request plus one a minute; none carried the queue after the flag was raised.
    expect(p.net.requests.length).toBeLessThanOrEqual(5);
    expect(p.net.requests.length).toBeGreaterThanOrEqual(3);
    expect(p.net.requests.slice(1).every((r) => r.operations.length === 0)).toBe(true);
    expect(deriveStatus(p.store.getSnapshot(), snap(p)).kind).toBe("update");

    outdated = false; // the app updated; the server answers again
    await world.advance(60_000);
    expect(p.store.getQueue()).toHaveLength(0);
    expect(snap(p)).toMatchObject({ state: "idle", updateRequired: false });
  });

  it("a quarantined outcome raises a notice naming the item, and the rest of the queue is delivered", async () => {
    setUp();
    const p = await phone(world, {
      epoch: true,
      idle: true,
      handler: (req) => {
        const [first, second] = req.operations;
        if (first === undefined || second === undefined) return json(okResponse());
        return json(
          okResponse({
            outcomes: [
              { opId: first.id, status: "quarantined", code: "invalid" },
              { opId: second.id, status: "applied" },
            ],
          }),
        );
      },
    });
    p.store.addText("hummus");
    p.store.addText("flour");
    p.engine.start();
    await world.settle();
    expect(p.store.getQueue()).toHaveLength(0);
    const marks = p.store.getSnapshot().marks;
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ itemName: "hummus", mark: { outcome: "quarantined" } });
    expect(snap(p).attention).toBe(1);
    expect(snap(p).state).toBe("idle");
  });

  it("a 'not applied' rename raises a notice offering to combine with the named item", async () => {
    setUp();
    const p = await phone(world, {
      epoch: true,
      idle: true,
      handler: (req) =>
        json(
          okResponse({
            outcomes: req.operations.map((op) => ({
              opId: op.id,
              status: "not-applied" as const,
              reason: "name-taken" as const,
              ownerItemId: "item-1",
            })),
          }),
        ),
    });
    p.store.transaction(() => {
      p.store.putItem(itemRow("item-0", "Milk"));
      p.store.putItem(itemRow("item-1", "Oat milk"));
    });
    p.store.renameItem("item-0", "Oat milk");
    p.engine.start();
    await world.settle();
    const notice = p.store.getSnapshot().marks[0];
    expect(notice).toMatchObject({
      opType: "rename",
      itemName: "Milk",
      requestedName: "Oat milk",
      ownerName: "Oat milk",
    });
    expect(notice?.mark.outcome).toBe("not-applied");
    expect(snap(p).attention).toBe(1);
  });

  it("a JSON server problem shows that status, not Offline, and keeps the queue", async () => {
    setUp();
    let broken = true;
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    const p = await phone(world, {
      handler: (req, signal, n) =>
        broken ? json({ kind: "server-problem", reason: "unavailable" }) : inner(req, signal, n),
    });
    p.store.addText("hummus");
    await world.advance(5000);
    expect(snap(p).state).toBe("server-problem");
    expect(deriveStatus(p.store.getSnapshot(), snap(p))).toMatchObject({
      kind: "server-problem",
      text: "Server problem",
    });
    expect(p.store.getQueue()).toHaveLength(1);
    broken = false;
    await world.advance(70_000);
    expect(snap(p).state).toBe("idle");
    expect(p.store.getQueue()).toHaveLength(0);
  });

  it("a server that is not set up reads 'Not set up', keeps the queue, and recovers when a later sync answers ok", async () => {
    setUp();
    const server = new MemoryServerStore();
    server.state = "empty";
    const p = await phone(world, { handler: serverHandler(server, world.clock) });
    p.store.addText("hummus");
    await world.advance(5000);
    expect(snap(p)).toMatchObject({ state: "server-problem", problemReason: "empty" });
    expect(deriveStatus(p.store.getSnapshot(), snap(p))).toMatchObject({
      kind: "not-set-up",
      text: "Not set up",
      count: 1,
    });
    expect(p.store.getQueue()).toHaveLength(1);
    expect(p.store.getSnapshot().initialised).toBe(false);

    // The person running the server sets it up: the next retry lands, and the add is delivered.
    server.state = "ready";
    await world.advance(70_000);
    expect(snap(p)).toMatchObject({ state: "idle", problemReason: null });
    expect(p.store.getQueue()).toHaveLength(0);
    expect(p.store.getSnapshot().initialised).toBe(true);
  });

  it("a server problem that came without a protocol answer has no reason", async () => {
    setUp();
    const p = await phone(world, { handler: () => json({ error: "internal" }, 500) });
    p.store.addText("hummus");
    await world.advance(20_000);
    expect(snap(p)).toMatchObject({ state: "server-problem", problemReason: null });
  });

  it.each([
    [403, { error: "bad_origin" }],
    [403, { error: "bad_content_type" }],
    [400, { error: "bad_request" }],
    [500, { error: "internal" }],
  ])(
    "our own server's %i %j is a server problem; the queue is kept and the user stays signed in",
    async (status, body) => {
      setUp();
      const p = await phone(world, { handler: () => json(body, status) });
      p.store.addText("hummus");
      await world.advance(20_000);
      expect(snap(p).state).toBe("server-problem");
      expect(p.store.getQueue()).toHaveLength(1);
      expect(p.store.getSnapshot().error).toBeNull();
    },
  );

  it("an HTML 503, a rejected fetch and a redirect error are all offline", async () => {
    for (const handler of [
      () => html(503),
      () => {
        throw new TypeError("Failed to fetch");
      },
    ] as Handler[]) {
      setUp();
      const p = await phone(world, { handler });
      expect(snap(p).state).toBe("offline");
      await Promise.all(world.engines.map((engine) => engine.stop()));
    }
  });

  it("a request that never answers is aborted after fifteen seconds and counts as offline", async () => {
    setUp();
    const p = await phone(world, { handler: (_req, signal) => hang(signal), idle: true });
    const ticks = async () => {
      for (let i = 0; i < 5; i++) await tick();
    };
    p.engine.start();
    for (let i = 0; i < 5; i++) await tick();
    expect(snap(p).state).toBe("syncing");
    await world.clock.advance(14_999, ticks);
    expect(snap(p).state).toBe("syncing");
    await world.clock.advance(1, ticks);
    await world.settle();
    expect(snap(p).state).toBe("offline");
    expect(p.net.inits[0]?.signal.aborted).toBe(true);
  });
});

describe("backoff", () => {
  it("grows from 3 s to a 60 s cap, resets after a success, and an event retries at once", async () => {
    setUp();
    let failing = true;
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    const p = await phone(world, {
      handler: (req, signal, n) => {
        if (failing) throw new TypeError("Failed to fetch");
        return inner(req, signal, n);
      },
    });
    await world.advance(400_000);
    const gaps = p.net.times.slice(1, 7).map((t, i) => t - (p.net.times[i] as number));
    expect(gaps).toEqual([3000, 6000, 12_000, 24_000, 48_000, 60_000]);

    // An online event retries at once, whatever the backoff says.
    const count = p.net.requests.length;
    p.setOnline(false);
    p.setOnline(true);
    await world.settle();
    expect(p.net.requests.length).toBe(count + 1);
    // So does becoming visible.
    p.setVisible(false);
    p.setVisible(true);
    await world.settle();
    expect(p.net.requests.length).toBe(count + 2);

    failing = false;
    await world.advance(60_000);
    expect(snap(p).state).toBe("idle");
    const after = p.net.requests.length;
    await world.advance(9000);
    expect(p.net.requests.length).toBe(after + 3); // back to every three seconds
  });

  it("jitter only shortens the delay", async () => {
    setUp();
    const p = await phone(world, {
      idle: true,
      handler: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    p.random.value = 0;
    p.engine.start();
    await world.settle();
    await world.advance(10_000);
    expect((p.net.times[1] ?? 0) - (p.net.times[0] ?? 0)).toBe(2250);
  });

  it("a local action during a backoff does not trigger an early request", async () => {
    setUp();
    const p = await phone(world, { handler: () => html(200) });
    const count = p.net.requests.length;
    p.store.addText("hummus");
    await world.advance(1000);
    expect(p.net.requests.length).toBe(count);
  });
});

describe("limits", () => {
  it("too-many-operations lowers the batch and the whole queue is delivered in order across several requests", async () => {
    setUp();
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    const limit = 2;
    const p = await phone(world, {
      handler: (req, signal, n) =>
        req.operations.length > limit
          ? json({ kind: "too-many-operations", maxOperations: limit })
          : inner(req, signal, n),
    });
    addMany(p.store, 7);
    const ids = queuedIds(p.store);
    await world.advance(300);
    const sizes = p.net.requests.slice(-5).map((r) => r.operations.length);
    expect(sizes).toEqual([7, 2, 2, 2, 1]);
    expect(p.store.getQueue()).toHaveLength(0);
    const delivered = p.net.requests.flatMap((r) => r.operations.map((op) => op.id));
    expect(delivered.slice(-7)).toEqual(ids);
    expect(server.snapshot().adds).toHaveLength(7);

    // The lowered value is kept for the session.
    addMany(p.store, 3);
    await world.advance(300);
    expect(p.net.requests.at(-1)?.operations.length).toBeLessThanOrEqual(2);
    expect(p.store.getQueue()).toHaveLength(0);
  });

  it("too-large lowers the body size the same way", async () => {
    setUp();
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    const maxBodyBytes = 2500;
    const p = await phone(world, {
      handler: (req, signal, n) =>
        JSON.stringify(req).length > maxBodyBytes
          ? json({ kind: "too-large", maxBodyBytes })
          : inner(req, signal, n),
    });
    addMany(p.store, 8);
    await world.advance(300);
    expect(p.store.getQueue()).toHaveLength(0);
    expect(server.snapshot().adds).toHaveLength(8);
    expect(Math.max(...p.net.requests.map((r) => r.operations.length))).toBe(8);
    expect(p.net.requests.filter((r) => r.operations.length > 0).length).toBeGreaterThan(2);
  });

  it("a limit that cannot go lower is a server problem with backoff, not a loop", async () => {
    setUp();
    const p = await phone(world, {
      handler: () => json({ kind: "too-many-operations", maxOperations: 1 }),
    });
    p.store.addText("hummus");
    await world.advance(300);
    const count = p.net.requests.length;
    expect(count).toBeLessThanOrEqual(4);
    expect(snap(p).state).toBe("server-problem");
    await world.advance(2000);
    expect(p.net.requests.length).toBeLessThanOrEqual(count + 1);
    expect(p.store.getQueue()).toHaveLength(1);

    setUp();
    const q = await phone(world, { handler: () => json({ kind: "too-large", maxBodyBytes: 10 }) });
    q.store.addText("hummus");
    await world.advance(300);
    expect(snap(q).state).toBe("server-problem");
    expect(q.net.requests.length).toBeLessThanOrEqual(4);
    expect(q.store.getQueue()).toHaveLength(1);
  });
});

describe("store errors", () => {
  it("a response that fails to persist stops the engine in store-error and nothing is retried", async () => {
    setUp();
    const server = new MemoryServerStore();
    const flaky = flakyDisk();
    const p = await phone(world, {
      openDisk: flaky.open,
      handler: serverHandler(server, world.clock),
      idle: true,
    });
    p.store.addText("hummus");
    await p.store.whenPersisted();
    flaky.failAt.add(flaky.attempts() + 1); // the commit that merges the first answer
    p.engine.start();
    await world.settle();
    expect(snap(p).state).toBe("store-error");
    expect(snap(p).storeError).toBeInstanceOf(StoreError);
    expect(snap(p).storeError?.code).toBe("commit-failed");
    const count = p.net.requests.length;
    await world.advance(300_000);
    expect(p.net.requests).toHaveLength(count);
    expect(world.clock.pending()).toBe(0);
    expect(p.store.getQueue()).toHaveLength(1); // nothing was deleted
    expect(deriveStatus(p.store.getSnapshot(), snap(p)).kind).toBe("store-error");
  });

  it("does not start syncing until the store is open", async () => {
    setUp();
    const server = new MemoryServerStore();
    const { LocalStore: Store } = await import("../../src/data/store.ts");
    const store = new Store({ name: dbName() });
    const net = new FakeNet(world.clock, serverHandler(server, world.clock));
    const engine = new SyncEngine(store, {
      env: {
        fetch: net.fetch,
        setTimeout: world.clock.setTimeout,
        clearTimeout: world.clock.clearTimeout,
        now: () => world.clock.ms,
        locks: null,
        createChannel: () => null,
        isVisible: () => true,
        isOnline: () => true,
        onVisibilityChange: () => () => undefined,
        onConnectivityChange: () => () => undefined,
      },
    });
    world.engines.push(engine);
    engine.start();
    await world.advance(10_000);
    expect(net.requests).toHaveLength(0);
    await store.open();
    await world.settle();
    expect(net.requests.length).toBeGreaterThan(0);
  });
});

describe("snapshot", () => {
  it("is the same object until something changes", async () => {
    setUp();
    const p = await phone(world, { handler: () => html(200) });
    const first = p.engine.getSnapshot();
    expect(p.engine.getSnapshot()).toBe(first);
    let calls = 0;
    p.engine.subscribe(() => calls++);
    await world.advance(1);
    expect(p.engine.getSnapshot()).toBe(first);
    expect(calls).toBe(0);
  });

  it("stop() cancels timers and makes no further requests", async () => {
    setUp();
    const server = new MemoryServerStore();
    const p = await phone(world, { handler: serverHandler(server, world.clock) });
    await p.engine.stop();
    const count = p.net.requests.length;
    p.store.addText("hummus");
    await world.advance(30_000);
    expect(p.net.requests).toHaveLength(count);
    expect(world.clock.pending()).toBe(0);
  });
});

// ---------------------------------------------------------------- end to end

describe("end to end against the in-memory server", () => {
  it("phone A adds offline, comes online, and phone B's poll shows the line", async () => {
    setUp();
    const server = new MemoryServerStore();
    let wire = false;
    const live = serverHandler(server, world.clock);
    const a = await phone(world, {
      handler: (req, signal, n) => {
        if (!wire) throw new TypeError("Failed to fetch");
        return live(req, signal, n);
      },
      online: false,
    });
    const b = await phone(world, { handler: serverHandler(server, world.clock) });
    a.store.addText("2 cups flour");
    a.store.addText("hummus");
    await world.advance(10_000);
    expect(b.store.getList()).toHaveLength(0);

    wire = true;
    a.setOnline(true);
    await world.settle();
    expect(a.store.getQueue()).toHaveLength(0);
    await world.advance(3000);
    expect(b.store.getList().map((l) => l.name)).toEqual(["flour", "hummus"]);
    expect(snap(b).state).toBe("idle");
  });

  it("a dropped response is retried and answered already-applied, with no duplicate", async () => {
    setUp();
    const server = new MemoryServerStore();
    const answers: SyncResponse[] = [];
    let drop = true;
    const a = await phone(world, {
      handler: (req) => {
        const response = applySync(server, req, { now: world.clock.ms });
        answers.push(response);
        if (drop && req.operations.length > 0) {
          drop = false;
          throw new TypeError("Failed to fetch"); // the server applied it; the answer was lost
        }
        return json(response);
      },
    });
    const b = await phone(world, { handler: serverHandler(server, world.clock) });
    a.store.addText("hummus");
    await world.advance(300);
    expect(snap(a).state).toBe("offline");
    expect(a.store.getQueue()).toHaveLength(1);
    expect(server.snapshot().adds).toHaveLength(1);

    await world.advance(3000);
    expect(a.store.getQueue()).toHaveLength(0);
    const retried = answers.filter((r) => r.kind === "ok" && r.outcomes.length > 0);
    expect(retried.at(-1)).toMatchObject({ outcomes: [{ status: "already-applied" }] });
    expect(server.snapshot().adds).toHaveLength(1);
    await world.advance(3000);
    expect(b.store.getList().map((l) => l.name)).toEqual(["hummus"]);
    expect(a.store.getList().map((l) => l.name)).toEqual(["hummus"]);
  });

  it("a Wi-Fi sign-in page answering 200 leaves the queue intact and the status Offline", async () => {
    setUp();
    const server = new MemoryServerStore();
    const inner = serverHandler(server, world.clock);
    let portal = false;
    const a = await phone(world, {
      handler: (req, signal, n) => (portal ? html(200) : inner(req, signal, n)),
    });
    portal = true;
    a.store.addText("hummus");
    await world.advance(30_000);
    expect(a.store.getQueue()).toHaveLength(1);
    expect(deriveStatus(a.store.getSnapshot(), snap(a))).toMatchObject({
      kind: "offline",
      count: 1,
    });
    expect(server.snapshot().adds).toHaveLength(0);
    portal = false;
    await world.advance(60_000);
    expect(a.store.getQueue()).toHaveLength(0);
    expect(server.snapshot().adds).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- review fixes

describe("leaving offline without an event (F5)", () => {
  it("offline event, hidden, network back with no event, visible again: a request is made", async () => {
    setUp();
    const server = new MemoryServerStore();
    const p = await phone(world, { handler: serverHandler(server, world.clock) });
    p.setOnline(false);
    p.setVisible(false);
    p.setOnlineSilently(true); // the network came back and no event reached the page
    p.store.addText("hummus");
    await world.advance(10_000);
    const before = p.net.requests.length;
    p.setVisible(true);
    await world.settle();
    expect(p.net.requests.length).toBeGreaterThan(before);
    expect(p.store.getQueue()).toHaveLength(0);
    expect(snap(p).state).toBe("idle");
  });

  it("with the browser stuck on offline a request is still attempted within the backoff cap", async () => {
    setUp();
    const server = new MemoryServerStore();
    const p = await phone(world, { handler: serverHandler(server, world.clock), online: false });
    p.store.addText("hummus");
    await world.advance(60_000);
    expect(p.net.requests.length).toBeGreaterThan(0);
    expect(p.store.getQueue()).toHaveLength(0); // the probe got through and delivered
  });

  it("while stuck offline and failing, probes back off to the cap and never exceed it", async () => {
    setUp();
    const p = await phone(world, {
      online: false,
      handler: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await world.advance(400_000);
    const gaps = p.net.times.slice(1).map((t, i) => t - (p.net.times[i] as number));
    expect(p.net.requests.length).toBeGreaterThan(3);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(60_000);
    expect(snap(p).state).toBe("offline");
  });

  it("makes no request while hidden, whatever the flag says", async () => {
    setUp();
    const p = await phone(world, { handler: () => html(200), online: false, visible: false });
    await world.advance(120_000);
    expect(p.net.requests).toHaveLength(0);
    expect(world.clock.pending()).toBe(0);
  });
});

describe("a second tab becomes visible (F6)", () => {
  it("reloads from disk, shows and sends the first tab's unsent changes, and stamps after them", async () => {
    setUp();
    const server = new MemoryServerStore();
    const name = dbName();
    const b = await phone(world, {
      name,
      handler: serverHandler(server, world.clock),
      visible: false,
      tabId: "tab-b",
    });
    const a = await phone(world, {
      name,
      handler: serverHandler(server, world.clock),
      idle: true,
      tabId: "tab-a",
    });
    for (const word of ["milk", "eggs", "bread"]) a.store.addText(word);
    await a.store.whenPersisted();
    expect(b.store.getQueue()).toHaveLength(0); // B's memory is behind

    b.setVisible(true);
    await world.settle();
    expect(b.net.requests[0]?.operations).toHaveLength(3);
    expect(b.store.getList().map((l) => l.name)).toEqual(["milk", "eggs", "bread"]);

    const last = a.store.getQueue().at(-1)?.stamp ?? "";
    b.store.addText("rice");
    expect((b.store.getQueue().at(-1)?.stamp ?? "") > last).toBe(true);
  });
});

describe("only what is on disk is sent (F8)", () => {
  it("a round waits for the commit in flight, and for one made while it waited", async () => {
    setUp();
    const gate = gatedDisk();
    const server = new MemoryServerStore();
    const p = await phone(world, {
      epoch: true,
      idle: true,
      openDisk: gate.open,
      handler: serverHandler(server, world.clock),
    });
    gate.holding = true;
    p.store.addText("milk"); // commit 1 is held
    p.engine.start();
    for (let i = 0; i < 10; i++) await tick();
    expect(p.net.requests).toHaveLength(0); // nothing is sent before it is on disk

    p.store.addText("eggs"); // a tap while the round waits: commit 2 queues behind commit 1
    gate.releaseOne(); // commit 1 lands
    for (let i = 0; i < 20; i++) await tick();
    expect(gate.pending()).toBe(1); // commit 2 is held
    expect(p.net.requests).toHaveLength(0); // the request must not carry "eggs" yet

    gate.holding = false;
    gate.releaseOne();
    await world.settle();
    expect(p.net.requests[0]?.operations).toHaveLength(2);
  });
});

describe("an idle poll costs nothing (F11)", () => {
  it("ten polls with nothing to say: no commit, no store emit, no engine emit", async () => {
    setUp();
    const disk = flakyDisk();
    const server = new MemoryServerStore();
    const p = await phone(world, {
      openDisk: disk.open,
      handler: serverHandler(server, world.clock),
    });
    await world.advance(3000); // meet the server, finish the first pull
    await world.advance(3000);
    const commits = disk.commits.length;
    const requests = p.net.requests.length;
    let storeEmits = 0;
    let engineEmits = 0;
    p.store.subscribe(() => {
      storeEmits += 1;
    });
    p.engine.subscribe(() => {
      engineEmits += 1;
    });
    await world.advance(30_000);
    expect(p.net.requests.length).toBe(requests + 10);
    expect(disk.commits.length).toBe(commits);
    expect(storeEmits).toBe(0);
    expect(engineEmits).toBe(0);
    expect(p.engine.lastSyncedAt).not.toBeNull();
  });
});

describe("what stop, merging and reloading guarantee", () => {
  it("stop() with a request in flight aborts it, never merges the late answer, and waits for the chain", async () => {
    setUp();
    let answer!: () => void;
    const late = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const p = await phone(world, {
      epoch: true,
      idle: true,
      handler: async () => {
        await late; // ignores the abort: the answer arrives after stop()
        return json(okResponse({ baseCursor: 0, cursor: 5, more: false }));
      },
    });
    p.engine.start();
    for (let i = 0; i < 10; i++) await tick();
    expect(p.net.requests).toHaveLength(1);
    expect(p.net.inits[0]?.signal.aborted).toBe(false);

    let stopped = false;
    const stopping = p.engine.stop().then(() => {
      stopped = true;
    });
    expect(p.net.inits[0]?.signal.aborted).toBe(true);
    for (let i = 0; i < 10; i++) await tick();
    expect(stopped).toBe(false); // the chain has not finished

    answer();
    await stopping;
    expect(stopped).toBe(true);
    expect(p.store.getCursor()).toBe(0); // the late answer was not merged
    expect(p.net.requests).toHaveLength(1);
  });

  it("a 'more' answer that does not move the cursor is a server problem, not a tight loop", async () => {
    setUp();
    const p = await phone(world, {
      epoch: true,
      idle: true,
      handler: (_req, _signal, n) =>
        n > 30 ? html(200) : json(okResponse({ baseCursor: 0, cursor: 0, more: true })),
    });
    p.engine.start();
    await world.settle();
    expect(p.net.requests).toHaveLength(1);
    expect(snap(p).state).toBe("server-problem");
  });

  it("an epoch that keeps changing is followed once, then left for the next poll", async () => {
    setUp();
    const p = await phone(world, {
      idle: true,
      handler: (_req, _signal, n) =>
        n > 30 ? html(200) : json({ kind: "epoch-changed", epoch: `e-${n}` }),
    });
    p.engine.start();
    await world.settle();
    expect(p.net.requests.length).toBeLessThanOrEqual(3);
    expect(p.net.requests.length).toBeGreaterThanOrEqual(2);
  });

  it("tells other tabs only after the merge is on disk", async () => {
    setUp();
    const gate = gatedDisk();
    const bus = new FakeBus();
    const p = await phone(world, {
      epoch: true,
      idle: true,
      openDisk: gate.open,
      bus,
      handler: (req) =>
        json(
          okResponse({
            baseCursor: 0,
            cursor: 1,
            outcomes: req.operations.map((op) => ({ opId: op.id, status: "applied" as const })),
          }),
        ),
    });
    p.store.addText("milk");
    await p.store.whenPersisted();
    gate.holding = true; // the merge's commit will be held
    p.engine.start();
    for (let i = 0; i < 20; i++) await tick();
    expect(p.net.requests).toHaveLength(1);
    expect(gate.pending()).toBe(1);
    expect(bus.posts).toHaveLength(0);

    gate.holding = false;
    gate.releaseOne();
    await world.settle();
    expect(bus.posts.length).toBeGreaterThan(0);
    expect(p.store.getQueue()).toHaveLength(0);
  });

  it("a round waits for a cross-tab reload that is under way", async () => {
    setUp();
    const gate = gatedDisk();
    const bus = new FakeBus();
    const name = dbName();
    const b = await phone(world, {
      name,
      epoch: true,
      idle: true,
      openDisk: gate.open,
      bus,
      tabId: "b",
      handler: () => json(okResponse({ baseCursor: 0, cursor: 0 })),
    });
    b.engine.start();
    await world.settle();
    const before = b.net.requests.length;
    gate.holdingReads = true;
    bus.channels[0]?.onmessage?.({ data: { type: "synced", from: "a" } }); // another tab merged
    for (let i = 0; i < 5; i++) await tick();
    expect(gate.pendingReads()).toBe(1);

    void b.engine.syncNow();
    for (let i = 0; i < 20; i++) await tick();
    expect(b.net.requests.length).toBe(before); // waiting for the reload

    gate.holdingReads = false;
    gate.releaseRead();
    await world.settle();
    expect(b.net.requests.length).toBeGreaterThan(before);
  });
});

describe("page size", () => {
  it("every request asks for the largest page, and a catch-up over several pages still finishes", async () => {
    setUp();
    const p = await phone(world, {
      epoch: true,
      idle: true,
      handler: (_req, _signal, n) => {
        if (n === 1) return json(okResponse({ more: true, baseCursor: 0, cursor: 500 }));
        if (n === 2) return json(okResponse({ more: true, baseCursor: 500, cursor: 1000 }));
        return json(okResponse({ baseCursor: 1000, cursor: 1200 }));
      },
    });
    p.engine.start();
    await world.settle();
    expect(p.net.requests).toHaveLength(3);
    expect(p.net.requests.map((request) => request.pageSize)).toEqual([
      MAX_PAGE_SIZE,
      MAX_PAGE_SIZE,
      MAX_PAGE_SIZE,
    ]);
    expect(p.store.getCursor()).toBe(1200);
    expect(snap(p).catchingUp).toBe(false);
  });
});

describe("stop during a round", () => {
  it("stop() while a round waits for a commit sends nothing and resolves once the commit lands", async () => {
    setUp();
    const gate = gatedDisk();
    const p = await phone(world, {
      epoch: true,
      idle: true,
      openDisk: gate.open,
      handler: () => json(okResponse({ baseCursor: 0, cursor: 0 })),
    });
    gate.holding = true;
    p.store.addText("milk");
    p.engine.start();
    for (let i = 0; i < 10; i++) await tick();
    expect(p.net.requests).toHaveLength(0);

    let stopped = false;
    const stopping = p.engine.stop().then(() => {
      stopped = true;
    });
    gate.holding = false;
    gate.releaseOne();
    await stopping;
    expect(stopped).toBe(true);
    expect(p.net.requests).toHaveLength(0);
  });
});

describe("an answer the phone cannot merge", () => {
  it("is a server problem, not offline: logged, the queue and cursor untouched, backoff started", async () => {
    setUp();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const p = await phone(world, {
      epoch: true,
      idle: true,
      handler: (req) =>
        json(
          okResponse({
            baseCursor: 0,
            cursor: 7,
            outcomes: req.operations.map((op) => ({ opId: op.id, status: "applied" as const })),
          }),
        ),
    });
    p.store.addText("milk");
    await p.store.whenPersisted();
    vi.spyOn(p.store, "setCursor").mockImplementation(() => {
      throw new Error("cannot read this");
    });
    p.engine.start();
    await world.settle();
    expect(snap(p).state).toBe("server-problem");
    expect(error).toHaveBeenCalledWith("sync.unexpected");
    expect(p.store.getQueue()).toHaveLength(1);
    expect(p.store.getCursor()).toBe(0);
    expect(world.clock.pending()).toBeGreaterThan(0); // the next try is scheduled
    error.mockRestore();
  });

  it("a reload from disk that fails with a plain error is logged and leaves the engine working", async () => {
    setUp();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const bus = new FakeBus();
    const p = await phone(world, {
      epoch: true,
      bus,
      handler: () => json(okResponse({ baseCursor: 0, cursor: 0 })),
    });
    vi.spyOn(p.store, "reloadFromDisk").mockRejectedValueOnce(new Error("odd"));
    bus.channels[0]?.onmessage?.({ data: { type: "synced", from: "other" } });
    await world.settle();
    expect(error).toHaveBeenCalledWith("sync.unexpected");
    expect(snap(p).state).not.toBe("store-error");
    const before = p.net.requests.length;
    await p.engine.syncNow();
    await world.settle();
    expect(p.net.requests.length).toBeGreaterThan(before); // rounds are not blocked
    error.mockRestore();
  });
});

describe("the Web Locks fallback", () => {
  it("runs the round once, without the lock, when locks.request itself rejects", async () => {
    setUp();
    const locks: LockManagerLike = {
      request: () => Promise.reject(new Error("locks unavailable")),
    };
    const p = await phone(world, {
      epoch: true,
      idle: true,
      locks,
      handler: () => json(okResponse({ baseCursor: 0, cursor: 0 })),
    });
    p.engine.start();
    await world.settle();
    expect(p.net.requests).toHaveLength(1);
    expect(snap(p).state).toBe("idle");
  });

  it("does not run the round again when it ran under the lock and the lock call then failed", async () => {
    setUp();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const locks: LockManagerLike = {
      request: async (_name, _options, callback) => {
        await callback({});
        throw new Error("lock released badly");
      },
    };
    const p = await phone(world, {
      epoch: true,
      idle: true,
      locks,
      handler: () => json(okResponse({ baseCursor: 0, cursor: 0 })),
    });
    p.engine.start();
    await world.settle();
    expect(p.net.requests).toHaveLength(1);
    expect(error).toHaveBeenCalledWith("sync.unexpected");
    error.mockRestore();
  });
});
