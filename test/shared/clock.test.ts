import { describe, expect, it } from "vitest";
import {
  absorbStamp,
  type ClockState,
  clampStamp,
  INITIAL_CLOCK,
  issueStamp,
  parseStamp,
} from "../../shared/clock.ts";

/** Total order on stamps: plain string comparison. */
function compareStamps(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

describe("clock", () => {
  it("issues strictly increasing stamps, even within one millisecond", () => {
    let state: ClockState = INITIAL_CLOCK;
    const stamps: string[] = [];
    for (const now of [1000, 1000, 1000, 1001]) {
      const issued = issueStamp(state, now, "dev-a");
      state = issued.state;
      stamps.push(issued.stamp);
    }
    for (let i = 1; i < stamps.length; i++) {
      expect(compareStamps(stamps[i - 1] as string, stamps[i] as string)).toBe(-1);
    }
  });

  it("a stamp issued after absorbing a higher remote stamp is greater than it", () => {
    const remote = issueStamp(INITIAL_CLOCK, 5_000_000, "dev-b").stamp;
    const local = issueStamp(absorbStamp(INITIAL_CLOCK, remote), 1_000, "dev-a").stamp;
    expect(compareStamps(local, remote)).toBe(1);
  });

  it("is greater than a remote stamp with the same physical time and counter, whatever the device", () => {
    const remote = issueStamp(INITIAL_CLOCK, 7_000, "dev-z").stamp;
    const local = issueStamp(absorbStamp(INITIAL_CLOCK, remote), 7_000, "dev-a").stamp;
    expect(compareStamps(local, remote)).toBe(1);
  });

  it("keeps stamps strictly increasing across a restart even if the wall clock went backwards", () => {
    const first = issueStamp(INITIAL_CLOCK, 9_000, "dev-a");
    const persisted = JSON.parse(JSON.stringify(first.state)) as ClockState;
    const second = issueStamp(persisted, 2_000, "dev-a");
    const third = issueStamp(second.state, 2_000, "dev-a");
    expect(compareStamps(first.stamp, second.stamp)).toBe(-1);
    expect(compareStamps(second.stamp, third.stamp)).toBe(-1);
  });

  it("ignores a malformed remote stamp", () => {
    expect(absorbStamp(INITIAL_CLOCK, "nonsense")).toBe(INITIAL_CLOCK);
  });

  it("orders equal physical times from two devices by device", () => {
    const a = issueStamp(INITIAL_CLOCK, 4_000, "dev-a").stamp;
    const b = issueStamp(INITIAL_CLOCK, 4_000, "dev-b").stamp;
    expect(compareStamps(a, b)).toBe(-1);
    expect(compareStamps(b, a)).toBe(1);
    expect(compareStamps(a, a)).toBe(0);
  });

  it("orders by plain string comparison", () => {
    const early = issueStamp(INITIAL_CLOCK, 99_999, "dev-a").stamp;
    const late = issueStamp(INITIAL_CLOCK, 100_000, "dev-a").stamp;
    expect(early < late).toBe(true);
  });

  it("parses a stamp, including a device ID that contains dots", () => {
    const stamp = issueStamp({ ms: 0, counter: 41 }, 0, "dev.with.dots").stamp;
    expect(parseStamp(stamp)).toEqual({ ms: 0, counter: 42, deviceId: "dev.with.dots" });
    expect(parseStamp("bad")).toBeNull();
  });

  describe("clampStamp", () => {
    const now = 1_000_000;
    const maxAhead = 5 * 60_000;

    it("leaves a stamp within the allowance alone", () => {
      const stamp = issueStamp(INITIAL_CLOCK, now + maxAhead, "dev-a").stamp;
      expect(clampStamp(stamp, now, maxAhead)).toBe(stamp);
    });

    it("clamps the physical part of a far-future stamp and keeps the device", () => {
      const stamp = issueStamp(INITIAL_CLOCK, now + 10 * 24 * 3_600_000, "dev-a").stamp;
      const parsed = parseStamp(clampStamp(stamp, now, maxAhead));
      expect(parsed?.ms).toBe(now + maxAhead);
      expect(parsed?.deviceId).toBe("dev-a");
    });

    it("preserves the order of two stamps from one device that were both clamped", () => {
      const far = now + 24 * 3_600_000;
      const first = issueStamp(INITIAL_CLOCK, far, "dev-a");
      const second = issueStamp(first.state, far + 1, "dev-a"); // counter resets to 0
      const third = issueStamp(second.state, far - 500, "dev-a"); // clock went back: counter 1
      const clamped = [first.stamp, second.stamp, third.stamp].map((s) =>
        clampStamp(s, now, maxAhead),
      );
      expect(new Set(clamped).size).toBe(3);
      expect(compareStamps(clamped[0] as string, clamped[1] as string)).toBe(-1);
      expect(compareStamps(clamped[1] as string, clamped[2] as string)).toBe(-1);
    });

    it("keeps clamped stamps after the same device's earlier unclamped stamps", () => {
      const before = issueStamp(INITIAL_CLOCK, now + 1000, "dev-a").stamp;
      const far = issueStamp(INITIAL_CLOCK, now + 3 * 24 * 3_600_000, "dev-a").stamp;
      expect(compareStamps(clampStamp(before, now, maxAhead), clampStamp(far, now, maxAhead))).toBe(
        -1,
      );
    });

    it("keeps the order of a device's stamps however far ahead its clock is, by position in the request", () => {
      const hour = 3_600_000;
      for (const ahead of [30 * hour, 40 * hour, 96 * hour, 24 * 365 * 100 * hour]) {
        let state: ClockState = INITIAL_CLOCK;
        const clamped: string[] = [];
        // A run of stamps from one phone, some in the same millisecond, as the phone issues them.
        [ahead, ahead, ahead + 1, ahead + 1000, ahead + 1000].forEach((ms, position) => {
          const issued = issueStamp(state, now + ms, "dev-a");
          state = issued.state;
          clamped.push(clampStamp(issued.stamp, now, maxAhead, position));
        });
        for (let i = 1; i < clamped.length; i++) {
          expect(compareStamps(clamped[i - 1] as string, clamped[i] as string), `${ahead}`).toBe(
            -1,
          );
        }
      }
    });

    it("puts a saturated stamp after an unsaturated one from the same request, and fits the counter field", () => {
      const hour = 3_600_000;
      const nearer = clampStamp(
        issueStamp(INITIAL_CLOCK, now + 36 * hour, "dev-a").stamp,
        now,
        maxAhead,
        0,
      );
      const farther = clampStamp(
        issueStamp(INITIAL_CLOCK, now + 400 * hour, "dev-a").stamp,
        now,
        maxAhead,
        1,
      );
      expect(compareStamps(nearer, farther)).toBe(-1);
      const counter = (stamp: string) => stamp.split(".")[1] as string;
      expect(counter(farther)).toHaveLength(12);
      // Another phone absorbs the stamp and adds one: still 12 digits.
      const absorbed = absorbStamp(INITIAL_CLOCK, farther);
      const next = issueStamp(absorbed, now, "dev-b").stamp;
      expect(counter(next)).toHaveLength(12);
      expect(compareStamps(farther, next)).toBe(-1);
    });
  });
});
