// The app's session: what the person is looking at before the list (loading, sign-in, an error),
// and the two flows that cross the network and the database: start-up and sign-out. No React here,
// so the ORDER of steps is tested directly.
//
// Start-up: open the store, deal with a pending sign-out FIRST, ask the server whether the session
// is valid (and which household it belongs to: the phone binds to it, or starts over if its data
// came from another one), then start syncing. Sign-out: stop syncing, tell other tabs, end the session on the
// server, delete local data, clear run-time caches.

import type { AuthClient } from "./auth/client.ts";
import { account, type KeyValue, pendingSignOut } from "./auth/pending.ts";
import type { StoreError } from "./data/db.ts";
import type { LocalStore } from "./data/store.ts";
import type { ChannelLike, SyncEngine } from "./data/sync.ts";

export type SessionPhase =
  /** Opening the store and checking the session. */
  | { kind: "starting" }
  | { kind: "store-error"; error: StoreError }
  /** A sign-out that could not reach the server is being finished. Nothing else runs until done. */
  | { kind: "finishing-sign-out"; offline: boolean }
  | { kind: "signing-out" }
  | {
      kind: "sign-in";
      /** First use on this phone with no connection. */
      needsConnection: boolean;
      /** Local data is present, so the person may go back to the list without signing in. */
      canCancel: boolean;
    }
  | { kind: "ready" };

export interface SessionSnapshot {
  phase: SessionPhase;
  /** The signed-in address, when known. */
  email: string | null;
}

export interface SessionDeps {
  store: LocalStore;
  engine: SyncEngine;
  auth: AuthClient;
  storage: KeyValue;
  createChannel(name: string): ChannelLike | null;
  clearRuntimeCaches(): Promise<void>;
  requestPersistence(): Promise<boolean>;
  isOnline(): boolean;
  /** Calls back when the app returns to the foreground or the network returns. */
  onWake(callback: () => void): () => void;
  /** Whether the page is in the foreground. Default: true. */
  isVisible?(): boolean;
  /** Identifies this tab on the channel. */
  tabId?: string;
}

const CHANNEL_NAME = "provisions-session";

export class SessionController {
  private readonly deps: SessionDeps;
  private readonly tabId: string;
  private snapshot: SessionSnapshot = { phase: { kind: "starting" }, email: null };
  private readonly listeners = new Set<() => void>();
  private channel: ChannelLike | null = null;
  private unwake: (() => void) | null = null;
  private started = false;
  private finishing: Promise<void> | null = null;
  private signingOut = false;
  /** The pending sign-out has already deleted the local database (not repeated on a retry). */
  private clearedForSignOut = false;
  /** A reopen of the store after the browser closed it is under way. */
  private reopening = false;

  constructor(deps: SessionDeps) {
    this.deps = deps;
    this.tabId = deps.tabId ?? crypto.randomUUID();
    // Whatever changes this tab's household (the session answer here, or the server's answer in the
    // engine), the other tabs are told on the channel every tab listens on, running engine or not.
    (deps.engine as Partial<SyncEngine>).onHouseholdChange?.(() => {
      try {
        this.channel?.postMessage({ type: "household-changed", from: this.tabId });
      } catch {
        // other tabs then find out at their next request or disk read
      }
    });
  }

  // ---------------------------------------------------------------- observation

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SessionSnapshot => this.snapshot;

  get engine(): SyncEngine {
    return this.deps.engine;
  }

  get store(): LocalStore {
    return this.deps.store;
  }

  private set(patch: Partial<SessionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private setPhase(phase: SessionPhase): void {
    this.set({ phase });
  }

  // ---------------------------------------------------------------- start-up

  /** Run once at launch. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.listenForOtherTabs();
    this.unwake = this.deps.onWake(() => {
      void this.retryPendingSignOut();
      void this.reopenAfterClose();
    });
    await this.bootstrap();
  }

  private async bootstrap(): Promise<void> {
    const { store, auth, storage } = this.deps;
    this.setPhase({ kind: "starting" });
    await store.open();

    // 1. A sign-out that never reached the server comes before everything else: no session check,
    //    no sync, until the server has ended the session.
    if (pendingSignOut.isSet(storage)) {
      await this.finishPendingSignOut();
      return;
    }

    const snap = store.getSnapshot();
    if (snap.phase === "error" && snap.error !== null) {
      this.setPhase({ kind: "store-error", error: snap.error });
      return;
    }

    const remembered = account.get(storage);

    // 2. A list that is already on the phone is shown at once, and syncing starts: the session
    //    check only learns the address, in the background. An expired session shows itself as the
    //    engine's own "Sign in to sync" (its first round gets the JSON 401).
    if (snap.initialised) {
      this.set({ email: remembered });
      this.enterReady();
      void this.learnAccount();
      return;
    }

    // 3. A phone with nothing yet waits for the answer. (Skipped while it knows it is offline.)
    const result = this.deps.isOnline() ? await auth.session() : ({ kind: "offline" } as const);
    switch (result.kind) {
      case "signed-in":
        account.set(storage, result.email);
        this.set({ email: result.email });
        await this.adoptHousehold(result.householdId);
        this.enterReady();
        return;
      case "signed-out":
        // Revoked or expired: local data and the queue are kept. Signing in again resumes them.
        this.set({ email: remembered });
        this.setPhase({
          kind: "sign-in",
          needsConnection: false,
          canCancel: false,
        });
        return;
      case "offline":
        // Signed in on this phone before, but the first full pull never finished (a slow first
        // sync, then no connection): show what the phone has. Anything added meanwhile is waiting
        // here, and a sign-in form would hide it. The engine sorts the session out once online.
        if (remembered !== null) {
          this.set({ email: remembered });
          this.enterReady();
          return;
        }
        this.setPhase({ kind: "sign-in", needsConnection: true, canCancel: false });
        return;
    }
  }

  /** Ask who is signed in while the list is already showing. Changes nothing but the address. */
  private async learnAccount(): Promise<void> {
    const { auth, storage } = this.deps;
    if (!this.deps.isOnline()) return;
    const result = await auth.session();
    if (result.kind !== "signed-in" || this.snapshot.phase.kind !== "ready") return;
    account.set(storage, result.email);
    this.set({ email: result.email });
    // The same answer names the household. For a phone that is bound to it already (every phone
    // until a second household exists) this changes nothing.
    await this.adoptHousehold(result.householdId);
  }

  /**
   * Bind the phone to the household the session belongs to, or start it over when its data came
   * from another one. A failure here is not the person's problem: the server refuses a request that
   * names the wrong household, and its answer does the same job at the first sync.
   */
  private async adoptHousehold(householdId: string | null): Promise<void> {
    if (householdId === null) return;
    try {
      await this.deps.engine.learnHousehold(householdId);
    } catch {
      // the store is in an error state: the screens already say so
    }
  }

  /** Try again after a store error. Nothing was deleted by the error. */
  async retryOpen(): Promise<void> {
    await this.bootstrap();
  }

  /**
   * The browser can close the storage connection while the app is in the background. Coming back
   * is the chance to reopen it, so the person is not left on the storage problem screen: the same
   * path as "Try again", once per wake, never while an attempt is still running. Only for what a
   * reopen cures: a closed connection, or a failed write whose re-read also failed. Not a newer
   * database, and not a store that was closed on purpose by a sign-out.
   */
  private async reopenAfterClose(): Promise<void> {
    if (this.reopening || this.signingOut || this.finishing !== null) return;
    if (this.snapshot.phase.kind !== "ready") return;
    if (this.deps.isVisible?.() === false) return;
    const error = this.deps.store.getSnapshot().error;
    if (error === null) return;
    const curable =
      error.code === "closed" || (error.code === "commit-failed" && error.reloadFailed);
    if (!curable) return;
    this.reopening = true;
    try {
      await this.retryOpen();
    } finally {
      this.reopening = false;
    }
  }

  private enterReady(): void {
    this.deps.engine.start();
    this.setPhase({ kind: "ready" });
  }

  // ---------------------------------------------------------------- sign-in

  /** The sign-in form succeeded. */
  async signedIn(email: string): Promise<void> {
    const { store, storage } = this.deps;
    account.set(storage, email);
    // A sign-out that never reached the server was about the session this sign-in has replaced:
    // finishing it at the next launch would end the NEW session and delete its unsent changes.
    pendingSignOut.clear(storage);
    this.clearedForSignOut = false;
    this.set({ email });
    // After a sign-out, or another tab's, the database is closed: open it again.
    if (store.getSnapshot().phase === "error") await store.open();
    const snap = store.getSnapshot();
    if (snap.phase === "error" && snap.error !== null) {
      this.setPhase({ kind: "store-error", error: snap.error });
      return;
    }
    void this.deps.requestPersistence();
    // A sign-in may be as a member of another household than the one the data on this phone came
    // from. Ask first, so that list is never shown as the new person's.
    if (this.deps.isOnline()) {
      const result = await this.deps.auth.session();
      if (result.kind === "signed-in") await this.adoptHousehold(result.householdId);
    }
    this.deps.engine.start();
    this.setPhase({ kind: "ready" });
    void this.deps.engine.resume();
  }

  /** "Sign in to sync" from the list: show the form, keeping local data. */
  showSignIn(): void {
    this.setPhase({ kind: "sign-in", needsConnection: false, canCancel: true });
  }

  /**
   * A request outside sync (Settings, Household) got our own JSON 401. The engine is put in the same
   * "signed-out" state a sync round's 401 leaves it in, and the sign-in form is shown exactly as
   * "Sign in to sync" shows it: local data and the queue are kept, and signing in again resumes them.
   */
  sessionExpired(): void {
    this.deps.engine.noteSignedOut();
    if (this.snapshot.phase.kind === "ready") this.showSignIn();
  }

  /** Leave the sign-in form and go back to the list (local data present). */
  cancelSignIn(): void {
    if (this.snapshot.phase.kind === "sign-in" && this.snapshot.phase.canCancel) {
      // Start syncing if nothing has yet (idempotent): its first round learns whether the session
      // is valid, and an expired one shows the "Sign in to sync" banner.
      this.deps.engine.start();
      this.setPhase({ kind: "ready" });
    }
  }

  // ---------------------------------------------------------------- sign-out

  /** The order matters: stop, tell other tabs, end the session, delete local data, clear caches. */
  async signOut(): Promise<void> {
    if (this.signingOut) return;
    this.signingOut = true;
    const { engine, auth, storage } = this.deps;
    try {
      this.setPhase({ kind: "signing-out" });
      await engine.stop();
      this.channel?.postMessage({ type: "signed-out", from: this.tabId });
      // Recorded BEFORE the request: if the app is closed mid-way, the next launch finishes the job.
      pendingSignOut.set(storage);
      const result = await auth.signOut();
      // A delete that fails or is blocked must not leave the screen on "Signing out": the flag
      // stays, and Retry (or coming back to the app) finishes the job.
      const cleared = await this.clearStore();
      const finished = result === "done" && cleared;
      if (finished) pendingSignOut.clear(storage);
      await this.deps.clearRuntimeCaches();
      account.clear(storage);
      this.set({ email: null });
      if (finished) this.setPhase({ kind: "sign-in", needsConnection: false, canCancel: false });
      else this.setPhase({ kind: "finishing-sign-out", offline: true });
    } finally {
      this.signingOut = false;
    }
  }

  /** Delete the local database. False when that failed (memory is cleared either way). */
  private async clearStore(): Promise<boolean> {
    try {
      await this.deps.store.destroy();
      return true;
    } catch {
      return false;
    }
  }

  private finishPendingSignOut(): Promise<void> {
    if (this.finishing !== null) return this.finishing;
    this.finishing = (async () => {
      const { store, auth, storage } = this.deps;
      this.setPhase({ kind: "finishing-sign-out", offline: false });
      // The previous person's data goes first, whatever the network says: the screen tells them
      // this phone's copy is already cleared, and that has to be true. Not repeated on a retry.
      let cleared = this.clearedForSignOut || (await this.clearStore());
      this.clearedForSignOut = cleared;
      const result = await auth.signOut();
      if (result === "done") {
        // Opening the store at launch recreated an empty database; leave nothing behind (a store
        // that is still closed from the delete above has nothing to remove).
        if (store.getSnapshot().phase !== "error") cleared = await this.clearStore();
        if (cleared) {
          pendingSignOut.clear(storage);
          await this.deps.clearRuntimeCaches();
          account.clear(storage);
          this.set({ email: null });
          this.setPhase({ kind: "sign-in", needsConnection: false, canCancel: false });
          return;
        }
        this.clearedForSignOut = false;
      }
      this.setPhase({ kind: "finishing-sign-out", offline: true });
    })().finally(() => {
      this.finishing = null;
    });
    return this.finishing;
  }

  /** Called on foreground and online events, and by the Retry button. */
  async retryPendingSignOut(): Promise<void> {
    if (this.snapshot.phase.kind !== "finishing-sign-out" || this.signingOut) return;
    await this.finishPendingSignOut();
  }

  // ---------------------------------------------------------------- other tabs

  private listenForOtherTabs(): void {
    this.channel = this.deps.createChannel(CHANNEL_NAME);
    if (this.channel === null) return;
    this.channel.onmessage = (event) => {
      const data = event.data as { type?: unknown; from?: unknown } | null;
      if (data?.type === "household-changed" && data.from !== this.tabId) {
        // A running engine heard it on its own channel and restarts; one that is not running still
        // reads the disk, so the old household's rows do not stay in memory.
        const engine = this.deps.engine as Partial<SyncEngine>;
        if (engine.isRunning !== true) void engine.reloadAfterHouseholdChange?.();
        return;
      }
      if (data?.type !== "signed-out" || data.from === this.tabId) return;
      // The other tab ends the session and deletes the data. This one only lets go: no destroy().
      void this.otherTabSignedOut();
    };
  }

  private async otherTabSignedOut(): Promise<void> {
    if (this.signingOut) return;
    this.setPhase({ kind: "signing-out" });
    await this.deps.engine.stop();
    this.set({ email: null });
    this.setPhase({ kind: "sign-in", needsConnection: false, canCancel: false });
  }

  dispose(): void {
    this.unwake?.();
    if (this.channel !== null) {
      this.channel.onmessage = null;
      this.channel.close();
      this.channel = null;
    }
  }
}
