// The phone's sync engine: when to talk to the server, how to read what comes back, and what to
// tell the screens. It drives LocalStore with buildRequest / mergeResponse from shared/.
//
//  - Runs on start, when the browser is back online, when the page becomes visible, ~300 ms after
//    a local action, and every 3 s while the page is visible and online. Never while hidden.
//  - One chain of rounds at a time: in the page (an in-flight guard; requests made meanwhile
//    coalesce into exactly one follow-up) and across tabs (Web Locks, `ifAvailable`).
//  - After a merge that changed something and reached disk, other tabs are told over a
//    BroadcastChannel and reload from disk. A tab that reloaded does not announce.
//  - The phone is bound to one household (the store records which). Every request names it; the
//    server answers "wrong-household" with the caller's own when it is not theirs, and then the
//    phone binds (it had none) or starts over (it held another household's data). A response is
//    only applied if the phone is still bound to the household it was asked under. A tab that
//    changes the household tells the others, which stop, reload from disk and start again.
//  - Every answer is classified (classifyResponse). Only a JSON 401 `{ "error": "unauthorized" }`
//    pauses sync for sign-in; our own server's refusals are "server problem"; everything else
//    (network error, timeout, redirect, HTML, unknown JSON, other status) is "offline". In every
//    case the queue and local data are kept. The engine never calls `destroy()`.
//
// Everything outside the page is injected (SyncEnvironment) so tests use fakes and never sleep.

import {
  buildRequest,
  type HouseholdChange,
  type MergeResult,
  mergeResponse,
} from "../../shared/client-merge.ts";
import { isHouseholdId } from "../../shared/household-rules.ts";
import {
  MAX_OPERATIONS_PER_REQUEST,
  MAX_PAGE_SIZE,
  MAX_REQUEST_BYTES,
} from "../../shared/limits.ts";
import type {
  ServerProblemReason,
  SyncOk,
  SyncRequest,
  SyncResponse,
  WrongHousehold,
} from "../../shared/protocol.ts";
import { StoreError } from "./db.ts";
import type { LocalStore } from "./store.ts";

// ---------------------------------------------------------------- classification

/** What one HTTP answer means to the engine. */
export type Classified =
  | { kind: "response"; response: SyncResponse }
  | { kind: "signed-out" }
  | { kind: "server-problem" }
  | { kind: "offline" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** A parsed body that has the shape of one of the protocol's answers (envelope only). */
function asSyncResponse(value: unknown): SyncResponse | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case "ok":
      return typeof value.epoch === "string" &&
        isCount(value.baseCursor) &&
        isCount(value.cursor) &&
        Array.isArray(value.outcomes) &&
        Array.isArray(value.rows) &&
        typeof value.more === "boolean" &&
        typeof value.serverStamp === "string"
        ? (value as unknown as SyncOk)
        : null;
    case "epoch-changed":
      return typeof value.epoch === "string" ? (value as unknown as SyncResponse) : null;
    case "wrong-household":
      return isHouseholdId(value.householdId) ? (value as unknown as SyncResponse) : null;
    case "update-required":
      return isCount(value.minProtocol) ? (value as unknown as SyncResponse) : null;
    case "server-problem":
      return typeof value.reason === "string" ? (value as unknown as SyncResponse) : null;
    case "too-large":
      return isCount(value.maxBodyBytes) ? (value as unknown as SyncResponse) : null;
    case "too-many-operations":
      return isCount(value.maxOperations) ? (value as unknown as SyncResponse) : null;
    default:
      return null;
  }
}

function parseJson(contentType: string | null, bodyText: string): unknown {
  if (contentType === null || !/^\s*application\/json\s*(;|$)/i.test(contentType)) return undefined;
  try {
    return JSON.parse(bodyText);
  } catch {
    return undefined;
  }
}

/** The `error` codes our own server answers with, by status. Anything else is not ours. */
const OWN_ERRORS: Record<number, readonly string[]> = {
  400: ["bad_request"],
  403: ["bad_origin", "bad_content_type"],
  500: ["internal"],
};

/**
 * Decide what an HTTP answer to POST /api/sync means. Pure.
 *
 *  - 200 + JSON of a known protocol kind: that response (including "update-required" and
 *    "server-problem", which the merge records).
 *  - 401 + JSON exactly `{ "error": "unauthorized" }`: signed out. No other 401 counts: a
 *    captive portal must never sign the user out.
 *  - 400 bad_request, 403 bad_origin / bad_content_type, 500 internal, each as JSON: our own
 *    server refusing: server problem.
 *  - Anything else (status 0 or an opaque redirect, HTML, invalid JSON, unknown JSON, other
 *    statuses): offline.
 */
export function classifyResponse(
  status: number,
  contentType: string | null,
  bodyText: string,
): Classified {
  const body = parseJson(contentType, bodyText);
  if (!isRecord(body)) return { kind: "offline" };
  if (status === 200) {
    const response = asSyncResponse(body);
    return response === null ? { kind: "offline" } : { kind: "response", response };
  }
  if (status === 401) {
    const keys = Object.keys(body);
    return keys.length === 1 && body.error === "unauthorized"
      ? { kind: "signed-out" }
      : { kind: "offline" };
  }
  const own = OWN_ERRORS[status];
  if (own !== undefined && typeof body.error === "string" && own.includes(body.error)) {
    return { kind: "server-problem" };
  }
  return { kind: "offline" };
}

// ---------------------------------------------------------------- environment

export interface LockManagerLike {
  request<T>(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: object | null) => Promise<T>,
  ): Promise<T>;
}

export interface ChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** Minimal fetch: what the engine calls and reads. */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    credentials: "same-origin";
    cache: "no-store";
    redirect: "error";
    signal: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Everything the engine takes from the outside world. Real defaults; tests replace them. */
export interface SyncEnvironment {
  fetch: FetchLike;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
  /** In [0, 1). */
  random(): number;
  isVisible(): boolean;
  isOnline(): boolean;
  /** Calls back on visibilitychange / pageshow. Returns the unsubscribe. */
  onVisibilityChange(callback: () => void): () => void;
  /** Calls back on online / offline. Returns the unsubscribe. */
  onConnectivityChange(callback: () => void): () => void;
  /** Web Locks, or null where missing (the in-page guard alone then applies). */
  locks: LockManagerLike | null;
  createChannel(name: string): ChannelLike | null;
}

export interface SyncTiming {
  /** Poll while visible and online. */
  pollMs: number;
  /** After a local action. */
  debounceMs: number;
  /** While an update is required. */
  slowPollMs: number;
  /** First backoff step; doubles to the cap. */
  backoffBaseMs: number;
  backoffCapMs: number;
  /** One request, including reading its body. */
  timeoutMs: number;
}

export const DEFAULT_TIMING: SyncTiming = {
  pollMs: 3000,
  debounceMs: 300,
  slowPollMs: 60_000,
  backoffBaseMs: 3000,
  backoffCapMs: 60_000,
  timeoutMs: 15_000,
};

export function defaultEnvironment(): SyncEnvironment {
  return {
    fetch: (url, init) => globalThis.fetch(url, init),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
    now: () => Date.now(),
    random: () => Math.random(),
    isVisible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
    isOnline: () => typeof navigator === "undefined" || navigator.onLine !== false,
    onVisibilityChange: (callback) => {
      if (typeof document === "undefined") return () => undefined;
      document.addEventListener("visibilitychange", callback);
      globalThis.addEventListener?.("pageshow", callback);
      return () => {
        document.removeEventListener("visibilitychange", callback);
        globalThis.removeEventListener?.("pageshow", callback);
      };
    },
    onConnectivityChange: (callback) => {
      if (typeof globalThis.addEventListener !== "function") return () => undefined;
      globalThis.addEventListener("online", callback);
      globalThis.addEventListener("offline", callback);
      return () => {
        globalThis.removeEventListener("online", callback);
        globalThis.removeEventListener("offline", callback);
      };
    },
    locks:
      typeof navigator !== "undefined" && navigator.locks !== undefined
        ? (navigator.locks as unknown as LockManagerLike)
        : null,
    createChannel: (name) =>
      typeof BroadcastChannel === "undefined" ? null : (new BroadcastChannel(name) as ChannelLike),
  };
}

// ---------------------------------------------------------------- the engine

export type SyncState =
  | "idle"
  | "syncing"
  | "offline"
  | "signed-out"
  | "server-problem"
  | "update-required"
  | "store-error";

/** One value per change, for useSyncExternalStore: same object until something changes. */
export interface SyncSnapshot {
  state: SyncState;
  /**
   * True from the first response that says more rows remain until a response that does not. The
   * phone's own just-sent changes arrive on the last page, so screens hold their list steady.
   */
  catchingUp: boolean;
  /** The server said this version is too old. The queue is kept; the screens offer the update. */
  updateRequired: boolean;
  online: boolean;
  visible: boolean;
  /** How many operations the server did not apply and the person has not dismissed. */
  attention: number;
  /**
   * Why the server said "server problem", when it said so in a protocol answer ("empty": nobody has
   * set the list up yet). Null in every other state, and for a failure that came with no answer.
   */
  problemReason: ServerProblemReason | null;
  /** Set with state "store-error". */
  storeError: StoreError | null;
}

export interface SyncOptions {
  url?: string;
  env?: Partial<SyncEnvironment>;
  timing?: Partial<SyncTiming>;
  /** Names the lock and channel; default "provisions". */
  scope?: string;
  /** Identifies this tab on the channel; default a random UUID. */
  tabId?: string;
}

type Outcome = "ok" | "offline" | "server-problem" | "signed-out" | "update-required";
type Verdict = "continue" | "done" | "stop";

export class SyncEngine {
  private readonly store: LocalStore;
  private readonly env: SyncEnvironment;
  private readonly timing: SyncTiming;
  private readonly url: string;
  private readonly scope: string;
  private readonly tabId: string;

  private running = false;
  private visible = true;
  private online = true;
  private outcome: Outcome = "ok";
  private problemReason: ServerProblemReason | null = null;
  private catchingUp = false;
  private lastSyncedAtMs: number | null = null;
  private storeError: StoreError | null = null;

  private failures = 0;
  private retryDelay = 0;
  private maxOperations = MAX_OPERATIONS_PER_REQUEST;
  private maxBodyBytes = MAX_REQUEST_BYTES;
  /** How many operations the last refused request carried; a repeat at that size is a loop. */
  private lastRefusedCount = Number.POSITIVE_INFINITY;
  /**
   * How many "wrong-household" answers came in a row, with no answer of any other kind between.
   * The third in a row (or one naming the household the request already carried) is a loop, not a
   * reason to delete everything again; the count starts afresh after that, so a retry is never stuck.
   */
  private wrongRun = 0;
  /**
   * How many times the guard tripped since the last "ok" answer. Only an "ok" resets it (not
   * succeed(), not another answer kind, not a trip), so a server that keeps flipping is waited for
   * longer and longer, up to the backoff cap, instead of being wiped for twice every few seconds.
   */
  private tripCount = 0;
  private stopCount = 0;
  private householdListener: (() => void) | null = null;

  private chain: Promise<void> | null = null;
  /** The running chain was started by the timer while the flag says offline. */
  private probing = false;
  private rerun = false;
  private pollTimer: unknown = null;
  private debounceTimer: unknown = null;
  private controller: AbortController | null = null;

  private channel: ChannelLike | null = null;
  private reloading: Promise<void> = Promise.resolve();
  private reloadDepth = 0;
  private lastQueueLength = 0;
  private lastPhase: string = "opening";
  private unsubscribers: Array<() => void> = [];

  private snapshot: SyncSnapshot;
  private readonly listeners = new Set<() => void>();

  constructor(store: LocalStore, options: SyncOptions = {}) {
    this.store = store;
    this.env = { ...defaultEnvironment(), ...options.env };
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.url = options.url ?? "/api/sync";
    this.scope = options.scope ?? "provisions";
    this.tabId = options.tabId ?? crypto.randomUUID();
    this.visible = this.env.isVisible();
    this.online = this.env.isOnline();
    this.snapshot = this.compute();
  }

  // ---------------------------------------------------------------- public API

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SyncSnapshot => this.snapshot;

  /**
   * Device time of the last answered round, or null since start. Not part of the snapshot: it moves
   * on every idle poll and nothing on screen changes with it.
   */
  get lastSyncedAt(): number | null {
    return this.lastSyncedAtMs;
  }

  /** Begin syncing (and listening). Safe to call twice. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.visible = this.env.isVisible();
    this.online = this.env.isOnline();
    const snap = this.store.getSnapshot();
    this.lastQueueLength = snap.queueLength;
    this.lastPhase = snap.phase;
    this.storeError = snap.error;
    this.unsubscribers = [
      this.env.onVisibilityChange(() => this.onVisibility()),
      this.env.onConnectivityChange(() => this.onConnectivity()),
      this.store.subscribe(() => this.onStoreChange()),
    ];
    this.channel = this.env.createChannel(`${this.scope}-sync`);
    if (this.channel !== null) {
      this.channel.onmessage = (event) => this.onRemote(event.data);
    }
    this.emit();
    void this.syncNow();
    this.arm();
  }

  /**
   * Stop syncing. Cancels timers, drops listeners, aborts a request still in flight (its answer
   * is not merged; the operations are re-sent later and answered "already-applied") and resolves
   * once a merge already under way has finished. The store and its data are untouched.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.stopCount += 1;
    this.clearPoll();
    this.clearDebounce();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    this.controller?.abort();
    if (this.channel !== null) {
      this.channel.onmessage = null;
      this.channel.close();
      this.channel = null;
    }
    await this.whenIdle();
    this.emit();
  }

  /**
   * Run a round now (and the chain it leads to). Resolves when the chain has finished. A request
   * made while a chain runs coalesces into exactly one follow-up. Does nothing while hidden,
   * offline, signed out, or in a store error.
   */
  syncNow(probing = false): Promise<void> {
    if (this.chain !== null) {
      if (this.canRun()) this.rerun = true;
      return this.chain;
    }
    if (!this.canRun(probing)) return Promise.resolve();
    this.clearPoll();
    this.clearDebounce();
    this.probing = probing;
    this.chain = this.runChain();
    this.emit();
    return this.chain;
  }

  /** What a round's JSON 401 does: stop polling and wait for a sign-in. Local data is kept. */
  private enterSignedOut(): void {
    this.outcome = "signed-out";
    this.clearPoll();
    this.clearDebounce();
  }

  /**
   * Another request of this session (Settings, Household) was answered with our own JSON 401: the
   * same state a sync round's 401 leaves, so the app's "Sign in to sync" handling takes over.
   */
  noteSignedOut(): void {
    this.enterSignedOut();
    this.emit();
  }

  /** After a successful sign-in: leave "signed-out" and sync at once. */
  resume(): Promise<void> {
    if (this.outcome === "signed-out") {
      this.outcome = "ok";
      this.failures = 0;
      this.emit();
    }
    return this.syncNow();
  }

  /** Resolves when no chain of rounds and no cross-tab reload is under way. */
  async whenIdle(): Promise<void> {
    for (;;) {
      if (this.chain !== null) await this.chain;
      else if (this.reloadDepth > 0) await this.reloading;
      else return;
    }
  }

  // ---------------------------------------------------------------- state

  private compute(): SyncSnapshot {
    const storeError = this.storeError;
    let state: SyncState;
    if (storeError !== null) state = "store-error";
    else if (this.outcome === "signed-out") state = "signed-out";
    else if (this.outcome === "update-required") state = "update-required";
    else if (this.outcome === "server-problem") state = "server-problem";
    else if (this.outcome === "offline" || !this.online) state = "offline";
    else if (this.chain !== null && this.showsSyncing()) state = "syncing";
    else state = "idle";
    return {
      state,
      catchingUp: this.catchingUp,
      updateRequired: this.outcome === "update-required",
      online: this.online,
      visible: this.visible,
      attention: this.store.getSnapshot().marks.length,
      problemReason: state === "server-problem" ? this.problemReason : null,
      storeError,
    };
  }

  /**
   * Is a running chain worth showing as "syncing"? A background poll with nothing to send, after
   * the first answer, is not: it would flip the state twice every three seconds for no reader.
   */
  private showsSyncing(): boolean {
    return (
      this.lastSyncedAtMs === null || this.catchingUp || this.store.getSnapshot().queueLength > 0
    );
  }

  private emit(): void {
    const next = this.compute();
    const prev = this.snapshot;
    if (
      next.state === prev.state &&
      next.catchingUp === prev.catchingUp &&
      next.updateRequired === prev.updateRequired &&
      next.online === prev.online &&
      next.visible === prev.visible &&
      next.attention === prev.attention &&
      next.storeError === prev.storeError
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // one bad listener must not stop the others
      }
    }
  }

  /**
   * May a request be made right now? `probing` ignores a "no network" flag: the browser's
   * `navigator.onLine` can be wrong (and the event that would correct it may never come), so
   * a timer tries anyway; a round made while truly offline just fails fast and backs off.
   */
  private canRun(probing = this.probing): boolean {
    if (!this.running || !this.visible || (!this.online && !probing)) return false;
    if (this.outcome === "signed-out" || this.storeError !== null) return false;
    const snap = this.store.getSnapshot();
    return snap.error === null && snap.phase !== "opening";
  }

  // ---------------------------------------------------------------- timers

  private clearPoll(): void {
    if (this.pollTimer !== null) this.env.clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) this.env.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
  }

  /** Schedule the next poll: 3 s, the backoff delay after a failure, or a minute for an update. */
  private arm(): void {
    this.clearPoll();
    if (this.chain !== null || !this.canRun(true)) return;
    let delay = this.timing.pollMs;
    if (this.outcome === "update-required") delay = this.timing.slowPollMs;
    else if (this.failures > 0) delay = this.retryDelay;
    else if (!this.online) delay = this.timing.backoffBaseMs;
    this.pollTimer = this.env.setTimeout(() => {
      this.pollTimer = null;
      void this.syncNow(!this.online);
    }, delay);
  }

  /** A local action: sync shortly, so a burst of taps is one request. Not during a backoff. */
  private kick(): void {
    if (this.debounceTimer !== null || !this.canRun()) return;
    if (this.failures > 0 || this.outcome === "update-required") return;
    this.debounceTimer = this.env.setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow();
    }, this.timing.debounceMs);
  }

  private backoff(exponent = this.failures - 1): number {
    const nominal = Math.min(this.timing.backoffCapMs, this.timing.backoffBaseMs * 2 ** exponent);
    return Math.round(nominal * (0.75 + 0.25 * this.env.random()));
  }

  // ---------------------------------------------------------------- events

  private onVisibility(): void {
    const visible = this.env.isVisible();
    // The online flag is read again here: coming back to the page is the moment a missed
    // `online` event matters most.
    const online = this.env.isOnline();
    if (visible === this.visible && online === this.online) return;
    const shown = visible && !this.visible;
    this.visible = visible;
    this.online = online;
    this.emit();
    // Another tab may have changed the database while this one was away: read it first, so
    // what is shown and sent is what is on disk, and stamps order after the other tab's.
    if (shown) this.reload();
    if (visible && online) void this.syncNow();
    this.arm();
  }

  private onConnectivity(): void {
    const online = this.env.isOnline();
    if (online === this.online) return;
    this.online = online;
    this.emit();
    if (online) void this.syncNow();
    this.arm();
  }

  private onStoreChange(): void {
    const snap = this.store.getSnapshot();
    const queueGrew = snap.queueLength > this.lastQueueLength;
    const wasOpening = this.lastPhase === "opening";
    this.lastQueueLength = snap.queueLength;
    this.lastPhase = snap.phase;

    if (snap.error !== null) {
      this.setStoreError(snap.error);
      return;
    }
    if (this.storeError !== null) {
      // The store was reopened: the way back from an error, never a retry loop.
      this.storeError = null;
      this.emit();
      void this.syncNow();
      return;
    }
    this.emit();
    if (wasOpening && snap.phase !== "opening") void this.syncNow();
    else if (queueGrew && this.reloadDepth === 0) this.kick();
  }

  private setStoreError(error: StoreError): void {
    this.storeError = error;
    this.clearPoll();
    this.clearDebounce();
    this.emit();
  }

  /** Another tab merged: read what it wrote. Serialised; never announces. */
  private onRemote(data: unknown): void {
    if (!isRecord(data) || data.from === this.tabId) return;
    if (data.type === "synced") this.reload();
    else if (data.type === "household-changed") this.restartAfterHouseholdChange();
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Called whenever this tab changed the phone's household (the session controller tells other tabs). */
  onHouseholdChange(listener: () => void): void {
    this.householdListener = listener;
  }

  /**
   * Another tab changed the household and this engine is not running (so it heard nothing on the
   * sync channel): still read the disk, so the old household's rows do not stay in memory.
   */
  async reloadAfterHouseholdChange(): Promise<void> {
    if (this.running) return;
    const snap = this.store.getSnapshot();
    if (snap.error !== null || snap.phase === "opening") return;
    try {
      await this.store.reloadFromDisk();
    } catch (error) {
      if (!(error instanceof StoreError)) this.unexpected();
    }
  }

  private restarting: Promise<void> | null = null;

  /**
   * Another tab bound or rebound the database: stop, read what it wrote, start again. Nothing this
   * tab holds in memory about the old household is sent after this point.
   */
  private restartAfterHouseholdChange(): void {
    if (this.restarting !== null || !this.running) return;
    this.restarting = (async () => {
      // Anyone else who stops the engine meanwhile (a sign-out) means it must stay stopped: only the
      // one stop made here is expected.
      const mine = this.stopCount + 1;
      await this.stop();
      const usable = () => {
        const snap = this.store.getSnapshot();
        return this.stopCount === mine && snap.error === null && snap.phase !== "opening";
      };
      if (!usable()) return;
      try {
        await this.store.reloadFromDisk();
      } catch (error) {
        if (error instanceof StoreError) this.setStoreError(error);
        else this.unexpected();
      }
      if (!usable()) return;
      this.wrongRun = 0;
      this.lastQueueLength = this.store.getSnapshot().queueLength;
      this.start();
    })().finally(() => {
      this.restarting = null;
    });
  }

  /**
   * The session answer named the caller's household. Binds or rebinds the phone (see
   * LocalStore.learnHousehold), tells the other tabs when that changed anything, and syncs. Nothing
   * is sent in between: a round re-reads the queue after the store settles.
   */
  async learnHousehold(householdId: string): Promise<HouseholdChange> {
    const change = await this.store.learnHousehold(householdId);
    if (change !== "same") {
      this.announceHouseholdChange();
      this.lastQueueLength = this.store.getSnapshot().queueLength;
      this.emit();
      void this.syncNow();
    }
    return change;
  }

  /** Re-read the database (serialised with other reloads and with rounds). Never announces. */
  private reload(): void {
    const snap = this.store.getSnapshot();
    if (!this.running || snap.error !== null || snap.phase === "opening") return;
    this.reloadDepth += 1;
    this.reloading = this.reloading.then(async () => {
      try {
        await this.store.reloadFromDisk();
      } catch (error) {
        if (error instanceof StoreError) this.setStoreError(error);
        else this.unexpected();
      } finally {
        this.reloadDepth -= 1;
        this.lastQueueLength = this.store.getSnapshot().queueLength;
        this.emit();
      }
    });
  }

  private announce(): void {
    try {
      this.channel?.postMessage({ type: "synced", from: this.tabId });
    } catch {
      // a closed channel only means other tabs find out at their next poll
    }
  }

  private announceHouseholdChange(): void {
    this.householdListener?.();
    // Before start() there is no channel yet: use one just for this message.
    const channel = this.channel ?? this.env.createChannel(`${this.scope}-sync`);
    try {
      channel?.postMessage({ type: "household-changed", from: this.tabId });
    } catch {
      // other tabs then find out from the server's answer, or when they next read the disk
    }
    if (channel !== this.channel) channel?.close();
  }

  private unexpected(): void {
    console.error("sync.unexpected");
  }

  // ---------------------------------------------------------------- rounds

  private async runChain(): Promise<void> {
    await Promise.resolve();
    let epochContinues = 0;
    let householdContinues = 0;
    try {
      do {
        this.rerun = false;
        const ran = await this.withLock(async () => {
          while (this.reloadDepth > 0) await this.reloading;
          for (;;) {
            if (!this.canRun()) return;
            const verdict = await this.round();
            if (verdict === "stop") return;
            if (verdict === "continue") {
              if (this.lastWasEpochChange && ++epochContinues > 1) return;
              if (this.lastWasHouseholdChange && ++householdContinues > 2) return;
              continue;
            }
            return;
          }
        });
        if (!ran) break;
      } while (this.rerun && this.canRun());
    } catch {
      this.unexpected();
    } finally {
      this.chain = null;
      this.probing = false;
      this.controller = null;
      this.emit();
      this.arm();
    }
  }

  private lastWasEpochChange = false;
  private lastWasHouseholdChange = false;

  /** Run `fn` holding the cross-tab lock. False when another tab holds it (nothing was run). */
  private async withLock(fn: () => Promise<void>): Promise<boolean> {
    const locks = this.env.locks;
    if (locks === null) {
      await fn();
      return true;
    }
    let ran = false;
    try {
      await locks.request(`${this.scope}-sync`, { ifAvailable: true }, async (lock) => {
        if (lock === null) return;
        ran = true;
        await fn();
      });
    } catch (error) {
      if (ran) throw error;
      // Web Locks refused to run at all: fall back to the in-page guard alone.
      await fn();
      return true;
    }
    return ran;
  }

  private fail(kind: "offline" | "server-problem"): Verdict {
    this.failures += 1;
    this.retryDelay = this.backoff();
    // A round that was already out when `noteSignedOut()` ran must not undo it.
    if (this.outcome !== "signed-out") this.outcome = kind;
    return "stop";
  }

  private succeed(): void {
    // An answer proves the network is there, whatever the browser's flag said.
    if (!this.online) this.online = true;
    this.failures = 0;
    // A round that was already out when `noteSignedOut()` ran may finish (what it fetched is still
    // merged: it is this session's own household data and nothing queued is touched), but it must
    // not undo the signed-out state: only `resume()` leaves it.
    if (this.outcome !== "signed-out") this.outcome = "ok";
    this.lastRefusedCount = Number.POSITIVE_INFINITY;
  }

  /** One request and its merge. */
  private async round(): Promise<Verdict> {
    this.lastWasEpochChange = false;
    this.lastWasHouseholdChange = false;
    try {
      // Only operations that are on disk are sent: wait until nothing is queued, and check once
      // more that nothing was queued in the instant between that and building the request.
      for (;;) {
        const tail = this.store.commitTail();
        await this.store.whenSettled();
        if (this.store.commitTail() === tail) break;
      }
      // stop() may have run while waiting: nothing may be sent after it.
      if (!this.running) return "stop";
      const snap = this.store.getSnapshot();
      if (snap.error !== null) {
        this.setStoreError(snap.error);
        return "stop";
      }
      const pullOnly = this.outcome === "update-required";
      const generation = this.store.householdGeneration;
      const request = buildRequest(this.store, {
        deviceId: this.store.getDeviceId(),
        maxOperations: pullOnly ? 0 : this.maxOperations,
        maxBodyBytes: this.maxBodyBytes,
        // The server answers a big page as fast as a small one; a new phone catches up in few requests.
        pageSize: MAX_PAGE_SIZE,
      });
      const classified = await this.send(JSON.stringify(request));
      if (!this.running) return "stop";
      this.problemReason =
        classified.kind === "response" && classified.response.kind === "server-problem"
          ? classified.response.reason
          : null;

      switch (classified.kind) {
        case "offline":
          return this.fail("offline");
        case "server-problem":
          return this.fail("server-problem");
        case "signed-out":
          this.enterSignedOut();
          return "stop";
        case "response":
          break;
      }

      const response = classified.response;
      // Any answer that is not "wrong-household" ends a run of them.
      if (response.kind !== "wrong-household") this.wrongRun = 0;
      if (response.kind === "ok") this.tripCount = 0;
      // The answer belongs to the household the request was made under. If the phone has been
      // bound or rebound since (this tab's session answer, or another tab), applying it could put
      // one household's rows into another's list: drop it, and ask again under the current one.
      if (
        this.store.getHouseholdId() !== request.householdId ||
        this.store.householdGeneration !== generation
      ) {
        this.succeed();
        this.lastWasHouseholdChange = true;
        return "continue";
      }
      if (response.kind === "wrong-household") {
        const refused = await this.beforeWrongHousehold(request, response);
        if (refused !== null) return refused;
      }
      const cursorBefore = this.store.getCursor();
      let result: MergeResult;
      try {
        result = mergeResponse(this.store, response);
      } catch (error) {
        if (error instanceof StoreError) throw error;
        // The server answered but this phone cannot read the answer: not a network problem.
        this.unexpected();
        return this.fail("server-problem");
      }
      await this.store.whenPersisted();
      // A first binding stamped, on disk, operations another tab queued while unbound.
      if (result.kind === "wrong-household" && result.change === "bound") {
        await this.store.reloadFromDisk();
      }
      return this.afterMerge(result, response, request.operations.length, pullOnly, cursorBefore);
    } catch (error) {
      if (error instanceof StoreError) {
        this.setStoreError(error);
        return "stop";
      }
      this.unexpected();
      return this.fail("offline");
    } finally {
      this.emit();
    }
  }

  /**
   * A "wrong-household" answer is about to be merged. Returns a verdict to stop instead, or null.
   *  - It names the household the request carried: the server contradicts itself. A server problem.
   *  - It is the third "wrong-household" answer in a row, with no answer of another kind between: a
   *    loop (flipping between households). A server problem; nothing is deleted a third time, and the
   *    count starts afresh for the retry after the backoff.
   * Otherwise the stored household is read from disk once more, so a tab that finds another tab
   * already rebound the database takes that over instead of deleting again.
   */
  private async beforeWrongHousehold(
    request: SyncRequest,
    response: WrongHousehold,
  ): Promise<Verdict | null> {
    if (response.householdId === request.householdId || this.wrongRun >= 2) {
      this.wrongRun = 0;
      const verdict = this.fail("server-problem");
      // The wait grows with each trip since the last ok answer (the next wrong-household answer's
      // succeed() clears `failures`, so the ordinary backoff alone would stay at its first step).
      this.retryDelay = this.backoff(this.tripCount);
      this.tripCount += 1;
      return verdict;
    }
    this.wrongRun += 1;
    await this.store.readHouseholdFromDisk(response.householdId);
    return null;
  }

  private afterMerge(
    result: MergeResult,
    response: SyncResponse,
    sent: number,
    pullOnly: boolean,
    cursorBefore: number,
  ): Verdict {
    switch (result.kind) {
      case "ok": {
        const ok = response as SyncOk;
        this.succeed();
        this.lastSyncedAtMs = this.env.now();
        this.catchingUp = result.more;
        if (ok.rows.length > 0 || result.answered > 0) this.announce();
        if (result.more) {
          // A server that says "more" without moving the cursor would loop us forever.
          if (this.store.getCursor() === cursorBefore && result.answered === 0) {
            return this.fail("server-problem");
          }
          return "continue";
        }
        const waiting = this.store.getQueue().length > 0;
        return waiting && (result.answered > 0 || pullOnly) ? "continue" : "done";
      }
      case "stale":
        // Memory moved under the request (another tab, a reload): nothing to do, next tick.
        this.succeed();
        return "done";
      case "epoch-changed":
        this.succeed();
        this.lastWasEpochChange = true;
        this.announce();
        return "continue";
      case "wrong-household":
        this.succeed();
        this.lastWasHouseholdChange = true;
        // "same": another tab rebound the database while this request was on its way, and the
        // read above took that over. Either way the next request carries the household now held.
        if (result.change !== "same") {
          this.lastQueueLength = this.store.getSnapshot().queueLength;
          this.announceHouseholdChange();
        }
        return "continue";
      case "update-required":
        this.failures = 0;
        if (this.outcome !== "signed-out") this.outcome = "update-required";
        return "stop";
      case "server-problem":
        return this.fail("server-problem");
      case "too-many-operations": {
        // Lower the batch to what the server said and retry at once; keep it for the session.
        const limit = result.maxOperations;
        if (limit < 1 || limit >= sent || sent >= this.lastRefusedCount) {
          return this.fail("server-problem");
        }
        this.lastRefusedCount = sent;
        this.maxOperations = Math.min(this.maxOperations, limit);
        return "continue";
      }
      case "too-large": {
        // One operation cannot be split: the limit cannot go lower, so it is a server problem.
        if (sent <= 1 || sent >= this.lastRefusedCount) return this.fail("server-problem");
        this.lastRefusedCount = sent;
        this.maxBodyBytes = Math.min(this.maxBodyBytes, result.maxBodyBytes);
        return "continue";
      }
    }
  }

  /** POST one body. Never throws: every failure is "offline". */
  private async send(body: string): Promise<Classified> {
    const controller = new AbortController();
    this.controller = controller;
    const timer = this.env.setTimeout(() => controller.abort(), this.timing.timeoutMs);
    try {
      const res = await this.env.fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        credentials: "same-origin",
        cache: "no-store",
        // A captive portal's redirect is an error here, never followed into HTML.
        redirect: "error",
        signal: controller.signal,
      });
      const text = await res.text();
      return classifyResponse(res.status, res.headers.get("content-type"), text);
    } catch {
      return { kind: "offline" };
    } finally {
      this.env.clearTimeout(timer);
      if (this.controller === controller) this.controller = null;
    }
  }
}

/** Create an engine for a store. Call `start()` once the store is open. */
export function createSyncEngine(store: LocalStore, options?: SyncOptions): SyncEngine {
  return new SyncEngine(store, options);
}
