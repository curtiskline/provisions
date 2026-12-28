import { runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { MAX_REQUEST_BYTES } from "../../shared/limits.ts";
import type { AddRow } from "../../shared/model.ts";
import {
  MIN_SUPPORTED_PROTOCOL,
  PROTOCOL_VERSION,
  type SyncOk,
  type SyncResponse,
  type WireRow,
} from "../../shared/protocol.ts";
import { op } from "../shared/op-helpers.ts";
import {
  call,
  installFakePlunk,
  makeReady,
  resetDatabase,
  resetHousehold,
  signIn,
  syncRequest,
  theHousehold,
} from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();
resetHousehold();

const NOW = Date.now();
const FIRST = "test@example.com";
const SECOND = "other@example.com";
const env = { ALLOWED_EMAILS: `${FIRST},${SECOND}` };

const sync = (cookie: string | undefined, body: unknown, extra: Parameters<typeof call>[1] = {}) =>
  call("/api/sync", { body, cookie, env, ...extra });

async function ok(res: Response): Promise<SyncOk> {
  expect(res.status).toBe(200);
  const body = (await res.json()) as SyncResponse;
  if (body.kind !== "ok") throw new Error(`expected ok, got ${body.kind}`);
  return body;
}

function addRowOf(rows: WireRow[]): AddRow {
  for (const wire of rows) if (wire.table === "add") return wire.row;
  throw new Error("no add row");
}

const counts = () =>
  runInDurableObject(theHousehold(), (_i, state) => ({
    adds: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM adds").one().n,
    log: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM op_log").one().n,
    sequence: state.storage.sql.exec<{ n: number }>("SELECT sequence AS n FROM meta").one().n,
  }));

describe("POST /api/sync: who may call", () => {
  test("no session is a 401", async () => {
    const res = await sync(undefined, syncRequest("e"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("a foreign Origin is a 403, even with a session", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const res = await sync(cookie, syncRequest("e"), { origin: "https://evil.example.net" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "bad_origin" });
  });

  test("a wrong content type is a 403", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const res = await call("/api/sync", {
      rawBody: JSON.stringify(syncRequest("e")),
      headers: { "content-type": "text/plain" },
      cookie,
      env,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "bad_content_type" });
  });

  test("a delisted address with a live session is a 401 and applies nothing", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    await makeReady(theHousehold());
    const res = await sync(cookie, syncRequest("e"), { env: { ALLOWED_EMAILS: SECOND } });
    expect(res.status).toBe(401);
  });
});

describe("POST /api/sync: the body", () => {
  test("malformed JSON is a 400", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const res = await call("/api/sync", {
      rawBody: "{ not json",
      headers: { "content-type": "application/json" },
      cookie,
      env,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request" });
  });

  test("an empty body is a 400", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const empty = await call("/api/sync", {
      rawBody: "",
      headers: { "content-type": "application/json" },
      cookie,
      env,
    });
    expect(empty.status).toBe(400);
  });

  test("a body that is not a sync envelope is a 400", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    for (const body of [
      [],
      "text",
      {},
      { ...syncRequest("e"), operations: "nope" },
      { ...syncRequest("e"), cursor: -1 },
      { ...syncRequest("e"), deviceId: "" },
      { ...syncRequest("e"), protocol: 1.5 },
    ]) {
      const res = await sync(cookie, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  test("a body over the cap is answered too-large and nothing is applied", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const epoch = await makeReady(theHousehold());
    const big = {
      ...syncRequest(epoch, {
        operations: [op.addTyped("device-a", NOW, "add-1", "i-1", "Oat milk")],
      }),
      padding: "x".repeat(MAX_REQUEST_BYTES + 1),
    };
    const res = await sync(cookie, big);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "too-large", maxBodyBytes: MAX_REQUEST_BYTES });
    expect(await counts()).toEqual({ adds: 0, log: 0, sequence: 0 });
  });

  test("a body over the cap with a lying small Content-Length is still too-large", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const epoch = await makeReady(theHousehold());
    const big = {
      ...syncRequest(epoch, {
        operations: [op.addTyped("device-a", NOW, "add-1", "i-1", "Oat milk")],
      }),
      padding: "x".repeat(MAX_REQUEST_BYTES + 1),
    };
    const res = await sync(cookie, big, { headers: { "content-length": "100" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "too-large", maxBodyBytes: MAX_REQUEST_BYTES });
    expect(await counts()).toEqual({ adds: 0, log: 0, sequence: 0 });
  });

  test("a Content-Length over the cap is refused before the body is read", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    await makeReady(theHousehold());
    const res = await call("/api/sync", {
      rawBody: "{}",
      headers: {
        "content-type": "application/json",
        "content-length": String(MAX_REQUEST_BYTES + 1),
      },
      cookie,
      env,
    });
    expect(await res.json()).toEqual({ kind: "too-large", maxBodyBytes: MAX_REQUEST_BYTES });
  });

  test("too many operations is a protocol answer, nothing applied", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const epoch = await makeReady(theHousehold());
    const operations = Array.from({ length: 101 }, (_, n) =>
      op.addTyped("device-a", NOW + n, `add-${n}`, `i-${n}`, `Item ${n}`),
    );
    const res = await sync(cookie, syncRequest(epoch, { operations }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "too-many-operations", maxOperations: 100 });
    expect((await counts()).adds).toBe(0);
  });

  test("an old protocol is told to update", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const epoch = await makeReady(theHousehold());
    const res = await sync(cookie, syncRequest(epoch, { protocol: 0 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      kind: "update-required",
      minProtocol: MIN_SUPPORTED_PROTOCOL,
    });
  });

  test("a phone on protocol 1 (the old matching rules) is told to update and nothing it sent is applied", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const epoch = await makeReady(theHousehold());
    const queued = op.addTyped("device-a", NOW, "add-kiwis", "item-kiwis", "Kiwis");
    const res = await sync(cookie, syncRequest(epoch, { protocol: 1, operations: [queued] }));
    expect(await res.json()).toEqual({ kind: "update-required", minProtocol: 3 });
    expect(await counts()).toEqual({ adds: 0, log: 0, sequence: 0 });
  });
});

describe("POST /api/sync: protocol before shape", () => {
  test("a too-old protocol with an otherwise malformed body is told to update", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    for (const body of [{ protocol: 0 }, { protocol: 0, operations: "nope", cursor: -1 }]) {
      const res = await sync(cookie, body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(await res.json()).toEqual({
        kind: "update-required",
        minProtocol: MIN_SUPPORTED_PROTOCOL,
      });
    }
  });

  test("a current protocol with a malformed body is still a 400", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    for (const body of [
      { protocol: PROTOCOL_VERSION },
      { protocol: PROTOCOL_VERSION, operations: "nope" },
      { protocol: 0.5 },
    ]) {
      const res = await sync(cookie, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("POST /api/sync: the household", () => {
  test("an object that is not ready answers 200 server-problem and nothing is written", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const res = await sync(
      cookie,
      syncRequest("", { operations: [op.addTyped("device-a", NOW, "add-1", "i-1", "Oat milk")] }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "server-problem", reason: "empty" });
    expect(await counts()).toEqual({ adds: 0, log: 0, sequence: 0 });
  });

  test("an epoch that is not the current one is answered epoch-changed", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const epoch = await makeReady(theHousehold());
    const res = await sync(
      cookie,
      syncRequest("an-old-epoch", {
        operations: [op.addTyped("device-a", NOW, "add-1", "i-1", "Oat")],
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "epoch-changed", epoch });
    expect((await counts()).adds).toBe(0);
  });

  test("two allow-listed people, each signed in, share the same data", async () => {
    const first = await signIn(plunk, FIRST, { env });
    const second = await signIn(plunk, SECOND, { env });
    expect(first).not.toBe(second);
    const epoch = await makeReady(theHousehold());

    const pushed = await ok(
      await sync(
        first,
        syncRequest(epoch, {
          deviceId: "phone-one",
          operations: [op.addTyped("phone-one", NOW, "add-1", "item-oat", "Oat milk")],
        }),
      ),
    );
    expect(pushed.outcomes.map((o) => o.status)).toEqual(["applied"]);

    const pulled = await ok(
      await sync(second, syncRequest(epoch, { deviceId: "phone-two", cursor: 0 })),
    );
    expect(pulled.rows.map((r) => r.table).sort()).toEqual(["add", "item"]);
    expect(addRowOf(pulled.rows).itemId).toBe("item-oat");

    // The second person checks it off; the first sees that.
    const check = op.check("phone-two", NOW + 1, ["add-1"]);
    await ok(
      await sync(
        second,
        syncRequest(epoch, { deviceId: "phone-two", operations: [check], cursor: pulled.cursor }),
      ),
    );
    const seen = await ok(
      await sync(first, syncRequest(epoch, { deviceId: "phone-one", cursor: pushed.cursor })),
    );
    const add = addRowOf(seen.rows);
    expect(add.checks.map((c) => c.id)).toEqual([check.id]);
    expect((await counts()).log).toBe(2);
  });

  test("responses carry no-store and nosniff, and a GET is not a sync", async () => {
    const cookie = await signIn(plunk, FIRST, { env });
    const res = await sync(cookie, syncRequest("e"));
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const get = await call("/api/sync", { cookie, env });
    expect(get.status).toBe(404);
  });
});
