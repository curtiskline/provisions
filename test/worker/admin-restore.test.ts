// household/restore-to: put ONE household's list back to an earlier moment.
//
// The point-in-time-recovery calls do not exist in the test runtime, so most of this runs through a
// fake of the three storage calls (the seam on the object) and a fake of the steps (for the order).
// The one thing the real runtime shows is that it says "unavailable" cleanly and changes nothing.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  BEFORE_HISTORY_MESSAGE,
  BOOKMARK_REFUSED_MESSAGE,
  CLOCK_SLACK_MS,
  isUnavailable,
  type PitrStorage,
  PitrUnavailable,
  parseIsoWithOffset,
  parseRestoreRequest,
  RESTORE_WINDOW_MS,
  type RestoreSteps,
  runRestore,
  WAKE_RETRY_DELAYS_MS,
} from "../../worker/household-restore.ts";
import { createHousehold } from "../../worker/households.ts";
import { op } from "../shared/op-helpers.ts";
import { admin } from "./admin-helpers.ts";
import {
  freshHousehold,
  makeReady,
  resetDatabase,
  resetHousehold,
  syncRequest,
} from "./helpers.ts";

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

function fakeSteps(log: string[], overrides: Partial<RestoreSteps> = {}): RestoreSteps {
  return {
    schedule: async () => {
      log.push("schedule");
      return { ok: true, target: TARGET, undo: UNDO, instance: "before" };
    },
    scheduled: () => {
      log.push("scheduled-logged");
    },
    restart: async () => {
      log.push("restart");
      throw new Error("restore-restart");
    },
    sleep: async (ms) => {
      log.push(`sleep:${ms}`);
    },
    wake: async () => {
      log.push("wake");
      return { ok: true, instance: "after" };
    },
    newEpoch: async () => {
      log.push("epoch");
      return { ok: true, epoch: "new-epoch" };
    },
    ...overrides,
  };
}

describe("the steps of a restore", () => {
  test("schedule, log the bookmarks, restart, wake, new epoch, in that order, answering both bookmarks", async () => {
    const log: string[] = [];
    const outcome = await runRestore(fakeSteps(log), { time: NOW });
    expect(log).toEqual(["schedule", "scheduled-logged", "restart", "wake", "epoch"]);
    expect(outcome).toEqual({ kind: "done", target: TARGET, undo: UNDO, epoch: "new-epoch" });
  });

  test("a logging failure does not stop a restore that is scheduled", async () => {
    const outcome = await runRestore(
      fakeSteps([], {
        scheduled: () => {
          throw new Error("log failed");
        },
      }),
      { time: NOW },
    );
    expect(outcome.kind).toBe("done");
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

  test("a schedule the object answered as failed is not-scheduled; one that threw is unknown; nothing runs after either", async () => {
    const cases: [() => Promise<never | { ok: false; error: "internal" | "unknown" }>, string][] = [
      [async () => ({ ok: false, error: "internal" }), "not-scheduled"],
      [async () => ({ ok: false, error: "unknown" }), "schedule-unknown"],
      [
        async () => {
          throw new Error("boom");
        },
        "schedule-unknown",
      ],
    ];
    for (const [schedule, kind] of cases) {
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
      expect(outcome, kind).toEqual({ kind });
      expect(log).toEqual(["schedule"]);
    }
  });

  test("the two refusals from the object end the restore at once: nothing else runs, no undo", async () => {
    for (const error of ["before-history", "bookmark-refused"] as const) {
      const log: string[] = [];
      const outcome = await runRestore(
        fakeSteps(log, {
          schedule: async () => {
            log.push("schedule");
            return { ok: false, error };
          },
        }),
        { time: NOW },
      );
      expect(outcome, error).toEqual({ kind: error });
      expect(log, error).toEqual(["schedule"]);
    }
  });

  test("a thrown error of a later step carries the platform's message, cut to 300 characters, for the log", async () => {
    const long = "x".repeat(500);
    const wake = await runRestore(
      fakeSteps([], {
        wake: async () => {
          throw new Error(long);
        },
      }),
      { time: NOW },
    );
    expect(wake).toMatchObject({ kind: "partial", failed: "restart", reason: "Error" });
    expect((wake as { message?: string }).message).toBe("x".repeat(300));
    const epoch = await runRestore(
      fakeSteps([], {
        newEpoch: async () => {
          throw new Error("rpc broke");
        },
      }),
      { time: NOW },
    );
    expect(epoch).toMatchObject({ kind: "partial", failed: "epoch", message: "rpc broke" });
    // A coded answer (not a throw) has no message.
    const coded = await runRestore(
      fakeSteps([], { newEpoch: async () => ({ ok: false, error: "not_ready" }) }),
      { time: NOW },
    );
    expect(coded).not.toHaveProperty("message");
  });

  test("a failure after the restore was scheduled still carries undo, naming the step", async () => {
    const cases: [string, Partial<RestoreSteps>, string][] = [
      ["wake not ok", { wake: async () => ({ ok: false, error: "unavailable" }) }, "wake"],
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
      ["never restarted", { wake: async () => ({ ok: true, instance: "before" }) }, "restart"],
      [
        "wake always throws",
        {
          wake: async () => {
            throw new Error("x");
          },
        },
        "restart",
      ],
    ];
    for (const [name, overrides, failed] of cases) {
      const outcome = await runRestore(fakeSteps([], overrides), { time: NOW });
      expect(outcome, name).toMatchObject({ kind: "partial", failed, target: TARGET, undo: UNDO });
    }
  });

  test("the wake is tried again after 250, 500 and 1000 ms, and then the step is restart", async () => {
    const log: string[] = [];
    const outcome = await runRestore(
      fakeSteps(log, { wake: async () => ({ ok: true, instance: "before" }) }),
      { time: NOW },
    );
    expect(log.filter((entry) => entry.startsWith("sleep"))).toEqual([
      "sleep:250",
      "sleep:500",
      "sleep:1000",
    ]);
    expect(outcome).toMatchObject({ kind: "partial", failed: "restart", undo: UNDO });
    expect(log).not.toContain("epoch");
  });

  test("a wake that lands on the old instance or throws, then succeeds, carries on", async () => {
    const answers: (() => Promise<{ ok: true; instance: string }>)[] = [
      async () => ({ ok: true, instance: "before" }),
      async () => {
        throw new Error("reset");
      },
      async () => ({ ok: true, instance: "after" }),
    ];
    const log: string[] = [];
    const outcome = await runRestore(
      fakeSteps(log, { wake: async () => (answers.shift() as () => Promise<never>)() }),
      { time: NOW },
    );
    expect(outcome.kind).toBe("done");
    expect(log.filter((entry) => entry.startsWith("sleep"))).toEqual(["sleep:250", "sleep:500"]);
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
});

describe("what counts as 'no recovery on this runtime'", () => {
  test("only the local runtime's own message and this code's own error", () => {
    expect(
      isUnavailable(
        new Error(
          "This Durable Object's storage back-end does not implement point-in-time recovery.",
        ),
      ),
    ).toBe(true);
    expect(isUnavailable(new PitrUnavailable())).toBe(true);
    for (const message of [
      "point-in-time recovery is not available for this object",
      "operation not supported",
      "not implemented",
      "Durable Object storage is unavailable",
      "bookmark is too old",
    ]) {
      expect(isUnavailable(new Error(message)), message).toBe(false);
    }
    expect(isUnavailable("does not implement point-in-time recovery")).toBe(false);
    expect(isUnavailable(undefined)).toBe(false);
  });

  test("a real-looking failure from the storage is a failed schedule, not 'unavailable'", async () => {
    const stub = freshHousehold();
    await runInDurableObject(stub, (instance) => {
      instance.pitr = {
        getCurrentBookmark: async () => UNDO,
        getBookmarkForTime: async () => {
          throw new Error("point-in-time recovery is not available right now");
        },
        onNextSessionRestoreBookmark: async () => UNDO,
      };
    });
    expect(await stub.adminScheduleRestore({ time: Date.now() })).toEqual({
      ok: false,
      error: "internal",
    });
  });

  test("a failure of the scheduling call itself is unknown, not a plain failure", async () => {
    const stub = freshHousehold();
    await runInDurableObject(stub, (instance) => {
      instance.pitr = {
        getCurrentBookmark: async () => UNDO,
        getBookmarkForTime: async () => TARGET,
        onNextSessionRestoreBookmark: async () => {
          throw new Error("connection reset");
        },
      };
    });
    expect(await stub.adminScheduleRestore({ time: Date.now() })).toEqual({
      ok: false,
      error: "unknown",
    });
  });
});

describe("the two refusals of Cloudflare's own, at the object", () => {
  /** A fake whose two scheduling calls throw what is given (or answer as usual). */
  async function schedule(
    target: { time: number } | { bookmark: string },
    forTime: unknown,
    onNext: unknown,
  ) {
    const stub = freshHousehold();
    await runInDurableObject(stub, (instance) => {
      instance.pitr = {
        getCurrentBookmark: async () => UNDO,
        getBookmarkForTime: async () => {
          if (forTime !== undefined) throw forTime;
          return TARGET;
        },
        onNextSessionRestoreBookmark: async () => {
          if (onNext !== undefined) throw onNext;
          return UNDO;
        },
      };
    });
    return stub.adminScheduleRestore(target);
  }

  test("the exact message from getBookmarkForTime is before-history, wherever it sits in the text", async () => {
    for (const message of [
      BEFORE_HISTORY_MESSAGE,
      `Error: ${BEFORE_HISTORY_MESSAGE} (extra words)`,
    ]) {
      expect(await schedule({ time: Date.now() }, new Error(message), undefined)).toEqual({
        ok: false,
        error: "before-history",
      });
    }
  });

  test("the exact message from onNextSessionRestoreBookmark is bookmark-refused, for a time and for a bookmark", async () => {
    for (const target of [{ time: Date.now() }, { bookmark: TARGET }]) {
      expect(await schedule(target, undefined, new Error(BOOKMARK_REFUSED_MESSAGE))).toEqual({
        ok: false,
        error: "bookmark-refused",
      });
    }
  });

  test("near misses, the other call's message, a non-Error and another Error all stay conservative", async () => {
    const near = [
      "Requested time is before this database existed",
      "requested time is before this database existed.",
      "Bookmark is not valid",
      "Bookmark is not valid for this object",
      "time is before this database existed.",
    ];
    for (const message of near) {
      expect(await schedule({ time: Date.now() }, new Error(message), undefined), message).toEqual({
        ok: false,
        error: "internal",
      });
      expect(await schedule({ bookmark: TARGET }, undefined, new Error(message)), message).toEqual({
        ok: false,
        error: "unknown",
      });
    }
    // Each call recognises only its own refusal.
    expect(
      await schedule({ time: Date.now() }, new Error(BOOKMARK_REFUSED_MESSAGE), undefined),
    ).toEqual({ ok: false, error: "internal" });
    expect(
      await schedule({ bookmark: TARGET }, undefined, new Error(BEFORE_HISTORY_MESSAGE)),
    ).toEqual({ ok: false, error: "unknown" });
    // A thrown string is not an Error, whatever it says.
    expect(await schedule({ time: Date.now() }, BEFORE_HISTORY_MESSAGE, undefined)).toEqual({
      ok: false,
      error: "internal",
    });
    expect(await schedule({ bookmark: TARGET }, undefined, BOOKMARK_REFUSED_MESSAGE)).toEqual({
      ok: false,
      error: "unknown",
    });
  });

  test("the log line carries the error's name and the platform's message, cut to 300 characters", async () => {
    await schedule({ time: Date.now() }, new Error(BEFORE_HISTORY_MESSAGE), undefined);
    await schedule({ bookmark: TARGET }, undefined, new RangeError("y".repeat(400)));
    const lines = logged.filter((l) => l.includes("restore-schedule")).map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      event: "admin.error",
      action: "restore-schedule",
      what: "Error",
      message: BEFORE_HISTORY_MESSAGE,
    });
    expect(lines[1]).toMatchObject({ what: "RangeError", message: "y".repeat(300) });
    // A thrown non-Error has a name of "other" and no message.
    await schedule({ time: Date.now() }, "plain text", undefined);
    const last = JSON.parse(logged.filter((l) => l.includes("restore-schedule")).at(-1) as string);
    expect(last.what).toBe("other");
    expect(last).not.toHaveProperty("message");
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
function fakePitr(
  log: string[],
  options: { unavailable?: boolean; forTimeThrows?: boolean; scheduleThrows?: boolean } = {},
): PitrStorage {
  return {
    getCurrentBookmark: async () => {
      log.push("current");
      return UNDO;
    },
    getBookmarkForTime: async (time) => {
      log.push(`for-time:${typeof time === "number" ? time : time.getTime()}`);
      if (options.unavailable) {
        throw new Error(
          "This Durable Object's storage back-end does not implement point-in-time recovery.",
        );
      }
      if (options.forTimeThrows) throw new Error("bookmark is outside the window");
      return TARGET;
    },
    onNextSessionRestoreBookmark: async (bookmark) => {
      log.push(`schedule:${bookmark}`);
      if (options.scheduleThrows) throw new Error("connection reset");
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
    const otherStub = env.HOUSEHOLD.getByName(s.other);
    const otherEpoch = await makeReady(otherStub);
    await otherStub.sync(
      syncRequest(otherEpoch, {
        operations: [op.addTyped("device-b", NOW, "add-b", "item-b", "Blueberry tart")],
      }),
      NOW,
      100,
    );
    const otherBefore = JSON.stringify([
      await otherStub.adminStatus(),
      await otherStub.adminExportPage({ table: "items", after: "" }),
    ]);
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
    };
    expect(log).toEqual([`for-time:${at}`, `schedule:${TARGET}`, "restart"]);
    expect(answer).toMatchObject({ household: s.id, target: TARGET, undo: UNDO });
    expect(answer.epoch).not.toBe(epoch);
    expect(Object.keys(answer).sort()).toEqual(["epoch", "household", "target", "undo"]);
    expect(await stub.adminStatus()).toMatchObject({ state: "ready", epoch: answer.epoch });
    // Only the named household's object was asked for.
    expect(new Set(s.asked)).toEqual(new Set([s.id]));
    // The other household's rows and epoch are exactly as they were.
    expect(
      JSON.stringify([
        await otherStub.adminStatus(),
        await otherStub.adminExportPage({ table: "items", after: "" }),
      ]),
    ).toBe(otherBefore);
    // Two log lines: one as soon as the bookmarks exist, one at the end. Household, outcome, bookmarks.
    const lines = logged
      .filter((l) => l.includes("household-restore-to"))
      .map((l) => JSON.parse(l));
    const line = (outcome: string) => ({
      event: "admin",
      action: "household-restore-to",
      household: s.id,
      outcome,
      target: TARGET,
      undo: UNDO,
    });
    expect(lines).toEqual([line("scheduled"), line("done")]);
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
    const line = (outcome: string) => ({
      event: "admin",
      action: "household-restore-to",
      household: s.id,
      outcome,
      target: TARGET,
      undo: UNDO,
    });
    expect(lines).toEqual([line("scheduled"), line("failed-epoch")]);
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

describe("household/restore-to when the schedule step fails", () => {
  test("the object answering that it did not schedule is not_scheduled, with no restart and no scheduled line", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    const log: string[] = [];
    await useFake(s.id, fakePitr(log, { forTimeThrows: true }), log);
    const res = await restoreTo(s, { time: AT(Date.now() - 1000), confirm: s.id });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "not_scheduled" });
    expect(log).not.toContain("restart");
    expect(await stub.adminStatus()).toMatchObject({ epoch });
    const outcomes = logged
      .filter((l) => l.includes("household-restore-to"))
      .map((l) => JSON.parse(l).outcome);
    expect(outcomes).toEqual(["not-scheduled"]);
  });

  test("a scheduling call that throws is schedule_unknown: its own error name, and no restart", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    await makeReady(stub);
    const log: string[] = [];
    await useFake(s.id, fakePitr(log, { scheduleThrows: true }), log);
    const res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "schedule_unknown" });
    expect(log).not.toContain("restart");
    const outcomes = logged
      .filter((l) => l.includes("household-restore-to"))
      .map((l) => JSON.parse(l).outcome);
    expect(outcomes).toEqual(["schedule-unknown"]);
  });
});

describe("household/restore-to when Cloudflare refuses the time or the bookmark", () => {
  const lineOf = (outcome: string, s: Setup) => ({
    event: "admin",
    action: "household-restore-to",
    household: s.id,
    outcome,
  });
  const restoreLines = () =>
    logged.filter((l) => l.includes("household-restore-to")).map((l) => JSON.parse(l));

  /** A fake whose storage call throws what Cloudflare's does. */
  const refusing = (log: string[], forTime?: string, onNext?: string): PitrStorage => ({
    getCurrentBookmark: async () => UNDO,
    getBookmarkForTime: async (time) => {
      log.push(`for-time:${typeof time === "number" ? time : time.getTime()}`);
      if (forTime !== undefined) throw new Error(forTime);
      return TARGET;
    },
    onNextSessionRestoreBookmark: async (bookmark) => {
      log.push(`schedule:${bookmark}`);
      if (onNext !== undefined) throw new Error(onNext);
      return UNDO;
    },
  });

  test("a time before the household's history is 409 before_history; one call to the object, no restart, wake or epoch, epoch unchanged", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    const log: string[] = [];
    await useFake(s.id, refusing(log, BEFORE_HISTORY_MESSAGE), log);
    const at = Date.now() - 1000;
    const res = await restoreTo(s, { time: AT(at), confirm: s.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "before_history" });
    // The storage was asked for the time, and nothing was scheduled or restarted.
    expect(log).toEqual([`for-time:${at}`]);
    // One stub: the schedule step. No restart, no wake, no new epoch.
    expect(s.asked).toEqual([s.id]);
    expect(await stub.adminStatus()).toMatchObject({ state: "ready", epoch });
    expect(restoreLines()).toEqual([lineOf("before-history", s)]);
    // Cloudflare's message is in the log, with the kind of error.
    const error = logged.map((l) => (l.includes("restore-schedule") ? JSON.parse(l) : null));
    expect(error.find((l) => l !== null)).toMatchObject({
      what: "Error",
      message: BEFORE_HISTORY_MESSAGE,
    });
  });

  test("another household's bookmark is 409 bookmark_not_valid; one call to the object, nothing restarted, epoch unchanged", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    const log: string[] = [];
    await useFake(s.id, refusing(log, undefined, BOOKMARK_REFUSED_MESSAGE), log);
    const res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "bookmark_not_valid" });
    expect(log).toEqual([`schedule:${TARGET}`]);
    expect(s.asked).toEqual([s.id]);
    expect(await stub.adminStatus()).toMatchObject({ state: "ready", epoch });
    expect(restoreLines()).toEqual([lineOf("bookmark-refused", s)]);
    const error = logged.map((l) => (l.includes("restore-schedule") ? JSON.parse(l) : null));
    expect(error.find((l) => l !== null)).toMatchObject({ message: BOOKMARK_REFUSED_MESSAGE });
  });

  test("a time whose bookmark Cloudflare then refuses is the same refusal", async () => {
    const s = await setup();
    await makeReady(env.HOUSEHOLD.getByName(s.id));
    const log: string[] = [];
    await useFake(s.id, refusing(log, undefined, BOOKMARK_REFUSED_MESSAGE), log);
    const res = await restoreTo(s, { time: AT(Date.now() - 1000), confirm: s.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "bookmark_not_valid" });
    expect(log).not.toContain("restart");
  });

  test("near-miss messages keep today's answers: not_scheduled for the time call, schedule_unknown for the bookmark call", async () => {
    const s = await setup();
    await makeReady(env.HOUSEHOLD.getByName(s.id));
    const log: string[] = [];
    await useFake(s.id, refusing(log, "Requested time is before this database existed"), log);
    let res = await restoreTo(s, { time: AT(Date.now() - 1000), confirm: s.id });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "not_scheduled" });
    await useFake(s.id, refusing(log, undefined, "Bookmark is not valid"), log);
    res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "schedule_unknown" });
    expect(log).not.toContain("restart");
    expect(restoreLines().map((l) => l.outcome)).toEqual(["not-scheduled", "schedule-unknown"]);
  });
});

describe("household/restore-to uses a fresh stub for every step", () => {
  test("schedule, restart, wake and new epoch each ask the namespace for the household again", async () => {
    const s = await setup();
    await makeReady(env.HOUSEHOLD.getByName(s.id));
    await useFake(s.id, fakePitr([]));
    const res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    expect(res.status).toBe(200);
    // Exactly four: if one stub were shared, there would be one.
    expect(s.asked).toEqual([s.id, s.id, s.id, s.id]);
  });

  test("a wake that first lands on the old instance is tried again until it reaches the new one", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    // The restart is slow to show: the first two reads of the instance's name after it still give the old one.
    await runInDurableObject(stub, (instance) => {
      instance.pitr = fakePitr([]);
      const holder = instance as unknown as { instanceId: string };
      let current = holder.instanceId;
      let armed = false;
      let reads = 0;
      Object.defineProperty(holder, "instanceId", {
        configurable: true,
        get() {
          if (armed) {
            reads += 1;
            if (reads > 2) current = crypto.randomUUID();
          }
          return current;
        },
      });
      instance.restartSelf = () => {
        armed = true;
      };
    });
    // The waits are recorded and skipped; any other timer runs as usual.
    const waits: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if ((WAKE_RETRY_DELAYS_MS as readonly number[]).includes(ms as number)) {
        waits.push(ms as number);
        fn();
        return 0;
      }
      return (realSetTimeout as (...a: unknown[]) => unknown)(fn, ms, ...rest);
    }) as never);

    const res = await restoreTo(s, { bookmark: TARGET, confirm: s.id });
    expect(res.status).toBe(200);
    const answer = (await res.json()) as { epoch: string };
    expect(answer.epoch).not.toBe(epoch);
    // Two retries (250 and 500 ms), so three wakes: schedule + restart + 3 wakes + epoch = 6 stubs.
    expect(waits).toEqual([250, 500]);
    expect(s.asked).toEqual(Array(6).fill(s.id));
    expect(await stub.adminStatus()).toMatchObject({ epoch: answer.epoch });
  });
});

describe("household/restore-to refuses odd bodies and queries before the object is reached", () => {
  test("a repeated household parameter, a __proto__ key, an array and 1e3 as the time", async () => {
    const s = await setup();
    const twice = await admin(
      `/household/restore-to?household=${s.id}&household=${s.other}`,
      { bookmark: TARGET, confirm: s.id },
      { env: s.settings as never },
    );
    expect(twice.status).toBe(400);
    const proto = await admin(
      `/household/restore-to?household=${s.id}`,
      JSON.parse(`{"__proto__": {"time": "x"}, "bookmark": "${TARGET}", "confirm": "${s.id}"}`),
      { env: s.settings as never, rawBody: undefined },
    );
    expect(proto.status).toBe(400);
    expect(await proto.json()).toEqual({ error: "bad_request" });
    for (const time of [[AT(Date.now() - 1000)], "1e3", 1000, { a: 1 }, null]) {
      const res = await restoreTo(s, { time, confirm: s.id });
      expect(res.status, JSON.stringify(time)).toBe(400);
    }
    const array = await admin(`/household/restore-to?household=${s.id}`, [1, 2], {
      env: s.settings as never,
    });
    expect(array.status).toBe(400);
    expect(s.asked).toEqual([]);
  });
});

describe("household/new-epoch", () => {
  const newEpoch = (s: Setup, body: unknown, query = s.id) =>
    admin(`/household/new-epoch?household=${query}`, body, { env: s.settings as never });

  test("gives only that household a new epoch, and leaves the other's rows and epoch alone", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    const otherStub = env.HOUSEHOLD.getByName(s.other);
    await makeReady(otherStub);
    const otherBefore = JSON.stringify(await otherStub.adminStatus());
    const res = await newEpoch(s, { confirm: s.id });
    expect(res.status).toBe(200);
    const answer = (await res.json()) as { household: string; epoch: string };
    expect(answer.household).toBe(s.id);
    expect(answer.epoch).not.toBe(epoch);
    expect(await stub.adminStatus()).toMatchObject({ state: "ready", epoch: answer.epoch });
    expect(JSON.stringify(await otherStub.adminStatus())).toBe(otherBefore);
    expect(new Set(s.asked)).toEqual(new Set([s.id]));
  });

  test("a wrong or missing confirm is a 400 before the object is reached", async () => {
    const s = await setup();
    for (const body of [{}, { confirm: s.other }, { confirm: 7 }]) {
      const res = await newEpoch(s, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "confirm_mismatch" });
    }
    expect(s.asked).toEqual([]);
  });

  test("a list that is importing, one with an unfinished wipe and an empty one are refused with 409 and keep their epoch", async () => {
    const s = await setup();
    const stub = env.HOUSEHOLD.getByName(s.id);
    const epoch = await makeReady(stub);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET state = 'importing'");
    });
    let res = await newEpoch(s, { confirm: s.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "not_ready" });
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET state = 'ready', wiping = 1");
    });
    res = await newEpoch(s, { confirm: s.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "wipe_incomplete" });
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET wiping = 0");
    });
    expect(await stub.adminStatus()).toMatchObject({ epoch });
    const empty = env.HOUSEHOLD.getByName(s.other);
    res = await newEpoch(s, { confirm: s.other }, s.other);
    expect(res.status).toBe(409);
    expect(await empty.adminStatus()).toMatchObject({ state: "empty", epoch: "" });
  });

  test("an unknown household is a 404", async () => {
    const s = await setup();
    expect((await newEpoch(s, { confirm: "nope" }, "nope")).status).toBe(404);
  });
});

describe("the window before a phone hears of the new epoch", () => {
  // After a restore and before the new epoch, the server's sequence is lower than a phone's cursor
  // but the epoch is the same. Today applySync does not notice: it answers "ok" with no rows and
  // hands back the phone's own (higher) cursor. The new epoch is what heals this: it makes the
  // phone drop its copy and pull from cursor 0.
  test("same epoch and a cursor above the server's sequence: ok, no rows, the phone's cursor", async () => {
    const stub = freshHousehold();
    const epoch = await makeReady(stub);
    await stub.sync(
      syncRequest(epoch, { operations: [op.addTyped("device-a", NOW, "add-1", "item-1", "Jam")] }),
      NOW,
      100,
    );
    const status = await stub.adminStatus();
    const sequence = "sequence" in status ? status.sequence : -1;
    const answer = await stub.sync(syncRequest(epoch, { cursor: sequence + 50 }), NOW, 100);
    expect(answer).toMatchObject({ kind: "ok", rows: [], cursor: sequence + 50 });
  });
});
