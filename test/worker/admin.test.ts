import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import TEMPLATE from "../../docs/import-template.csv?raw";
import { formatStamp } from "../../shared/clock.ts";
import { buildExportFile, MAX_BATCH_ROWS } from "../../shared/export-format.ts";
import type { AddRow, ItemRow, PointerRow } from "../../shared/model.ts";
import { gridView, listView, searchView, type ViewInput } from "../../shared/views.ts";
import { WIPE_ROWS_PER_CALL } from "../../worker/household-admin.ts";
import SAMPLE from "../fixtures/sample-history.csv?raw";
import { itemInvariantProblems } from "../shared/item-invariants.ts";
import type { Snapshot } from "../shared/memory-store.ts";
import { op } from "../shared/op-helpers.ts";
import {
  admin,
  adminJson,
  batchesOf,
  becomeMember,
  exportRows,
  inHousehold,
  planSample,
  pullEverything,
  randomAdminToken,
  runCheck,
  runCheckIds,
  sendImport,
  TOKEN,
  tableCount,
} from "./admin-helpers.ts";
import {
  CODE_PATTERN,
  call,
  installFakePlunk,
  LISTED,
  resetDatabase,
  resetHousehold,
  signIn,
  submitCode,
  syncRequest,
  theHousehold,
} from "./helpers.ts";

resetDatabase();
resetHousehold();
const plunk = installFakePlunk();

const ADMIN_PATHS = [
  "/status",
  "/init",
  "/import/begin",
  "/import/batch",
  "/import/finish",
  "/export",
  "/check",
  "/rekey",
  "/sessions/end",
  "/sign-in-code",
  "/connector-key/create",
  "/connector-key/list",
  "/connector-key/revoke",
];
const NOW = Date.now();

const statusNow = () =>
  adminJson<{ state: string; epoch: string; sequence: number; hasData: boolean }>("/status");

const stamp = (n = 1) => formatStamp(1_700_000_000_000 + n, 0, "device-x");

// ---- the wall ----------------------------------------------------------------------------------

describe("admin authentication", () => {
  test("the test token is random per run and long enough", () => {
    expect(TOKEN.length).toBeGreaterThanOrEqual(32);
    expect(randomAdminToken()).not.toBe(randomAdminToken());
    expect(env.ADMIN_TOKEN).not.toBe(TOKEN);
  });

  test("no Authorization header is a 401, for every admin path", async () => {
    for (const path of ADMIN_PATHS) {
      const res = await call(`/api/admin${path}`, {
        body: {},
        origin: null,
        env: { ADMIN_TOKEN: TOKEN },
      });
      expect(res.status, path).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
  });

  test("a wrong token, a token of another length and an empty bearer are 401", async () => {
    for (const bad of [`${TOKEN.slice(0, -1)}x`, TOKEN.slice(0, 31), `${TOKEN}0`, "x"]) {
      const res = await admin("/status", {}, { headers: { authorization: `Bearer ${bad}` } });
      expect(res.status, bad.length.toString()).toBe(401);
    }
    const empty = await admin("/status", {}, { headers: { authorization: "Bearer " } });
    expect(empty.status).toBe(401);
  });

  test("the right token under another scheme is a 401", async () => {
    for (const header of [`Basic ${TOKEN}`, `Token ${TOKEN}`, TOKEN, `bearer ${TOKEN}`]) {
      const res = await admin("/status", {}, { headers: { authorization: header } });
      expect(res.status, header.split(" ")[0]).toBe(401);
    }
  });

  test("the token in the query string, the body or a cookie is never accepted", async () => {
    const send = (path: string, opts: Record<string, unknown>) =>
      call(path, { origin: null, env: { ADMIN_TOKEN: TOKEN }, ...opts });
    expect((await send(`/api/admin/status?token=${TOKEN}`, { body: {} })).status).toBe(401);
    expect((await send("/api/admin/status", { body: { token: TOKEN } })).status).toBe(401);
    expect(
      (await send("/api/admin/status", { body: {}, cookie: `admin_token=${TOKEN}` })).status,
    ).toBe(401);
    expect(
      (await send("/api/admin/status", { body: {}, headers: { "x-admin-token": TOKEN } })).status,
    ).toBe(401);
  });

  test("a valid session cookie with no bearer is a 401", async () => {
    const cookie = await signIn(plunk);
    const res = await call("/api/admin/status", {
      body: {},
      origin: null,
      cookie,
      env: { ADMIN_TOKEN: TOKEN },
    });
    expect(res.status).toBe(401);
    // And the other way round: the bearer token is not a session.
    expect((await admin("/status", {}, {})).status).toBe(200);
    expect(
      (
        await call("/api/session", {
          headers: { authorization: `Bearer ${TOKEN}` },
          env: { ADMIN_TOKEN: TOKEN },
        })
      ).status,
    ).toBe(401);
  });

  test("a secret that is unset, empty or 31 characters long makes every admin path 404, even with the 'right' token", async () => {
    const unknown = ["/api/admin", "/api/admin/", "/api/admin/nope", "/api/admin/import/nope"];
    const paths = [...ADMIN_PATHS.map((p) => `/api/admin${p}`), ...unknown];
    const short = TOKEN.slice(0, 31);
    for (const secret of [undefined, "", short]) {
      for (const path of paths) {
        const res = await call(path, {
          body: {},
          origin: null,
          env: { ADMIN_TOKEN: secret as string },
          headers: { authorization: `Bearer ${secret ?? ""}` },
        });
        expect(res.status, `${path} ${String(secret?.length)}`).toBe(404);
        expect(await res.json()).toEqual({ error: "not_found" });
      }
    }
    // Exactly 32 characters is enough.
    const edge = TOKEN.slice(0, 32);
    const ok = await call("/api/admin/status", {
      body: {},
      origin: null,
      env: { ADMIN_TOKEN: edge },
      headers: { authorization: `Bearer ${edge}` },
    });
    expect(ok.status).toBe(200);
  });

  test("a GET is a 404 once the token is right (a 401 before), and so is an unknown path or method", async () => {
    const get = await call("/api/admin/status", {
      env: { ADMIN_TOKEN: TOKEN },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(get.status).toBe(404);
    expect((await admin("/nope")).status).toBe(404);
    expect((await admin("/status", {}, { method: "PUT" })).status).toBe(404);
    const noToken = await call("/api/admin/status", { env: { ADMIN_TOKEN: TOKEN } });
    expect(noToken.status).toBe(401);
  });

  test("an escaped spelling of the admin prefix never reaches an admin handler", async () => {
    const before = await statusNow();
    expect(before.state).toBe("empty");
    // With an Origin header it gets past the CSRF guard and meets the handler: 404, nothing done.
    const begin = await call("/api/%61dmin/import/begin", {
      body: {},
      env: { ADMIN_TOKEN: TOKEN },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(begin.status).toBe(404);
    const encodedSlash = await admin("/import%2Fbegin");
    expect(encodedSlash.status).toBe(404);
    // Without an Origin it is an ordinary protected POST: the CSRF guard answers first.
    const noOrigin = await call("/api/%61dmin/import/begin", {
      body: {},
      origin: null,
      env: { ADMIN_TOKEN: TOKEN },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(noOrigin.status).toBe(403);
    expect((await statusNow()).state).toBe("empty");
  });

  test("admin routes need no Origin header, but still refuse plain HTTP away from localhost", async () => {
    expect((await admin("/status")).status).toBe(200);
    const plain = await admin("/status", {}, { base: "http://list.example.com" });
    expect(plain.status).toBe(400);
    expect(await plain.json()).toEqual({ error: "https_required" });
    expect((await admin("/status", {}, { base: "http://localhost" })).status).toBe(200);
    expect((await admin("/status", {}, { base: "http://127.0.0.1" })).status).toBe(200);
  });

  test("answers carry nosniff and no-store, a bad body is a 400 and an oversize one a 413", async () => {
    const res = await admin("/status");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await admin("/import/begin", undefined, { rawBody: "{not json" })).status).toBe(400);
    expect((await admin("/import/begin", undefined, { rawBody: "[1]" })).status).toBe(400);
    expect((await admin("/import/begin", { wipe: "yes" })).status).toBe(400);
    const big = JSON.stringify({ pad: "x".repeat(300 * 1024) });
    expect((await admin("/import/batch", undefined, { rawBody: big })).status).toBe(413);
  });
});

// ---- import, batches, begin and finish ---------------------------------------------------------

describe("import through the routes", () => {
  test("begin, batches and finish take the object from empty through importing to ready under a new epoch", async () => {
    const stub = theHousehold();
    expect((await statusNow()).state).toBe("empty");
    expect(await adminJson("/import/begin")).toEqual({ state: "importing" });
    const importing = await stub.sync(syncRequest(""), NOW, 10);
    expect(importing).toEqual({ kind: "server-problem", reason: "importing" });
    const plan = await planSample(SAMPLE);
    for (const batch of batchesOf({ items: plan.items })) await adminJson("/import/batch", batch);
    const done = await adminJson<{ epoch: string }>("/import/finish");
    expect(done.epoch).toMatch(/^[0-9a-f-]{36}$/);
    const ready = await statusNow();
    expect(ready).toMatchObject({ state: "ready", epoch: done.epoch, hasData: true });
    expect((await stub.sync(syncRequest(done.epoch), NOW, 10)).kind).toBe("ok");
  });

  test("a batch is refused unless the object is importing, and begin is refused on one that holds data", async () => {
    const plan = await planSample(SAMPLE);
    const [first] = batchesOf({ items: plan.items });
    expect((await admin("/import/batch", first)).status).toBe(409);
    await sendImport({ items: plan.items.slice(0, 3) });
    expect((await admin("/import/batch", first)).status).toBe(409);
    const refused = await admin("/import/begin");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "has_data" });
    expect((await admin("/import/finish")).status).toBe(409);
    expect(await tableCount(theHousehold(), "items")).toBe(3);
  });

  test("sending a batch twice changes nothing and uses no new sequence numbers", async () => {
    const plan = await planSample(SAMPLE);
    await adminJson("/import/begin");
    const batches = batchesOf({
      items: plan.items,
      purchases: plan.purchases,
      ops: plan.ops,
    });
    for (const batch of batches.slice(0, 3)) await adminJson("/import/batch", batch);
    const third = batches[2];
    const before = await statusNow();
    const rowsBefore = {
      items: await tableCount(theHousehold(), "items"),
      purchases: await tableCount(theHousehold(), "purchases"),
      changes: await tableCount(theHousehold(), "changes"),
    };
    const again = await adminJson<{
      counts: { unchanged: number; items: number; purchases: number };
    }>("/import/batch", third);
    expect(again.counts).toMatchObject({ items: 0, purchases: 0 });
    expect(again.counts.unchanged).toBeGreaterThan(0);
    expect((await statusNow()).sequence).toBe(before.sequence);
    expect(await tableCount(theHousehold(), "changes")).toBe(rowsBefore.changes);
    expect(await tableCount(theHousehold(), "items")).toBe(rowsBefore.items);
    // The open tasks too: replaying every batch writes nothing, and each operation is logged once.
    for (const batch of batches) await adminJson("/import/batch", batch);
    const mid = await statusNow();
    for (const batch of batches) await adminJson("/import/batch", batch);
    expect((await statusNow()).sequence).toBe(mid.sequence);
    expect(await tableCount(theHousehold(), "op_log")).toBe(plan.ops.length);
    expect(await tableCount(theHousehold(), "adds")).toBe(plan.ops.length);
  });

  test("open tasks become adds through the reducer, logged under their deterministic operation IDs", async () => {
    const plan = await planSample(SAMPLE);
    await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    const rows = await exportRows();
    expect(rows.adds.map((a) => a.id).sort()).toEqual(plan.ops.map((o) => o.addId).sort());
    expect(rows.adds.every((a) => a.checks.length === 0 && a.removedStamp === null)).toBe(true);
    const logged = await inHousehold(theHousehold(), (sql) =>
      sql
        .exec<{ op_id: string }>("SELECT op_id FROM op_log ORDER BY op_id")
        .toArray()
        .map((r) => r.op_id),
    );
    expect(logged).toEqual(plan.ops.map((o) => o.id).sort());
  });

  test("after batch 3 of 5 fails the object stays importing and sync says server problem; running again completes it", async () => {
    const stub = theHousehold();
    const plan = await planSample(SAMPLE);
    const rows = { items: plan.items, purchases: plan.purchases, ops: plan.ops };
    const batches = batchesOf(rows);
    expect(batches).toHaveLength(5);
    await adminJson("/import/begin");
    await adminJson("/import/batch", batches[0]);
    await adminJson("/import/batch", batches[1]);
    // The third arrives broken (an operation naming an item that does not exist): refused, nothing written.
    const broken = { ops: [{ ...plan.ops[0], itemId: "no-such-item" }] };
    expect((await admin("/import/batch", broken)).status).toBe(400);
    expect(await tableCount(stub, "op_log")).toBe(0);
    expect((await stub.sync(syncRequest(""), NOW, 10)).kind).toBe("server-problem");
    // Run it all again.
    const epoch = await sendImport(rows);
    expect((await stub.sync(syncRequest(epoch), NOW, 10)).kind).toBe("ok");
    expect(await tableCount(stub, "items")).toBe(plan.items.length);
    expect(await tableCount(stub, "purchases")).toBe(plan.purchases.length);
    expect(await tableCount(stub, "adds")).toBe(plan.ops.length);
  });

  test("a batch that would corrupt the data is refused whole: a key another item owns, an ID that is item and pointer", async () => {
    await adminJson("/import/begin");
    const a: ItemRow = {
      id: "i-a",
      name: "milk",
      nameStamp: stamp(),
      key: "milk",
      extraKeys: [],
      dontSuggest: false,
      dontSuggestStamp: "",
    };
    await adminJson("/import/batch", { items: [a] });
    const clash = { ...a, id: "i-b" };
    const sequence = (await statusNow()).sequence;
    const res = await admin("/import/batch", {
      items: [{ ...a, id: "i-c", key: "cheese", name: "cheese" }, clash],
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "conflict" });
    // Whole batch refused: i-c was not kept and no sequence was spent.
    expect(await tableCount(theHousehold(), "items")).toBe(1);
    expect((await statusNow()).sequence).toBe(sequence);
    expect(
      (await admin("/import/batch", { pointers: [{ id: "i-a", target: "i-z" }] })).status,
    ).toBe(409);
  });
});

// ---- wipe --------------------------------------------------------------------------------------

describe("wipe", () => {
  function bulk(purchases: number) {
    const item: ItemRow = {
      id: "i-bulk",
      name: "bulk",
      nameStamp: stamp(),
      key: "bulk",
      extraKeys: [],
      dontSuggest: false,
      dontSuggestStamp: "",
    };
    return {
      items: [item],
      purchases: Array.from({ length: purchases }, (_, n) => ({
        id: `p-${String(n).padStart(5, "0")}`,
        itemId: "i-bulk",
        date: `2020-01-${String((n % 28) + 1).padStart(2, "0")}`,
      })),
    };
  }

  test("only begin-with-wipe deletes; every other call leaves the row counts alone", async () => {
    const plan = await planSample(SAMPLE);
    await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    const stub = theHousehold();
    const tables = ["items", "item_keys", "pointers", "adds", "purchases", "op_log", "changes"];
    const counts = async () => Promise.all(tables.map((t) => tableCount(stub, t)));
    const before = await counts();
    // Everything else the routes offer.
    await admin("/import/begin");
    for (const batch of batchesOf({ items: plan.items, ops: plan.ops }))
      await admin("/import/batch", batch);
    await admin("/import/finish");
    await exportRows();
    await runCheck();
    await statusNow();
    await stub.sync(syncRequest((await statusNow()).epoch), NOW, 10);
    expect(await counts()).toEqual(before);
    // begin with wipe: false is not a wipe either
    await admin("/import/begin", { wipe: false });
    expect(await counts()).toEqual(before);
    expect(before.every((n, i) => (tables[i] === "pointers" ? true : n > 0))).toBe(true);
  });

  test("begin with wipe empties the object in bounded calls, keeps the sequence, mints a new epoch and leaves it importing", async () => {
    const stub = theHousehold();
    const rows = bulk(WIPE_ROWS_PER_CALL + 100);
    const epochBefore = await sendImport(rows);
    const before = await statusNow();
    expect(before.epoch).toBe(epochBefore);

    const first = await adminJson<{ state: string; more: boolean; deleted: number }>(
      "/import/begin",
      {
        wipe: true,
      },
    );
    // One call deletes at most its bound, and says to call again.
    expect(first).toMatchObject({ state: "importing", more: true });
    expect(first.deleted).toBeLessThanOrEqual(WIPE_ROWS_PER_CALL);
    expect(first.deleted).toBeGreaterThan(0);
    const during = await statusNow();
    expect(during).toMatchObject({ state: "importing", hasData: true });
    expect(during.epoch).not.toBe(epochBefore);
    // A phone that syncs now is told about a server problem, not given half the data.
    expect(await stub.sync(syncRequest(epochBefore), NOW, 10)).toEqual({
      kind: "server-problem",
      reason: "importing",
    });

    let calls = 1;
    for (;;) {
      const next = await adminJson<{ more: boolean }>("/import/begin", { wipe: true });
      calls += 1;
      if (!next.more) break;
      expect(calls).toBeLessThan(20);
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    for (const table of [
      "items",
      "item_keys",
      "pointers",
      "adds",
      "purchases",
      "op_log",
      "changes",
    ]) {
      expect(await tableCount(stub, table), table).toBe(0);
    }
    const after = await statusNow();
    expect(after).toMatchObject({ state: "importing", hasData: false, sequence: before.sequence });
  });

  test("a sync with the old epoch after finish is told the epoch changed; the sequence keeps rising", async () => {
    const stub = theHousehold();
    const old = await sendImport(bulk(10));
    const sequence = (await statusNow()).sequence;
    const fresh = await sendImport(bulk(10), { wipe: true });
    expect(fresh).not.toBe(old);
    expect(await stub.sync(syncRequest(old), NOW, 10)).toEqual({
      kind: "epoch-changed",
      epoch: fresh,
    });
    expect((await statusNow()).sequence).toBeGreaterThan(sequence);
    expect((await stub.sync(syncRequest(fresh), NOW, 10)).kind).toBe("ok");
  });

  test("begin on a ready object without wipe is refused and deletes nothing", async () => {
    await sendImport(bulk(5));
    const res = await admin("/import/begin", {});
    expect(res.status).toBe(409);
    expect(await tableCount(theHousehold(), "purchases")).toBe(5);
  });
});

// ---- export, restore ---------------------------------------------------------------------------

const keyIndex = () =>
  inHousehold(theHousehold(), (sql) =>
    sql
      .exec<{ key: string; item_id: string }>("SELECT key, item_id FROM item_keys ORDER BY key")
      .toArray(),
  );

describe("export and restore", () => {
  async function richHousehold() {
    const plan = await planSample(SAMPLE);
    const epoch = await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    const milk = plan.items.find((i) => i.key === "milk")?.id as string;
    const eggs = plan.items.find((i) => i.key === "egg")?.id as string;
    const A = "device-a";
    const t = NOW;
    const response = await theHousehold().sync(
      syncRequest(epoch, {
        deviceId: A,
        operations: [
          op.addTyped(A, t, "add-oat", "item-oat", "Oat milk", { note: "2 cartons" }),
          op.addTyped(A, t + 1, "add-kale", "item-kale", "Kale", { urgent: true }),
          op.add(A, t + 2, "add-milk", milk, { note: "whole" }),
          op.check(A, t + 3, ["add-milk"], "2026-12-20"),
          op.remove(A, t + 4, ["add-kale"]),
          op.combine(A, t + 5, "item-oat", milk),
          op.rename(A, t + 6, eggs, "Eggs, dozen"),
          op.dontSuggest(A, t + 7, "item-kale", true),
          // Stores: two custom ones (one removed again), a renamed and a removed built-in, items in
          // them, and an item that names a store that was removed.
          op.storeAdd(A, t + 8, "store-corner", "Corner Shop"),
          op.storeAdd(A, t + 9, "store-bakery", "Bakery"),
          op.storeRename(A, t + 10, "builtin-target", "Costco"),
          op.storeRemove(A, t + 11, "builtin-drugstore"),
          op.setStore(A, t + 12, milk, "store-corner"),
          op.setStore(A, t + 13, eggs, "builtin-target"),
          op.setStore(A, t + 14, "item-kale", "store-bakery"),
          op.setStore(A, t + 15, "item-oat", "builtin-drugstore"),
          op.storeRemove(A, t + 16, "store-bakery"),
        ],
      }),
      NOW,
      500,
    );
    expect(response.kind).toBe("ok");
    return { epoch };
  }

  test("an export pages every table with the format's state, epoch and the sequence at the time of each page", async () => {
    await richHousehold();
    const first = await adminJson<{
      table: string;
      rows: unknown[];
      next: { table: string };
      sequence: number;
      epoch: string;
      state: string;
    }>("/export", {});
    expect(first).toMatchObject({ table: "items", state: "ready" });
    expect(first.rows.length).toBeLessThanOrEqual(200);
    const all = await exportRows();
    expect(all.items.length).toBeGreaterThan(20);
    expect(all.pointers).toEqual([
      { id: "item-oat", target: all.items.find((i) => i.key === "milk")?.id },
    ]);
    expect(all.adds.length).toBeGreaterThan(4);
    expect(all.purchases.length).toBeGreaterThan(50);
    // A push landing between pages shows up as a different sequence, which is what the tool compares.
    const sequence = (await statusNow()).sequence;
    await theHousehold().sync(
      syncRequest(all.epoch, {
        operations: [op.addTyped("device-b", NOW, "add-late", "item-late", "Late")],
      }),
      NOW,
      100,
    );
    const page = await adminJson<{ sequence: number }>("/export", {});
    expect(page.sequence).toBeGreaterThan(sequence);
  });

  test("export, then wipe, then restore gives the same rows, IDs and key index, and a fresh phone pulls it all once", async () => {
    const { epoch: epochBefore } = await richHousehold();
    const before = await exportRows();
    const keysBefore = await keyIndex();
    const sequenceBefore = (await statusNow()).sequence;

    // The household really does hold the stores the test is about.
    expect(before.stores.map((row) => row.id)).toEqual([
      "builtin-drugstore",
      "builtin-target",
      "store-bakery",
      "store-corner",
    ]);
    expect(before.stores.find((row) => row.id === "store-bakery")?.removedStamp).not.toBeNull();
    expect(before.items.find((row) => row.id === "item-kale")?.storeId).toBe("store-bakery");

    const epochAfter = await sendImport(
      {
        items: before.items,
        pointers: before.pointers,
        adds: before.adds,
        purchases: before.purchases,
        stores: before.stores,
      },
      { wipe: true },
    );
    expect(epochAfter).not.toBe(epochBefore);
    const after = await exportRows();
    expect(after.items).toEqual(before.items);
    expect(after.pointers).toEqual(before.pointers);
    expect(after.adds).toEqual(before.adds);
    expect(after.purchases).toEqual(before.purchases);
    expect(after.stores).toEqual(before.stores);
    // The two export files are identical apart from what always differs: when, the epoch (a restore
    // makes a new one) and the sequence.
    const written = (all: typeof before, epoch: string, sequence: number) =>
      JSON.stringify(
        buildExportFile({
          exportedAt: "2026-12-24T00:00:00.000Z",
          epoch,
          state: "ready",
          sequenceStart: sequence,
          sequenceEnd: sequence,
          rows: {
            items: all.items,
            pointers: all.pointers,
            adds: all.adds,
            purchases: all.purchases,
            stores: all.stores,
          },
        }),
      );
    expect(written(after, "e", 0)).toBe(written(before, "e", 0));
    expect(await keyIndex()).toEqual(keysBefore);
    expect(after.sequence).toBeGreaterThan(sequenceBefore);
    // The checks on the checked add came back with their IDs.
    expect(after.adds.find((a) => a.id === "add-milk")?.checks).toHaveLength(1);
    expect(await runCheck()).toEqual({});

    // The change index lets a fresh phone pull every row exactly once.
    const cookie = await signIn(plunk);
    const pulled = await pullEverything(cookie);
    expect(pulled.epoch).toBe(epochAfter);
    const names = pulled.rows.map((r) => `${r.table}:${(r.row as { id: string }).id}`);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBe(
      before.items.length +
        before.pointers.length +
        before.adds.length +
        before.purchases.length +
        before.stores.length,
    );
  });
});

// ---- data check --------------------------------------------------------------------------------

function snapshot(): Snapshot {
  const item = (id: string, key: string, extraKeys: string[] = []): ItemRow => ({
    id,
    name: key,
    nameStamp: stamp(),
    key,
    extraKeys,
    dontSuggest: false,
    dontSuggestStamp: "",
  });
  const add = (id: string, itemId: string): AddRow => ({
    id,
    itemId,
    note: "",
    urgent: false,
    stamp: stamp(),
    deviceTime: 1,
    checks: [],
    cancelled: [],
    removedStamp: null,
    noteStamp: stamp(),
    urgentStamp: stamp(),
  });
  return {
    items: [item("i1", "milk", ["moo"]), item("i2", "egg")],
    pointers: [{ id: "p1", target: "i1" }],
    adds: [add("a1", "p1"), add("a2", "i2")],
    stores: [],
    keys: [
      ["egg", "i2"],
      ["milk", "i1"],
      ["moo", "i1"],
    ],
  };
}

/** Writes a snapshot straight into the object's tables, bypassing every rule. */
async function plant(s: Snapshot) {
  await inHousehold(theHousehold(), (sql) => {
    for (const t of ["items", "item_keys", "pointers", "adds"]) sql.exec(`DELETE FROM ${t}`);
    for (const row of s.items)
      sql.exec("INSERT INTO items (id, data) VALUES (?, ?)", row.id, JSON.stringify(row));
    for (const [key, id] of s.keys)
      sql.exec("INSERT INTO item_keys (key, item_id) VALUES (?, ?)", key, id);
    for (const row of s.pointers)
      sql.exec("INSERT INTO pointers (id, target) VALUES (?, ?)", row.id, row.target);
    for (const row of s.adds)
      sql.exec("INSERT INTO adds (id, data) VALUES (?, ?)", row.id, JSON.stringify(row));
    // Every planted row is in the change index, so the check's index phases have nothing to say.
    sql.exec("DELETE FROM changes");
    const entries: [string, string][] = [
      ...s.items.map((row): [string, string] => ["item", row.id]),
      ...s.pointers.map((row): [string, string] => ["pointer", row.id]),
      ...s.adds.map((row): [string, string] => ["add", row.id]),
    ];
    entries.forEach(([table, id], n) => {
      sql.exec(
        "INSERT INTO changes (table_name, row_id, sequence) VALUES (?, ?, ?)",
        table,
        id,
        n + 1,
      );
    });
    sql.exec("UPDATE meta SET state = 'ready', epoch = 'e'");
  });
}

describe("the data check", () => {
  test("passes on the imported sample and reports nothing", async () => {
    const plan = await planSample(SAMPLE);
    await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    expect(await runCheck()).toEqual({});
  });

  test("reports a planted violation by kind, count and row IDs only, never a name", async () => {
    const s = snapshot();
    s.items[1] = { ...(s.items[1] as ItemRow), name: "SECRET-NAME-ZZ", key: "secret-key-zz" };
    s.adds.push({
      ...(s.adds[0] as AddRow),
      id: "a3",
      itemId: "no-such-item",
      note: "SECRET-NOTE-ZZ",
    });
    await plant(s);
    const page = await adminJson<{ counts: Record<string, number>; ids: Record<string, string[]> }>(
      "/check",
      {},
    );
    const totals = await runCheck();
    expect(totals["key-index-mismatch"]).toBe(1);
    expect(totals["add-points-nowhere"]).toBe(1);
    expect(totals["key-index-orphan"]).toBe(1);
    const everything = JSON.stringify([
      page,
      totals,
      await adminJson("/check", { cursor: { phase: "adds", after: "" } }),
    ]);
    expect(everything).not.toContain("SECRET");
    expect(everything).toContain("a3");
  });

  test("agrees with the invariant function the tests use, on a set of broken states", async () => {
    const item = (s: Snapshot, i: number) => s.items[i] as ItemRow;
    const scenarios: Record<string, (s: Snapshot) => void> = {
      clean: () => {},
      "two items claim a key": (s) => {
        s.items[1] = { ...item(s, 1), extraKeys: ["milk"] };
      },
      "a key missing from the index": (s) => {
        s.keys = s.keys.filter(([key]) => key !== "moo");
      },
      "an index entry with no item": (s) => {
        s.keys.push(["ghost", "i9"]);
      },
      "a pointer to nothing": (s) => {
        s.pointers.push({ id: "p2", target: "i9" });
      },
      "a pointer to a pointer": (s) => {
        s.pointers.push({ id: "p2", target: "p1" });
      },
      "an id that is item and pointer": (s) => {
        s.pointers.push({ id: "i2", target: "i1" });
      },
      "an add pointing nowhere": (s) => {
        s.adds.push({ ...(s.adds[0] as AddRow), id: "a9", itemId: "zzz" });
      },
      "an empty key": (s) => {
        s.items[1] = { ...item(s, 1), key: "" };
      },
      "a key that is not the key of the name": (s) => {
        s.items[1] = { ...item(s, 1), key: "eggs" };
        s.keys = s.keys.map(([key, id]) => (id === "i2" ? ["eggs", id] : [key, id]));
      },
      "a key listed twice": (s) => {
        s.items[0] = { ...item(s, 0), extraKeys: ["milk", "moo"] };
      },
      "extra keys out of order": (s) => {
        s.items[0] = { ...item(s, 0), extraKeys: ["moo", "cow"] };
        s.keys.push(["cow", "i1"]);
      },
    };
    for (const [name, mutate] of Object.entries(scenarios)) {
      const s = snapshot();
      mutate(s);
      await plant(s);
      // The same kinds on the same row IDs, not just "something" against "nothing".
      const theirs = Object.fromEntries(
        itemInvariantProblems(s).map((v) => [v.kind, [...v.ids].sort()]),
      );
      expect(await runCheckIds(), name).toEqual(theirs);
      expect(Object.keys(theirs).length > 0, name).toBe(name !== "clean");
    }
  });

  test("a call reads at most one bounded page", async () => {
    await sendImport({
      items: [
        {
          id: "i1",
          name: "x",
          nameStamp: stamp(),
          key: "x",
          extraKeys: [],
          dontSuggest: false,
          dontSuggestStamp: "",
        },
      ],
      purchases: Array.from({ length: 250 }, (_, n) => ({
        id: `p${n}`,
        itemId: "i1",
        date: "2020-01-01",
      })),
    });
    const page = await adminJson<{
      checked: number;
      next: { phase: string; after: string } | null;
    }>("/check", {
      cursor: { phase: "purchases", after: "" },
    });
    expect(page.checked).toBeLessThanOrEqual(100);
    expect(page.next?.phase).toBe("purchases");
    expect((await admin("/check", { cursor: { phase: "everything", after: "" } })).status).toBe(
      400,
    );
  });
});

// ---- sessions and sign-in codes ----------------------------------------------------------------

describe("ending sessions and issuing codes", () => {
  test("ending sessions for an address makes its next request a 401; an address with no user gets the same answer", async () => {
    const cookie = await signIn(plunk);
    expect((await call("/api/session", { cookie })).status).toBe(200);
    const res = await admin("/sessions/end", { email: LISTED });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
    expect((await call("/api/session", { cookie })).status).toBe(401);
    expect((await call("/api/sync", { cookie, body: syncRequest("") })).status).toBe(401);
    const stranger = await admin("/sessions/end", { email: "nobody@example.com" });
    expect(stranger.status).toBe(200);
    expect(await stranger.json()).toEqual(body);
    expect((await admin("/sessions/end", { email: "not an address" })).status).toBe(400);
    expect((await admin("/sessions/end", {})).status).toBe(400);
  });

  test("the sign-in code signs in, even after five emailed codes in the hour, and sends nothing", async () => {
    // A member: the address gets the members' five an hour (an invited address gets fewer a day).
    await becomeMember();
    for (let i = 0; i < 5; i++) {
      await call("/api/auth/email-otp/send-verification-otp", {
        body: { email: LISTED, type: "sign-in" },
      });
    }
    const emailed = plunk.calls.length;
    expect(emailed).toBe(5);
    const res = await admin("/sign-in-code", { email: LISTED.toUpperCase() });
    expect(res.status).toBe(200);
    const { code, expiresInSeconds } = (await res.json()) as {
      code: string;
      expiresInSeconds: number;
    };
    expect(code).toMatch(CODE_PATTERN);
    expect(expiresInSeconds).toBe(600);
    expect(plunk.calls).toHaveLength(emailed);
    const signedIn = await submitCode(LISTED, code);
    expect(signedIn.status).toBe(200);
  });

  test("an unlisted address is refused and nothing is created", async () => {
    const before = (
      await env.DB.prepare('SELECT COUNT(*) AS n FROM "verification"').first<{ n: number }>()
    )?.n;
    const res = await admin("/sign-in-code", { email: "stranger@example.com" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_listed" });
    const after = (
      await env.DB.prepare('SELECT COUNT(*) AS n FROM "verification"').first<{ n: number }>()
    )?.n;
    expect(after).toBe(before);
    expect(plunk.calls).toEqual([]);
  });
});

// ---- logging -----------------------------------------------------------------------------------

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

  test("after a batch, end-sessions and sign-in-code, no log line holds a name, a note, an address, the code or the token", async () => {
    const plan = await planSample(SAMPLE);
    await adminJson("/import/begin");
    for (const batch of batchesOf({
      items: plan.items,
      purchases: plan.purchases.slice(0, 10),
      ops: plan.ops,
    })) {
      await adminJson("/import/batch", batch);
    }
    await adminJson("/sessions/end", { email: LISTED });
    const { code } = await adminJson<{ code: string }>("/sign-in-code", { email: LISTED });
    await admin("/status", {}, { token: `${TOKEN}wrong` });
    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    const secrets = [
      TOKEN,
      code,
      LISTED,
      "example.com",
      "2 cups",
      ...plan.items.map((i) => i.name),
    ];
    for (const secret of secrets) expect(text, secret).not.toContain(secret);
    const admin_lines = lines.filter((l) => l.includes('"admin"')).map((l) => JSON.parse(l));
    expect(admin_lines.map((l) => l.action)).toEqual(
      expect.arrayContaining([
        "import-begin",
        "import-batch",
        "end-sessions",
        "sign-in-code",
        "unauthorized",
      ]),
    );
    for (const entry of admin_lines) {
      expect(
        Object.keys(entry).every(
          (k) =>
            k === "event" ||
            k === "action" ||
            (k === "household" && entry[k] === "household") ||
            typeof entry[k] === "number",
        ),
      ).toBe(true);
    }
  });
});

// ---- the whole thing, as the tool would do it --------------------------------------------------

describe("the full local round trip", () => {
  test("plan the sample, import it through the routes, sign in, pull everything and see the right views", async () => {
    const plan = await planSample(SAMPLE);
    const epoch = await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    expect(await runCheck()).toEqual({});

    const cookie = await signIn(plunk);
    const pulled = await pullEverything(cookie);
    expect(pulled.epoch).toBe(epoch);

    const input: ViewInput = { adds: [], items: [], pointers: [], importedPurchases: [] };
    for (const wire of pulled.rows) {
      if (wire.table === "add") input.adds.push(wire.row);
      else if (wire.table === "item") input.items.push(wire.row);
      else if (wire.table === "pointer") input.pointers.push(wire.row as PointerRow);
      else if (wire.table === "purchase") {
        input.importedPurchases.push({ itemId: wire.row.itemId, date: wire.row.date });
      }
    }
    expect(input.items).toHaveLength(plan.items.length);
    expect(input.importedPurchases).toHaveLength(plan.purchases.length);

    // Dec 14 2026, noon in Denver.
    const time = { nowMs: Date.UTC(2026, 11, 14, 19), utcOffsetMinutes: -420 };
    const list = listView(input, time);
    expect(list.map((line) => line.name).sort()).toEqual([
      "flour",
      "hummus",
      "oat crackers",
      "toilet paper",
    ]);
    expect(list.find((line) => line.name === "flour")?.note).toBe("2 cups");
    expect(list.every((line) => line.kind === "open")).toBe(true);

    const grid = gridView(input, time).map((entry) => entry.item.name);
    expect(grid).toEqual(expect.arrayContaining(["milk", "avocados", "chips"]));
    // Bought once, long ago: not a tile, but search finds it.
    expect(grid).not.toContain("olive oil");

    const found = searchView(input, time, "avoc");
    expect(found.results.map((r) => r.item.name)).toContain("avocados");
    expect(searchView(input, time, "Avocado").results.map((r) => r.item.name)).toContain(
      "avocados",
    );
    expect(searchView(input, time, "pumpkin").results.map((r) => r.item.name)).toEqual([
      "Pumpkin puree",
    ]);
    const hummus = gridView(input, time).find((e) => e.item.name === "hummus");
    expect(hummus?.selected).toBe(true);
  });

  test("a simple-layout file (the template) imports through the routes, passes the check and shows the right views", async () => {
    const plan = await planSample(TEMPLATE);
    expect(plan.report.layout).toBe("simple");
    const epoch = await sendImport({ items: plan.items, purchases: plan.purchases, ops: plan.ops });
    expect(await runCheck()).toEqual({});

    const pulled = await pullEverything(await signIn(plunk));
    expect(pulled.epoch).toBe(epoch);
    const input: ViewInput = { adds: [], items: [], pointers: [], importedPurchases: [] };
    for (const wire of pulled.rows) {
      if (wire.table === "add") input.adds.push(wire.row);
      else if (wire.table === "item") input.items.push(wire.row);
      else if (wire.table === "pointer") input.pointers.push(wire.row as PointerRow);
      else if (wire.table === "purchase") {
        input.importedPurchases.push({ itemId: wire.row.itemId, date: wire.row.date });
      }
    }
    expect(input.items).toHaveLength(plan.items.length);
    expect(input.importedPurchases).toHaveLength(plan.purchases.length);

    const time = { nowMs: Date.UTC(2026, 5, 1, 19), utcOffsetMinutes: -420 };
    const list = listView(input, time);
    expect(list.map((line) => [line.name, line.note])).toEqual([
      ["rice", "1 kg bag"],
      ["olive oil", ""],
      ["lemons", "2, ripe"],
      ["avocados", "3"],
    ]);
    const grid = gridView(input, time).map((entry) => entry.item.name);
    expect(grid).toEqual(expect.arrayContaining(["milk", "avocados"]));
  });

  test("the batch size keeps one batch to a few hundred statements", async () => {
    // A full batch of new items is the heaviest import call; count its statements.
    const items: ItemRow[] = Array.from({ length: MAX_BATCH_ROWS }, (_, n) => ({
      id: `i-${n}`,
      name: `thing ${n}`,
      nameStamp: stamp(),
      key: `thing ${n}`,
      extraKeys: [],
      dontSuggest: false,
      dontSuggestStamp: "",
    }));
    await adminJson("/import/begin");
    let statements = 0;
    await runInDurableObject(theHousehold(), (instance) => {
      instance.store.onStatement = () => {
        statements += 1;
      };
      const result = instance.adminImportBatch({ items }, NOW);
      instance.store.onStatement = undefined;
      expect(result.ok).toBe(true);
    });
    expect(statements).toBeGreaterThan(100);
    expect(statements).toBeLessThanOrEqual(400);
  });
});
