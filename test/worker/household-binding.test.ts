// A sync request names the household its phone's data belongs to, and the Worker refuses a request
// whose id is not the caller's own BEFORE any object is reached. Without this, a phone that held one
// household's unsent operations and was then signed in as a member of another would push them there.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { FIRST_HOUSEHOLD_ID } from "../../shared/household-rules.ts";
import { MAX_REQUEST_BYTES } from "../../shared/limits.ts";
import { PROTOCOL_VERSION, type SyncResponse } from "../../shared/protocol.ts";
import { createHousehold } from "../../worker/households.ts";
import { op } from "../shared/op-helpers.ts";
import { becomeMemberWith } from "./admin-helpers.ts";
import { call, makeReady, resetDatabase, resetHousehold, syncRequest } from "./helpers.ts";

resetDatabase();
resetHousehold();

const NO_LIST = { ALLOWED_EMAILS: "" };
const NOW = Date.now();

interface Side {
  id: string;
  cookie: string;
  epoch: string;
}

/** The object namespace, recording every name the Worker asks for and every other way in. */
function recordingNamespace(asked: string[]) {
  return new Proxy(env.HOUSEHOLD, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === "getByName") {
        return (name: string) => {
          asked.push(name);
          return target.getByName(name);
        };
      }
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          asked.push(`<${String(prop)}>`);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
}

/** Two households, each with a member who has a session and a ready object. */
async function twoHouseholds(): Promise<{ a: Side; b: Side }> {
  const sides = {} as { a: Side; b: Side };
  for (const [which, email, name] of [
    ["a", "alder-owner@example.com", "Alder Family"],
    ["b", "birch-owner@example.com", "Birch Family"],
  ] as const) {
    const made = await createHousehold(env.DB, name, [email], "");
    if (made.outcome !== "created") throw new Error(made.outcome);
    const cookie = await becomeMemberWith(email, NO_LIST);
    const epoch = await makeReady(env.HOUSEHOLD.getByName(made.id));
    sides[which] = { id: made.id, cookie, epoch };
  }
  return sides;
}

const rowsOf = (id: string) =>
  runInDurableObject(env.HOUSEHOLD.getByName(id), (_i, state) => ({
    adds: state.storage.sql.exec("SELECT * FROM adds").toArray(),
    log: state.storage.sql.exec("SELECT * FROM op_log").toArray(),
    sequence: state.storage.sql.exec<{ n: number }>("SELECT sequence AS n FROM meta").one().n,
  }));

const send = (side: Side, body: unknown, asked: string[] = []) =>
  call("/api/sync", {
    cookie: side.cookie,
    body,
    env: { ...NO_LIST, HOUSEHOLD: recordingNamespace(asked) },
  });

describe("a request that names another household", () => {
  test("the leak: a member of B sends A's id and A's unsent operations; nothing is applied and no object is reached", async () => {
    const { a, b } = await twoHouseholds();
    const queued = op.addTyped("phone-a", NOW, "add-a1", "item-a1", "Apricot jam");
    const beforeA = JSON.stringify(await rowsOf(a.id));
    const beforeB = JSON.stringify(await rowsOf(b.id));
    const asked: string[] = [];

    // The phone holds A's epoch, A's cursor and A's queue, and is now signed in as B. (B's own epoch
    // too, which is what the follow-up request of the old behaviour carried: the operations were
    // kept through "epoch-changed" and then applied.)
    for (const epoch of [b.epoch, a.epoch]) {
      const res = await send(
        b,
        syncRequest(epoch, { householdId: a.id, deviceId: "phone-a", operations: [queued] }),
        asked,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ kind: "wrong-household", householdId: b.id });
    }
    expect(JSON.stringify(await rowsOf(b.id))).toBe(beforeB);
    expect(JSON.stringify(await rowsOf(a.id))).toBe(beforeA);
    expect(asked).toEqual([]);
  });

  test("the same holds the other way round", async () => {
    const { a, b } = await twoHouseholds();
    const queued = op.addTyped("phone-b", NOW, "add-b1", "item-b1", "Blueberry tart");
    const asked: string[] = [];
    const res = await send(
      a,
      syncRequest(b.epoch, { householdId: b.id, deviceId: "phone-b", operations: [queued] }),
      asked,
    );
    expect(await res.json()).toEqual({ kind: "wrong-household", householdId: a.id });
    expect((await rowsOf(a.id)).adds).toEqual([]);
    expect((await rowsOf(b.id)).adds).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("an empty id (a phone not yet bound) is told the caller's own id, and nothing is applied", async () => {
    const { a } = await twoHouseholds();
    const queued = op.addTyped("phone-x", NOW, "add-x1", "item-x1", "Oat milk");
    const asked: string[] = [];
    const res = await send(
      a,
      syncRequest(a.epoch, { householdId: "", deviceId: "phone-x", operations: [queued] }),
      asked,
    );
    expect(await res.json()).toEqual({ kind: "wrong-household", householdId: a.id });
    expect((await rowsOf(a.id)).adds).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("an id that names a household that does not exist is the same answer", async () => {
    const { a } = await twoHouseholds();
    const asked: string[] = [];
    const res = await send(a, syncRequest(a.epoch, { householdId: "no-such-household" }), asked);
    expect(await res.json()).toEqual({ kind: "wrong-household", householdId: a.id });
    expect(asked).toEqual([]);
  });

  test("the caller's own id is served as before, and the object is asked for exactly once", async () => {
    const { a } = await twoHouseholds();
    const queued = op.addTyped("phone-a", NOW, "add-a1", "item-a1", "Apricot jam");
    const asked: string[] = [];
    const res = await send(
      a,
      syncRequest(a.epoch, { householdId: a.id, deviceId: "phone-a", operations: [queued] }),
      asked,
    );
    const body = (await res.json()) as SyncResponse;
    expect(body.kind).toBe("ok");
    expect(asked).toEqual([a.id]);
    expect((await rowsOf(a.id)).adds).toHaveLength(1);
  });
});

describe("the order of the checks", () => {
  test("a phone below the floor is told to update even if it names the wrong household", async () => {
    const { a, b } = await twoHouseholds();
    const asked: string[] = [];
    const res = await send(b, { protocol: 3, epoch: a.epoch, householdId: a.id }, asked);
    expect(await res.json()).toEqual({ kind: "update-required", minProtocol: PROTOCOL_VERSION });
    expect(asked).toEqual([]);
  });

  test("a protocol 3 request (it has no household id) is told to update and applies nothing", async () => {
    const { a } = await twoHouseholds();
    const queued = op.addTyped("phone-a", NOW, "add-a1", "item-a1", "Apricot jam");
    const { householdId: _omitted, ...old } = syncRequest(a.epoch, {
      protocol: 3,
      operations: [queued],
    });
    const asked: string[] = [];
    const res = await send(a, old, asked);
    expect(await res.json()).toEqual({ kind: "update-required", minProtocol: 4 });
    expect((await rowsOf(a.id)).log).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("a malformed envelope is a 400 before the household is compared", async () => {
    const { a, b } = await twoHouseholds();
    const asked: string[] = [];
    const res = await send(
      b,
      { ...syncRequest(a.epoch, { householdId: a.id }), cursor: -1 },
      asked,
    );
    expect(res.status).toBe(400);
    expect(asked).toEqual([]);
  });

  test("a body over the cap is still too-large, whatever it names", async () => {
    const { a, b } = await twoHouseholds();
    const res = await call("/api/sync", {
      cookie: b.cookie,
      env: NO_LIST,
      rawBody: JSON.stringify({
        ...syncRequest(a.epoch, { householdId: a.id }),
        pad: "x".repeat(MAX_REQUEST_BYTES),
      }),
      headers: { "content-type": "application/json" },
    });
    expect(await res.json()).toEqual({ kind: "too-large", maxBodyBytes: MAX_REQUEST_BYTES });
  });
});

describe("the id's shape (protocol 4)", () => {
  const cases: Array<[string, unknown]> = [
    ["missing", undefined],
    ["a number", 7],
    ["null", null],
    ["an array", ["a"]],
    ["over-long", "h".repeat(65)],
    ["a path", "../household"],
    ["with a space", "my household"],
    ["with markup", "<b>"],
  ];
  for (const [label, value] of cases) {
    test(`${label} is a 400`, async () => {
      const { a } = await twoHouseholds();
      const body: Record<string, unknown> = { ...syncRequest(a.epoch) };
      if (value === undefined) delete body.householdId;
      else body.householdId = value;
      const asked: string[] = [];
      const res = await send(a, body, asked);
      expect(res.status).toBe(400);
      expect(asked).toEqual([]);
    });
  }

  test("the first household's id is an ordinary id", async () => {
    expect(FIRST_HOUSEHOLD_ID).toBe("household");
  });
});

describe("the comparison is exact", () => {
  test("an id that differs from the caller's own only in letter case is wrong-household and reaches no object", async () => {
    const { a } = await twoHouseholds();
    const swapped = a.id.replace(/[a-z]/gi, (ch) =>
      ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
    );
    expect(swapped).not.toBe(a.id);
    const asked: string[] = [];
    const res = await send(a, syncRequest(a.epoch, { householdId: swapped }), asked);
    expect(await res.json()).toEqual({ kind: "wrong-household", householdId: a.id });
    expect(asked).toEqual([]);
  });

  test("the answer is logged with the caller's own household and nothing the request carried", async () => {
    const { a, b } = await twoHouseholds();
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await send(b, syncRequest(a.epoch, { householdId: a.id, deviceId: "phone-a" }));
    } finally {
      console.log = original;
    }
    const ours = lines.filter((line) => line.includes("wrong-household"));
    expect(ours).toEqual([
      JSON.stringify({ event: "sync", kind: "wrong-household", household: b.id }),
    ]);
    expect(a.id).not.toBe(b.id);
  });
});
