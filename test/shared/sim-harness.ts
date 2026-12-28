// The simulation: one in-memory server and two in-memory phones, each phone with
// its own clock (skewed from the server's) and its own queue. A schedule is just
// calls on these objects: local actions, sync attempts with drops, duplicates and
// delays, and small page sizes. Everything crosses between phone and server as
// JSON, so anything that is not plain JSON fails here.

import {
  buildRequest,
  buildView,
  type ClientState,
  type MergeResult,
  mergeResponse,
  type View,
} from "../../shared/client-merge.ts";
import { type ClockState, issueStamp } from "../../shared/clock.ts";
import { cleanName, resolveId } from "../../shared/items.ts";
import { MAX_OPERATIONS_PER_REQUEST } from "../../shared/limits.ts";
import type { AddRow, ItemRow, PointerRow, StoreRow } from "../../shared/model.ts";
import { matchKey } from "../../shared/normalize.ts";
import type { Op, OpBase } from "../../shared/ops.ts";
import { PROTOCOL_VERSION, type SyncRequest, type SyncResponse } from "../../shared/protocol.ts";
import { applySync } from "../../shared/server-apply.ts";
import { standingChecks, status } from "../../shared/status.ts";
import { itemInvariantViolations } from "./item-invariants.ts";
import { MemoryClientState } from "./memory-client-state.ts";
import { MemoryServerStore } from "./memory-server-store.ts";

export const START = 1_800_000_000_000;
export const MINUTE = 60_000;

type WithoutBase<T> = T extends unknown ? Omit<T, keyof OpBase> : never;
export type OpFields = WithoutBase<Op>;

function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface SendOptions {
  /** Rows wanted per page. */
  pageSize?: number;
  /** The request never reaches the server. */
  dropRequest?: boolean;
  /** The server applies the request, but the answer is lost. */
  dropResponse?: boolean;
  /** The request is delivered twice; the phone sees one answer. */
  duplicate?: boolean;
  /** Push no operations (a pull only). */
  pullOnly?: boolean;
}

/** One request in flight: what was sent, and the answer if it was not lost. */
export interface Flight {
  request: SyncRequest;
  response: SyncResponse | undefined;
  /** The server's highest sequence when it answered. */
  head: number;
}

export interface Rows {
  adds: AddRow[];
  items: ItemRow[];
  pointers: PointerRow[];
  stores: StoreRow[];
}

export interface Line {
  itemId: string;
  open: AddRow[];
  checked: AddRow[];
  removed: AddRow[];
}

/** The line for the item shown under `name` in some rows, or undefined when no item has that name. */
export function lineIn(rows: Rows, name: string): Line | undefined {
  const item = rows.items.find((row) => row.name === name);
  if (item === undefined) return undefined;
  const pointers = new Map(rows.pointers.map((p) => [p.id, p.target]));
  const line: Line = { itemId: item.id, open: [], checked: [], removed: [] };
  for (const add of rows.adds) {
    if (resolveId(add.itemId, (id) => pointers.get(id)) !== item.id) continue;
    const state = status(add);
    (state === "open" ? line.open : state === "checked" ? line.checked : line.removed).push(add);
  }
  return line;
}

export class Phone {
  readonly id: string;
  readonly state = new MemoryClientState();
  /** Lowered by a "too-many-operations" answer, as the sync engine will. */
  maxOperations = MAX_OPERATIONS_PER_REQUEST;
  /** Every operation this phone made, in order. */
  readonly made: Op[] = [];
  /** The server head at the last complete pull this phone merged. */
  caughtUpTo = 0;
  private sim: Sim;
  private skew: number;
  private counter = 0;

  constructor(sim: Sim, id: string, skew: number) {
    this.sim = sim;
    this.id = id;
    this.skew = skew;
  }

  localNow(): number {
    return this.sim.wall + this.skew;
  }

  private localDate(): string {
    return new Date(this.localNow()).toISOString().slice(0, 10);
  }

  /** Make an operation as the app would (new ID, next stamp, device time) and queue it. */
  queueOp(fields: OpFields): Op {
    this.counter += 1;
    const issued = issueStamp(this.state.getClock(), this.localNow(), this.id);
    this.state.setClock(issued.state);
    const op = {
      id: `${this.id}-op-${this.counter}`,
      deviceId: this.id,
      stamp: issued.stamp,
      deviceTime: this.localNow(),
      protocol: PROTOCOL_VERSION,
      ...fields,
    } as Op;
    this.made.push(op);
    this.state.enqueue(op);
    return op;
  }

  /** Queue an operation made elsewhere (a fixed script). */
  queueExisting(op: Op): void {
    this.made.push(op);
    this.state.enqueue(op);
  }

  clock(): ClockState {
    return this.state.getClock();
  }

  // What the phone shows.

  view(): View {
    return buildView(this.state);
  }

  viewRows(): Rows {
    const view = this.view();
    const { adds, items, pointers } = view.input();
    return { adds, items, pointers, stores: view.store.listStores() };
  }

  line(name: string): Line | undefined {
    return lineIn(this.viewRows(), name);
  }

  itemIdNamed(name: string): string {
    const found = this.viewRows().items.find((item) => item.name === name);
    if (found === undefined) throw new Error(`${this.id} sees no item named ${name}`);
    return found.id;
  }

  /** Names of the items this phone shows, sorted. */
  names(): string[] {
    return this.viewRows()
      .items.map((item) => item.name)
      .sort();
  }

  // Local actions, each made from what this phone's view shows.

  /** Typed text: an existing item by key, else a new item under a proposed ID. */
  addText(text: string, extra: { note?: string; urgent?: boolean; storeId?: string } = {}): Op {
    const name = cleanName(text);
    const owner = this.view().store.getKeyOwner(matchKey(name));
    const base = {
      type: "add" as const,
      addId: `add-${this.id}-${this.counter + 1}`,
      note: extra.note ?? "",
      urgent: extra.urgent ?? false,
      ...(extra.storeId === undefined ? {} : { storeId: extra.storeId }),
    };
    return this.queueOp(
      owner === undefined
        ? { ...base, itemId: `item-${this.id}-${this.counter + 1}`, name }
        : { ...base, itemId: owner },
    );
  }

  /** A tap on a known item. */
  addItem(name: string, extra: { note?: string; urgent?: boolean } = {}): Op {
    return this.queueOp({
      type: "add",
      addId: `add-${this.id}-${this.counter + 1}`,
      itemId: this.itemIdNamed(name),
      note: extra.note ?? "",
      urgent: extra.urgent ?? false,
    });
  }

  private need(name: string): Line {
    const line = this.line(name);
    if (line === undefined) throw new Error(`${this.id} has no line ${name}`);
    return line;
  }

  check(name: string): Op {
    const open = this.need(name).open;
    return this.queueOp({ type: "check", addIds: open.map((a) => a.id), date: this.localDate() });
  }

  uncheck(name: string): Op {
    const checked = this.need(name).checked;
    return this.queueOp({
      type: "uncheck",
      targets: checked.map((a) => ({ addId: a.id, checks: standingChecks(a).map((c) => c.id) })),
    });
  }

  remove(name: string): Op {
    return this.queueOp({ type: "remove", addIds: this.need(name).open.map((a) => a.id) });
  }

  edit(name: string, fields: { note?: string; urgent?: boolean }): Op {
    return this.queueOp({ type: "edit", addIds: this.need(name).open.map((a) => a.id), ...fields });
  }

  rename(name: string, to: string): Op {
    return this.queueOp({ type: "rename", itemId: this.itemIdNamed(name), name: to });
  }

  combine(source: string, target: string): Op {
    return this.queueOp({
      type: "combine",
      sourceId: this.itemIdNamed(source),
      targetId: this.itemIdNamed(target),
    });
  }

  dontSuggest(name: string, value: boolean): Op {
    return this.queueOp({ type: "dont-suggest", itemId: this.itemIdNamed(name), value });
  }

  /** Move an item to a store (any plain ID: it need not exist). */
  setStore(name: string, storeId: string): Op {
    return this.queueOp({ type: "set-store", itemId: this.itemIdNamed(name), storeId });
  }

  /** Propose a new store under a fresh ID, which is returned with the operation. */
  addStore(name: string): { op: Op; storeId: string } {
    const storeId = `store-${this.id}-${this.counter + 1}`;
    return { op: this.queueOp({ type: "store-add", storeId, name }), storeId };
  }

  renameStore(storeId: string, name: string): Op {
    return this.queueOp({ type: "store-rename", storeId, name });
  }

  removeStore(storeId: string): Op {
    return this.queueOp({ type: "store-remove", storeId });
  }

  /** The stores this phone's view shows (the rows it holds with the queue replayed). */
  stores(): StoreRow[] {
    return this.viewRows().stores;
  }

  // Syncing.

  /** Build a request and hand it to the server now; the answer waits in the flight until `receive`. */
  send(options: SendOptions = {}): Flight {
    const request = json(
      buildRequest(this.state as ClientState, {
        deviceId: this.id,
        ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
        maxOperations: options.pullOnly ? 0 : this.maxOperations,
      }),
    );
    if (options.dropRequest) return { request, response: undefined, head: this.sim.server.head() };
    let response = this.sim.deliver(request);
    if (options.duplicate) this.sim.deliver(request);
    const head = this.sim.server.head();
    if (options.dropResponse) response = undefined as unknown as SyncResponse;
    return { request, response, head };
  }

  /** The phone hears an answer (any number of times, in any order). */
  receive(flight: Flight): MergeResult | undefined {
    if (flight.response === undefined) return undefined;
    const result = mergeResponse(this.state, json(flight.response));
    if (result.kind === "too-many-operations") this.maxOperations = result.maxOperations;
    if (result.kind === "ok" && !result.more) {
      this.caughtUpTo = Math.max(this.caughtUpTo, flight.head);
    }
    return result;
  }

  sync(options: SendOptions = {}): MergeResult | undefined {
    return this.receive(this.send(options));
  }

  /** Sync until the queue is empty and a pull reports no more rows. */
  syncToEnd(options: SendOptions = {}): void {
    for (let round = 0; round < 200; round++) {
      const result = this.sync({ ...options, pullOnly: false });
      if (result?.kind === "ok" && !result.more && this.state.getQueue().length === 0) return;
    }
    throw new Error(`${this.id} did not finish syncing`);
  }
}

export class Sim {
  wall = START;
  readonly server = new MemoryServerStore();
  readonly A: Phone;
  readonly B: Phone;
  /** Every request the server received, in order. */
  readonly delivered: SyncRequest[] = [];

  constructor(options: { skewA?: number; skewB?: number } = {}) {
    this.A = new Phone(this, "phone-a", options.skewA ?? 0);
    this.B = new Phone(this, "phone-b", options.skewB ?? 0);
    // Phones start out knowing the server's epoch; a phone that has never met the
    // server is covered by the epoch tests.
    for (const phone of [this.A, this.B]) phone.state.setEpoch(this.server.getEpoch());
  }

  advance(ms: number): void {
    this.wall += ms;
  }

  /** The server handles one request, as JSON in and out. */
  deliver(request: SyncRequest): SyncResponse {
    this.delivered.push(json(request));
    return json(applySync(this.server, json(request), { now: this.wall }));
  }

  /** Both phones sync to the end, over and over, until nothing is left to move. */
  settle(options: SendOptions = {}): void {
    for (let round = 0; round < 20; round++) {
      this.A.syncToEnd(options);
      this.B.syncToEnd(options);
      const server = JSON.stringify(this.server.snapshot());
      const quiet = [this.A, this.B].every(
        (phone) =>
          phone.state.getQueue().length === 0 && JSON.stringify(phone.state.snapshot()) === server,
      );
      if (quiet) return;
    }
    throw new Error("the simulation did not settle");
  }

  /** Server rows, for assertions. */
  serverRows(): Rows {
    const { adds, items, pointers, stores } = this.server.snapshot();
    return { adds, items, pointers, stores };
  }

  serverLine(name: string): Line | undefined {
    return lineIn(this.serverRows(), name);
  }
}

function sortedById<T extends { id: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function canonical(rows: Rows): string {
  return JSON.stringify({
    adds: sortedById(rows.adds),
    items: sortedById(rows.items),
    pointers: sortedById(rows.pointers),
    stores: sortedById(rows.stores),
  });
}

/**
 * Everything that must hold once the simulation is quiet and both phones have
 * synced to the end. Empty when it all does. `allowQuarantine` lists operation
 * IDs a test made invalid on purpose; `logCoversEveryOperation: false` is for a
 * run that wiped the server (the log goes with the data).
 */
export function quietProblems(
  sim: Sim,
  options: { allowQuarantine?: string[]; logCoversEveryOperation?: boolean } = {},
): string[] {
  const allowQuarantine = options.allowQuarantine ?? [];
  const problems: string[] = [];
  const server = sim.server.snapshot();
  const serverJson = JSON.stringify(server);
  for (const violation of itemInvariantViolations(server)) problems.push(`server: ${violation}`);
  for (const phone of [sim.A, sim.B]) {
    const held = phone.state.snapshot();
    if (JSON.stringify(held) !== serverJson)
      problems.push(`${phone.id}: rows differ from the server's`);
    for (const violation of itemInvariantViolations(held))
      problems.push(`${phone.id}: ${violation}`);
    if (phone.state.getQueue().length > 0) problems.push(`${phone.id}: queue not empty`);
    if (!phone.state.isInitialised()) problems.push(`${phone.id}: not initialised`);
    if (phone.state.getEpoch() !== sim.server.getEpoch()) problems.push(`${phone.id}: wrong epoch`);
    if (canonical(phone.viewRows()) !== canonical(server)) {
      problems.push(`${phone.id}: view differs from the server's rows`);
    }
  }
  const logged = sim.server.logEntries();
  const sequences = logged.map((entry) => entry.sequence);
  if (new Set(sequences).size !== sequences.length)
    problems.push("two log entries share a sequence");
  const byId = new Map(logged.map((entry) => [entry.opId, entry]));
  for (const phone of options.logCoversEveryOperation === false ? [] : [sim.A, sim.B]) {
    for (const made of phone.made) {
      const entry = byId.get(made.id);
      if (entry === undefined) problems.push(`${made.id} was never logged`);
      else if (entry.outcome.status === "quarantined" && !allowQuarantine.includes(made.id)) {
        problems.push(`${made.id} was quarantined: ${entry.outcome.code}`);
      }
    }
  }
  return problems;
}
