import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { ImportPlan } from "../../scripts/import/tasks-csv.ts";
import { planImport } from "../../scripts/import/tasks-csv.ts";
import { type ImportBatch, type ImportRows, splitIntoBatches } from "../../shared/export-format.ts";
import type { AddRow, ItemRow, PointerRow, PurchaseRow, StoreRow } from "../../shared/model.ts";
import type { SyncOk, SyncResponse, WireRow } from "../../shared/protocol.ts";
import { createKey } from "../../worker/connector-keys.ts";
import {
  type CallOptions,
  call,
  cookieHeader,
  LISTED,
  submitCode,
  syncRequest,
} from "./helpers.ts";

/** A fresh random admin token for this run: 48 hex characters (at least 32). */
export function randomAdminToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The token every test in a file uses; random per run, injected by overriding the binding. */
export const TOKEN = randomAdminToken();

/** An admin call as the tool makes it: POST, JSON body, bearer token, no Origin header. */
export function admin(
  path: string,
  body: unknown = {},
  opts: CallOptions & { token?: string } = {},
): Promise<Response> {
  // `token` is what the caller PRESENTS; the deployment's secret is always TOKEN (unless overridden).
  const { token = TOKEN, headers, env: extraEnv, ...rest } = opts;
  return call(`/api/admin${path}`, {
    body: opts.rawBody === undefined ? body : undefined,
    origin: null,
    env: { ADMIN_TOKEN: TOKEN, ...extraEnv },
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...rest,
  });
}

export async function adminJson<T = Record<string, unknown>>(
  path: string,
  body: unknown = {},
  expectedStatus = 200,
): Promise<T> {
  const res = await admin(path, body);
  expect(res.status, `${path}: ${res.status}`).toBe(expectedStatus);
  return (await res.json()) as T;
}

/**
 * Makes the address a member of a household the way a person does: the real sign-in, with a code from
 * the admin route (no email). The first-household step runs on the way, so on a fresh deployment the
 * listed address joins the first household. Returns the session cookie.
 */
export async function becomeMember(email = LISTED): Promise<string> {
  const { code } = await adminJson<{ code: string }>("/sign-in-code", { email });
  const res = await submitCode(email, code);
  expect(res.status, `sign-in of a new member: ${res.status}`).toBe(200);
  return cookieHeader(res);
}

/** `becomeMember` for any address, under the given Worker settings (for example an empty allow-list). */
export async function becomeMemberWith(
  email: string,
  settings: Record<string, string> = {},
): Promise<string> {
  const reply = await admin("/sign-in-code", { email }, { env: settings });
  expect(reply.status, `a sign-in code for a new member: ${reply.status}`).toBe(200);
  const { code } = (await reply.json()) as { code: string };
  const res = await submitCode(email, code, { env: settings });
  expect(res.status, `sign-in of a new member: ${res.status}`).toBe(200);
  return cookieHeader(res);
}

/**
 * A connector key for the existing member with this address, made as the member's own route does
 * (the operator can no longer make one): returns the key text. The member must have signed in.
 */
export async function memberKey(email = LISTED): Promise<string> {
  const user = await env.DB.prepare('SELECT "id" FROM "user" WHERE lower("email") = ?1')
    .bind(email.trim().toLowerCase())
    .first<{ id: string }>();
  if (user === null) throw new Error("no such user");
  const made = await createKey(env.DB, user.id);
  if (made === null) throw new Error("that user is not a member");
  return made.key;
}

/** Plans the sample CSV text. */
export async function planSample(text: string, timeZone = "America/Denver"): Promise<ImportPlan> {
  const result = await planImport(text, { timeZone });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** The batches for rows, in the order they must be sent (throws when a row cannot be sent). */
export function batchesOf(rows: Partial<ImportRows>): ImportBatch[] {
  const split = splitIntoBatches(rows);
  if (!split.ok) throw new Error(split.error);
  return split.value;
}

/** Sends begin, every batch and finish for rows through the real routes. Returns the new epoch. */
export async function sendImport(
  rows: Partial<ImportRows>,
  options: { wipe?: boolean } = {},
): Promise<string> {
  const begin = options.wipe ? { wipe: true } : {};
  for (let calls = 0; calls < 1000; calls++) {
    const answer = await adminJson<{ more?: boolean }>("/import/begin", begin);
    if (!answer.more) break;
  }
  for (const batch of batchesOf(rows)) await adminJson("/import/batch", batch);
  return (await adminJson<{ epoch: string }>("/import/finish")).epoch;
}

export interface AllRows {
  items: ItemRow[];
  pointers: PointerRow[];
  adds: AddRow[];
  purchases: PurchaseRow[];
  stores: StoreRow[];
}

/** Pages the export route to the end. Returns the rows and the state seen on the last page. */
export async function exportRows(): Promise<AllRows & { epoch: string; sequence: number }> {
  const rows: AllRows = { items: [], pointers: [], adds: [], purchases: [], stores: [] };
  let cursor: unknown = { table: "items", after: "" };
  let last = { epoch: "", sequence: 0 };
  for (let pages = 0; pages < 1000; pages++) {
    const page = await adminJson<{
      table: keyof AllRows;
      rows: unknown[];
      next: unknown;
      epoch: string;
      sequence: number;
    }>("/export", { cursor });
    (rows[page.table] as unknown[]).push(...page.rows);
    last = { epoch: page.epoch, sequence: page.sequence };
    if (page.next === null) break;
    cursor = page.next;
  }
  return { ...rows, ...last };
}

/** The data check, run to the end: total violations by kind. */
export async function runCheck(): Promise<Record<string, number>> {
  const totals: Record<string, number> = {};
  let cursor: unknown = { phase: "items", after: "" };
  for (let pages = 0; pages < 1000; pages++) {
    const page = await adminJson<{ counts: Record<string, number>; next: unknown }>("/check", {
      cursor,
    });
    for (const [kind, n] of Object.entries(page.counts)) totals[kind] = (totals[kind] ?? 0) + n;
    if (page.next === null) break;
    cursor = page.next;
  }
  return totals;
}

/** The data check, run to the end: the row IDs flagged for each kind (sorted). */
export async function runCheckIds(): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  let cursor: unknown = { phase: "items", after: "" };
  for (let pages = 0; pages < 1000; pages++) {
    const page = await adminJson<{ ids: Record<string, string[]>; next: unknown }>("/check", {
      cursor,
    });
    for (const [kind, ids] of Object.entries(page.ids)) {
      found[kind] = [...(found[kind] ?? []), ...ids].sort();
    }
    if (page.next === null) break;
    cursor = page.next;
  }
  return found;
}

/** What a phone holds after pulling everything through /api/sync. */
export async function pullEverything(cookie: string): Promise<{
  epoch: string;
  rows: WireRow[];
}> {
  const post = async (epoch: string, cursor: number): Promise<SyncResponse> => {
    const res = await call("/api/sync", {
      cookie,
      body: syncRequest(epoch, { deviceId: "fresh-phone", cursor, pageSize: 500 }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as SyncResponse;
  };
  const first = await post("", 0);
  if (first.kind !== "epoch-changed") throw new Error(`expected epoch-changed, got ${first.kind}`);
  const rows: WireRow[] = [];
  let cursor = 0;
  for (let pages = 0; pages < 1000; pages++) {
    const page = await post(first.epoch, cursor);
    if (page.kind !== "ok") throw new Error(`expected ok, got ${page.kind}`);
    rows.push(...(page as SyncOk).rows);
    cursor = (page as SyncOk).cursor;
    if (!(page as SyncOk).more) break;
  }
  return { epoch: first.epoch, rows };
}

/** Raw reads and writes inside the deployment's household object. */
export function inHousehold<R>(
  stub: DurableObjectStub<import("../../worker/household.ts").Household>,
  fn: (sql: SqlStorage) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(stub, (_instance, state) => fn(state.storage.sql));
}

export const tableCount = (
  stub: DurableObjectStub<import("../../worker/household.ts").Household>,
  table: string,
) =>
  inHousehold(stub, (sql) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n);

export { env };
