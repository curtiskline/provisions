// "init" makes a fresh deployment ready with an empty list, only by an admin's say-so, and a list
// set up that way and still holding no rows takes a plain import afterwards.

import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SyncOk } from "../../shared/protocol.ts";
import SAMPLE from "../fixtures/sample-history.csv?raw";
import { op } from "../shared/op-helpers.ts";
import {
  admin,
  adminJson,
  batchesOf,
  exportRows,
  planSample,
  sendImport,
  TOKEN,
} from "./admin-helpers.ts";
import { call, resetHousehold, syncRequest, theHousehold } from "./helpers.ts";

resetHousehold();
void env;

const NOW = Date.now();
type Status = { state: string; epoch: string; sequence: number; hasData: boolean; wiping: boolean };
const statusNow = () => adminJson<Status>("/status");

describe("init", () => {
  test("a fresh object becomes ready under a new epoch, with no rows", async () => {
    const before = await statusNow();
    expect(before).toMatchObject({ state: "empty", hasData: false });
    expect(await adminJson("/init")).toEqual({ state: "ready", created: true });
    const after = await statusNow();
    expect(after).toMatchObject({ state: "ready", hasData: false, wiping: false });
    expect(after.epoch).toMatch(/^[0-9a-f-]{36}$/);
    expect(after.epoch).not.toBe(before.epoch);
    expect(after.sequence).toBe(before.sequence);
  });

  test("before init a sync answers server problem, and a sync never makes the object ready", async () => {
    const stub = theHousehold();
    expect(await stub.sync(syncRequest(""), NOW, 10)).toEqual({
      kind: "server-problem",
      reason: "empty",
    });
    expect(await stub.sync(syncRequest(""), NOW, 10)).toEqual({
      kind: "server-problem",
      reason: "empty",
    });
    expect((await statusNow()).state).toBe("empty");
  });

  test("after init a phone is told the epoch, then syncs", async () => {
    await adminJson("/init");
    const stub = theHousehold();
    const { epoch } = await statusNow();
    expect(await stub.sync(syncRequest(""), NOW, 10)).toEqual({ kind: "epoch-changed", epoch });
    expect((await stub.sync(syncRequest(epoch), NOW, 10)).kind).toBe("ok");
  });

  test("on a ready object it changes nothing: same epoch, same answer every time", async () => {
    await adminJson("/init");
    const first = await statusNow();
    expect(await adminJson("/init")).toEqual({ state: "ready", created: false });
    expect(await adminJson("/init")).toEqual({ state: "ready", created: false });
    expect(await statusNow()).toEqual(first);
  });

  test("on a ready object holding rows it still says it is set up and changes nothing", async () => {
    const plan = await planSample(SAMPLE);
    await sendImport({ items: plan.items });
    const before = await statusNow();
    expect(await adminJson("/init")).toEqual({ state: "ready", created: false });
    expect(await statusNow()).toEqual(before);
  });

  test("while importing it is refused, and the import is left as it was", async () => {
    await adminJson("/import/begin");
    const before = await statusNow();
    const res = await admin("/init");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "importing" });
    expect(await statusNow()).toEqual(before);
  });

  test("on an empty object that holds rows it is refused", async () => {
    const plan = await planSample(SAMPLE);
    await adminJson("/import/begin");
    for (const batch of batchesOf({ items: plan.items })) await adminJson("/import/batch", batch);
    // The object is empty again with its rows still there (a hand-edited or damaged state).
    const { runInDurableObject } = await import("cloudflare:test");
    await runInDurableObject(theHousehold(), (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET state = 'empty'");
    });
    const res = await admin("/init");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "has_data" });
    expect((await statusNow()).state).toBe("empty");
  });

  test("while a wipe is unfinished it is refused", async () => {
    const { runInDurableObject } = await import("cloudflare:test");
    await runInDurableObject(theHousehold(), (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET wiping = 1");
    });
    const res = await admin("/init");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "wipe_incomplete" });
    expect((await statusNow()).state).toBe("empty");
  });

  test("the admin wall holds: no token, a wrong token and an unset secret never reach it", async () => {
    const none = await admin("/init", {}, { headers: { authorization: "" } });
    expect(none.status).toBe(401);
    const wrong = await admin("/init", {}, { token: `${"0".repeat(48)}` });
    expect(wrong.status).toBe(401);
    const unset = await admin("/init", {}, { env: { ADMIN_TOKEN: undefined } });
    expect(unset.status).toBe(404);
    const get = await call("/api/admin/init", {
      method: "GET",
      origin: null,
      env: { ADMIN_TOKEN: TOKEN },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(get.status).toBe(404);
    expect((await statusNow()).state).toBe("empty");
  });
});

describe("importing after init", () => {
  test("a plain import works on a set-up list with no rows, and the list then holds them", async () => {
    await adminJson("/init");
    const plan = await planSample(SAMPLE);
    const epoch = await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    const status = await statusNow();
    expect(status).toMatchObject({ state: "ready", hasData: true, epoch });
    expect((await exportRows()).items).toHaveLength(plan.items.length);
  });

  test("a plain import is still refused when the list holds rows", async () => {
    await adminJson("/init");
    const plan = await planSample(SAMPLE);
    await sendImport({ items: plan.items });
    const res = await admin("/import/begin");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "has_data" });
  });

  test("a list that took a phone's adds holds rows, so a plain import is refused", async () => {
    await adminJson("/init");
    const stub = theHousehold();
    const { epoch } = await statusNow();
    const add = op.addTyped("device-a", NOW, "a1", "item-milk", "Milk");
    const reply = await stub.sync(syncRequest(epoch, { operations: [add] }), NOW, 10);
    expect(reply.kind).toBe("ok");
    const res = await admin("/import/begin");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "has_data" });
  });

  test("a restore (begin with wipe) also works on a set-up empty list", async () => {
    await adminJson("/init");
    const plan = await planSample(SAMPLE);
    const epoch = await sendImport({ items: plan.items }, { wipe: true });
    expect(await statusNow()).toMatchObject({ state: "ready", hasData: true, epoch });
  });

  test("a phone that synced the empty list and queued an add keeps it, drops the old epoch, pulls the imported rows and delivers the add", async () => {
    await adminJson("/init");
    const stub = theHousehold();
    const empty = (await statusNow()).epoch;
    const synced = await stub.sync(syncRequest(empty), NOW, 10);
    expect(synced).toMatchObject({ kind: "ok", rows: [] });

    const plan = await planSample(SAMPLE);
    await adminJson("/import/begin");
    // While the import runs the phone is told so and nothing of its is applied.
    const queued = op.addTyped("device-a", NOW, "a-new", "item-new", "Oat milk");
    expect(await stub.sync(syncRequest(empty, { operations: [queued] }), NOW, 10)).toEqual({
      kind: "server-problem",
      reason: "importing",
    });
    for (const batch of batchesOf({
      items: plan.items,
      purchases: plan.purchases,
      ops: plan.ops,
    })) {
      await adminJson("/import/batch", batch);
    }
    const { epoch } = await adminJson<{ epoch: string }>("/import/finish");
    expect(epoch).not.toBe(empty);

    // Its old epoch is refused with the new one, and the operation is not applied under the old one.
    const told = await stub.sync(syncRequest(empty, { operations: [queued] }), NOW, 10);
    expect(told).toEqual({ kind: "epoch-changed", epoch });
    // From the start under the new epoch, the same operation goes through and the rows arrive.
    const pulled = (await stub.sync(
      syncRequest(epoch, { operations: [queued], cursor: 0, pageSize: 500 }),
      NOW,
      10,
    )) as SyncOk;
    expect(pulled.kind).toBe("ok");
    expect(pulled.outcomes.map((o) => [o.opId, o.status])).toEqual([[queued.id, "applied"]]);
    const names = pulled.rows.flatMap((w) => (w.table === "item" ? [w.row.name] : []));
    expect(names).toContain("Oat milk");
    expect(pulled.rows.length).toBeGreaterThan(plan.items.length);
  });
});

describe("logging", () => {
  const lines: string[] = [];
  const spies: ReturnType<typeof vi.spyOn>[] = [];
  beforeEach(() => {
    lines.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        }),
      );
    }
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("init logs one line with the action and a count, never a token or an epoch", async () => {
    await adminJson("/init");
    const { epoch } = await statusNow();
    await adminJson("/init");
    const entries = lines.map((l) => JSON.parse(l));
    expect(entries).toEqual([
      { event: "admin", action: "init", household: "household", created: 1 },
      { event: "admin", action: "init", household: "household", created: 0 },
    ]);
    expect(lines.join("\n")).not.toContain(epoch);
  });
});
