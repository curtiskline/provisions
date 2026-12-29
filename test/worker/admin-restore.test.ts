// household/restore-to: put ONE household's list back to an earlier moment.
//
// The point-in-time-recovery calls do not exist in the test runtime, so most of this runs through a
// fake of the three storage calls (the seam on the object) and a fake of the steps (for the order).
// The one thing the real runtime shows is that it says "unavailable" cleanly and changes nothing.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type CheckSummary,
  CLOCK_SLACK_MS,
  type PitrStorage,
  parseIsoWithOffset,
  parseRestoreRequest,
  RESTORE_WINDOW_MS,
  type RestoreSteps,
  runRestore,
  summarizeCheck,
} from "../../worker/household-restore.ts";
import { createHousehold } from "../../worker/households.ts";
import { op } from "../shared/op-helpers.ts";
import { admin } from "./admin-helpers.ts";
import { makeReady, resetDatabase, resetHousehold, syncRequest } from "./helpers.ts";

resetDatabase();
resetHousehold();

const NO_LIST = { ALLOWED_EMAILS: "" };
const NOW = Date.now();
const TARGET = "0000007b-0000b26e-00001538-0c3e87bb37b3db5cc52eedb93cd3b96b";
const UNDO = "0000007c-0000b26f-00001539-1d4f98cc48c4ec6dd63ffeb4ce4cc4a7";
const AT = (ms: number) => new Date(ms).toISOString();

// ---- parsing ------------------------------------------------------------------------------------

describe("what the operator may ask for", () => {
  test("a time needs an offset or Z, and impossible dates are refused, not rolled over", () => {
    expect(parseIsoWithOffset("2026-12-24T14:00:00Z")).toBe(Date.UTC(2026, 11, 24, 14));
    expect(parseIsoWithOffset("2026-12-24T14:00:00-07:00")).toBe(Date.UTC(2026, 11, 24, 21));
    expect(parseIsoWithOffset("2026-12-24T14:00+05:30")).toBe(Date.UTC(2026, 11, 24, 8, 30));
    for (const bad of [
      "2026-12-24T14:00:00",
      "2026-12-24",
      "2026-12-24 14:00:00Z",
      "2026-02-30T10:00:00Z",
      "2026-12-24T25:00:00Z",
      "2026-12-24T10:60:00Z",
      "yesterday",
      "",
      7,
      null,
    ]) {
      expect(parseIsoWithOffset(bad), String(bad)).toBeNull();
    }
  });

  test("exactly one of time and bookmark; the bounds are the clock slack and 30 days", () => {
    const ok = (body: Record<string, unknown>) => parseRestoreRequest(body, NOW);
    expect(ok({ time: AT(NOW - 3_600_000) })).toEqual({
      ok: true,
      target: { time: NOW - 3_600_000 },
    });
    expect(ok({ bookmark: TARGET })).toEqual({ ok: true, target: { bookmark: TARGET } });
    expect(ok({})).toEqual({ ok: false, error: "target_required" });
    expect(ok({ time: AT(NOW - 1000), bookmark: TARGET })).toEqual({
      ok: false,
      error: "target_required",
    });
    expect(ok({ time: AT(NOW + CLOCK_SLACK_MS + 5000) })).toEqual({
      ok: false,
      error: "time_in_future",
    });
    // A little ahead is a clock difference: it is moved back to now.
    expect(ok({ time: AT(NOW + 30_000) })).toEqual({ ok: true, target: { time: NOW } });
    expect(ok({ time: AT(NOW - RESTORE_WINDOW_MS - 60_000) })).toEqual({
      ok: false,
      error: "time_too_old",
    });
    expect(ok({ time: "2026-12-24T14:00:00" })).toEqual({ ok: false, error: "invalid_time" });
    for (const bookmark of [
      "",
      "abc",
      "../../etc",
      `${TARGET};drop`,
      `${TARGET} `,
      "g".repeat(40),
    ]) {
      expect(ok({ bookmark }), bookmark).toEqual({ ok: false, error: "invalid_bookmark" });
    }
    expect(ok({ bookmark: TARGET, extra: 1 })).toEqual({ ok: false, error: "bad_request" });
  });
});

// ---- the order of the steps ---------------------------------------------------------------------

const SUMMARY: CheckSummary = { checked: 3, violations: 0, counts: {} };

function fakeSteps(log: string[], overrides: Partial<RestoreSteps> = {}): RestoreSteps {
  return {
    schedule: async () => {
      log.push("schedule");
      return { ok: true, target: TARGET, undo: UNDO, instance: "before" };
    },
    restart: async () => {
      log.push("restart");
      throw new Error("restore-restart");
    },
    wake: async () => {
      log.push("wake");
      return { ok: true, instance: "after" };
    },
    newEpoch: async () => {
      log.push("epoch");
      return { ok: true, epoch: "new-epoch" };
    },
    check: async () => {
      log.push("check");
      return SUMMARY;
    },
    ...overrides,
  };
}

describe("the steps of a restore", () => {
  test("schedule, restart, wake, new epoch, check, in that order, answering both bookmarks", async () => {
    const log: string[] = [];
    const outcome = await runRestore(fakeSteps(log), { time: NOW });
    expect(log).toEqual(["schedule", "restart", "wake", "epoch", "check"]);
    expect(outcome).toEqual({
      kind: "done",
      target: TARGET,
      undo: UNDO,
      epoch: "new-epoch",
      check: SUMMARY,
    });
  });

  test("unavailable: nothing else runs", async () => {
    const log: string[] = [];
    const outcome = await runRestore(
      fakeSteps(log, {
        schedule: async () => {
          log.push("schedule");
          return { ok: false, error: "unavailable" };
        },
      }),
      { time: NOW },
    );
    expect(outcome).toEqual({ kind: "unavailable" });
    expect(log).toEqual(["schedule"]);
  });

  test("a failed schedule, thrown or answered, runs nothing after it", async () => {
    for (const schedule of [
      async () => ({ ok: false as const, error: "internal" as const }),
      async () => {
        throw new Error("boom");
      },
    ]) {
      const log: string[] = [];
      const outcome = await runRestore(
        fakeSteps(log, {
          schedule: async () => {
            log.push("schedule");
            return schedule();
          },
        }),
        { time: NOW },
      );
      expect(outcome).toEqual({ kind: "not-scheduled" });
      expect(log).toEqual(["schedule"]);
    }
  });

  test("a failure after the restore was scheduled still carries undo, naming the step", async () => {
    const cases: [string, Partial<RestoreSteps>, string][] = [
      ["wake", { wake: async () => ({ ok: false, error: "unavailable" }) }, "wake"],
      [
        "wake thrown",
        {
          wake: async () => {
            throw new Error("x");
          },
        },
        "wake",
      ],
      ["epoch", { newEpoch: async () => ({ ok: false, error: "not_ready" }) }, "epoch"],
      [
        "epoch thrown",
        {
          newEpoch: async () => {
            throw new Error("x");
          },
        },
        "epoch",
      ],
      ["check", { check: async () => null }, "check"],
      [
        "check thrown",
        {
          check: async () => {
            throw new Error("x");
          },
        },
        "check",
      ],
      ["not restarted", { wake: async () => ({ ok: true, instance: "before" }) }, "restart"],
    ];
    for (const [name, overrides, failed] of cases) {
      const outcome = await runRestore(fakeSteps([], overrides), { time: NOW });
      expect(outcome, name).toMatchObject({ kind: "partial", failed, target: TARGET, undo: UNDO });
    }
  });

  test("a check that fails still reports the new epoch the household was given", async () => {
    const outcome = await runRestore(fakeSteps([], { check: async () => null }), { time: NOW });
    expect(outcome).toMatchObject({ kind: "partial", failed: "check", epoch: "new-epoch" });
  });

  test("a restart that resolves, or fails some other way, is judged by the object that answers", async () => {
    const resolved = await runRestore(fakeSteps([], { restart: async () => undefined }), {
      time: NOW,
    });
    expect(resolved.kind).toBe("done");
    const odd = await runRestore(
      fakeSteps([], {
        restart: async () => {
          throw new TypeError("some other wording");
        },
      }),
      { time: NOW },
    );
    expect(odd.kind).toBe("done");
  });

  test("the check summary totals every page and stops on a cursor that loops", async () => {
    const pages = [
      {
        phase: "items",
        checked: 2,
        counts: { a: 1 },
        ids: {},
        next: { phase: "pointers", after: "" },
      },
      { phase: "pointers", checked: 1, counts: { a: 2, b: 1 }, ids: {}, next: null },
    ];
    let n = 0;
    expect(await summarizeCheck(async () => pages[n++] as never)).toEqual({
      checked: 3,
      violations: 4,
      counts: { a: 3, b: 1 },
    });
    const loop = {
      phase: "items",
      checked: 0,
      counts: {},
      ids: {},
      next: { phase: "items", after: "" },
    };
    expect(await summarizeCheck(async () => loop as never)).toBeNull();
    expect(await summarizeCheck(async () => ({ error: "internal" }))).toBeNull();
  });
});

// ---- the route ----------------------------------------------------------------------------------

/** The namespace, recording every name the Worker asks for (and every other way in). */
function recording(asked: string[]) {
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

interface Setup {
  id: string;
  other: string;
  asked: string[];
  settings: Record<string, unknown>;
}

async function setup(): Promise<Setup> {
  const made: string[] = [];
  for (const [name, email] of [
    ["Alder Family", "alder-owner@example.com"],
    ["Birch Family", "birch-owner@example.com"],
  ] as const) {
    const result = await createHousehold(env.DB, name, [email], "");
    if (result.outcome !== "created") throw new Error(result.outcome);
    made.push(result.id);
  }
  const [id, other] = made as [string, string];
  const asked: string[] = [];
  return { id, other, asked, settings: { ...NO_LIST, HOUSEHOLD: recording(asked) } };
}

const restoreTo = (s: Setup, body: unknown, query = s.id) =>
  admin(`/household/restore-to?household=${query}`, body, { env: s.settings as never });

/** A fake of the storage calls, recording every call. */
function fakePitr(log: string[], options: { unavailable?: boolean } = {}): PitrStorage {
  return {
    getCurrentBookmark: async () => {
      log.push("current");
      return UNDO;
    },
    getBookmarkForTime: async (time) => {
      log.push(`for-time:${typeof time === "number" ? time : time.getTime()}`);
      if (options.unavailable) throw new Error("getBookmarkForTime is not supported here");
      return TARGET;
    },
    onNextSessionRestoreBookmark: async (bookmark) => {
      log.push(`schedule:${bookmark}`);
      return UNDO;
    },
  };
}

/**
 * Substitutes the storage calls and the restart. A real abort would end the test run, so the fake
 * restart does what an abort does that matters here: the next call finds a NEW running instance
 * (a new instance id) over the same storage. (It does not throw: a throw inside the test pool's
 * object is reported as an uncaught exception. The abort's own rejection is covered by the tests of
 * the steps, which throw it.)
 */
async function useFake(id: string, pitr: PitrStorage, log: string[] = []) {
  await runInDurableObject(env.HOUSEHOLD.getByName(id), (instance) => {
    instance.pitr = pitr;
    instance.restartSelf = () => {
      log.push("restart");
      (instance as unknown as { instanceId: string }).instanceId = crypto.randomUUID();
    };
  });
}

let logged: string[];
beforeEach(() => {
  logged = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

describe("household/restore-to refuses before the object is reached", () => {
  const refusals: [string, (s: Setup) => unknown, string][] = [
    [
      "a future time",
      (s) => ({ time: AT(Date.now() + 3_600_000), confirm: s.id }),
      "time_in_future",
    ],
    [
      "31 days back",
      (s) => ({ time: AT(Date.now() - 31 * 86_400_000), confirm: s.id }),
      "time_too_old",
    ],
    ["an unparseable time", (s) => ({ time: "not a time", confirm: s.id }), "invalid_time"],
    [
      "a time with no offset",
      (s) => ({ time: "2026-12-24T14:00:00", confirm: s.id }),
      "invalid_time",
    ],
    [
      "a time and a bookmark",
      (s) => ({ time: AT(Date.now() - 1000), bookmark: TARGET, confirm: s.id }),
      "target_required",
    ],
    ["neither", (s) => ({ confirm: s.id }), "target_required"],
    ["a malformed bookmark", (s) => ({ bookmark: "x; DROP", confirm: s.id }), "invalid_bookmark"],
    ["no confirm", () => ({ bookmark: TARGET }), "confirm_mismatch"],
    [
      "the other household's id as confirm",
      (s) => ({ bookmark: TARGET, confirm: s.other }),
      "confirm_mismatch",
    ],
  ];

  test.each(refusals)("%s", async (_name, body, error) => {
    const s = await setup();
    const res = await restoreTo(s, body(s));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(s.asked, "the namespace was not asked for anything").toEqual([]);
    expect(logged.filter((l) => l.includes("household-restore-to"))).toEqual([]);
  });

  test("an unknown household and a malformed one are refused as for every household route", async () => {
    const s = await setup();
    expect((await restoreTo(s, { bookmark: TARGET, confirm: "nope" }, "no-such-one")).status).toBe(
      404,
    );
    expect((await restoreTo(s, { bookmark: TARGET, confirm: "x" }, "BAD ID!")).status).toBe(400);
    expect(s.asked).toEqual([]);
  });
});

describe("household/restore-to in the real test runtime (no recovery available)", () => {
  test("answers 501 cleanly and the household's data and epoch are untouched", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    await stub.sync(
      syncRequest(epoch, {
        operations: [op.addTyped("device-a", NOW, "add-1", "item-1", "Apricot jam")],
      }),
      NOW,
      100,
    );
    const before = JSON.stringify(await stub.adminExportPage({ table: "items", after: "" }));
    const status = await stub.adminStatus();

    for (const body of [
      { time: AT(Date.now() - 3_600_000), confirm: s.id },
      { bookmark: TARGET, confirm: s.id },
    ]) {
      const res = await restoreTo(s, body);
      expect(res.status).toBe(501);
      expect(await res.json()).toEqual({ error: "point_in_time_recovery_unavailable" });
    }
    expect(JSON.stringify(await stub.adminExportPage({ table: "items", after: "" }))).toBe(before);
    expect(await stub.adminStatus()).toEqual(status);
    expect(new Set(s.asked)).toEqual(new Set([s.id]));
    const lines = logged.filter((l) => l.includes("household-restore-to"));
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { event: "admin", action: "household-restore-to", household: s.id, outcome: "unavailable" },
      { event: "admin", action: "household-restore-to", household: s.id, outcome: "unavailable" },
    ]);
  });
});

describe("household/restore-to with the storage calls faked", () => {
  test("a time is turned into a bookmark, the restore is scheduled, the object restarts and gets a new epoch", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    const log: string[] = [];
    await useFake(s.id, fakePitr(log), log);
    const at = Date.now() - 3_600_000;

    const res = await restoreTo(s, { time: AT(at), confirm: s.id });
    expect(res.status).toBe(200);
    const answer = (await res.json()) as {
      household: string;
      target: string;
      undo: string;
      epoch: string;
      check: CheckSummary;
    };
    expect(log).toEqual([`for-time:${at}`, `schedule:${TARGET}`, "restart"]);
    expect(answer).toMatchObject({ household: s.id, target: TARGET, undo: UNDO });
    expect(answer.epoch).not.toBe(epoch);
    expect(answer.check).toEqual({ checked: 0, violations: 0, counts: {} });
    expect(await stub.adminStatus()).toMatchObject({ state: "ready", epoch: answer.epoch });
    // Only the named household's object was asked for.
    expect(new Set(s.asked)).toEqual(new Set([s.id]));
    // Exactly one log line: the household, the outcome and the two bookmarks.
    const lines = logged
      .filter((l) => l.includes("household-restore-to"))
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        event: "admin",
        action: "household-restore-to",
        household: s.id,
        outcome: "done",
        target: TARGET,
        undo: UNDO,
      },
    ]);
  });

  test("a bookmark is used as given, without asking for a time", async () => {
    const s = await setup();
    await makeReady(env.HOUSEHOLD.getByName(s.id));
    const log: string[] = [];
    await useFake(s.id, fakePitr(log), log);
    const res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    expect(res.status).toBe(200);
    expect(log).toEqual([`schedule:${TARGET}`, "restart"]);
  });

  test("unavailable from the storage: 501, nothing scheduled, no restart, epoch unchanged", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    const log: string[] = [];
    await useFake(s.id, fakePitr(log, { unavailable: true }), log);
    const res = await restoreTo(s, { time: AT(Date.now() - 1000), confirm: s.id });
    expect(res.status).toBe(501);
    expect(log.some((entry) => entry.startsWith("schedule"))).toBe(false);
    expect(log).not.toContain("restart");
    // Still the same running object (it was not restarted), still the same epoch.
    expect(await stub.adminStatus()).toMatchObject({ epoch });
  });

  test("a failure after the restore was scheduled still answers with undo, and names the step", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    await makeReady(stub);
    // The list is mid-import at the "restored" state, so it cannot be given an epoch.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET state = 'importing'");
    });
    await useFake(s.id, fakePitr([]));
    const res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "restore_incomplete",
      failed: "epoch",
      reason: "not_ready",
      household: s.id,
      target: TARGET,
      undo: UNDO,
    });
    const lines = logged
      .filter((l) => l.includes("household-restore-to"))
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        event: "admin",
        action: "household-restore-to",
        household: s.id,
        outcome: "failed-epoch",
        target: TARGET,
        undo: UNDO,
      },
    ]);
  });

  test("the log line holds no address and no name", async () => {
    const s = await setup();
    await makeReady(env.HOUSEHOLD.getByName(s.id));
    await useFake(s.id, fakePitr([]));
    await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    const text = logged.join("\n");
    expect(text).toContain("household-restore-to");
    expect(text).not.toContain("example.com");
    expect(text).not.toContain("Alder");
  });

  test("a phone sees a new epoch, drops its rows and pulls the list again", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    await useFake(s.id, fakePitr([]));
    const res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    const { epoch: next } = (await res.json()) as { epoch: string };
    const phone = await stub.sync(syncRequest(epoch), NOW, 100);
    expect(phone).toEqual({ kind: "epoch-changed", epoch: next });
  });
});
