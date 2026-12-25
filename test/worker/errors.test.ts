import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import app, { routeLabel } from "../../worker/index.ts";
import { call, installFakePlunk, resetDatabase, signIn, syncRequest } from "./helpers.ts";

const plunk = installFakePlunk();
resetDatabase();

let logged: string[];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

const throwing = {
  HOUSEHOLD: {
    getByName() {
      throw new RangeError("SECRET-MESSAGE");
    },
  },
} as never;

describe("an uncaught error", () => {
  test("is logged with the method and the label of the route, and no query string", async () => {
    const cookie = await signIn(plunk);
    const res = await call("/api/sync?token=SECRET-QUERY&x=1", {
      body: syncRequest("e"),
      cookie,
      env: throwing,
    });
    expect(res.status).toBe(500);
    const line = logged.find((l) => l.includes("request.error"));
    expect(JSON.parse(line ?? "{}")).toEqual({
      event: "request.error",
      error: "RangeError",
      method: "POST",
      route: "sync",
    });
    expect(logged.join("\n")).not.toContain("SECRET");
  });
});

describe("routeLabel", () => {
  test("maps path prefixes to a small closed set", () => {
    expect(routeLabel("/api/sync")).toBe("sync");
    expect(routeLabel("/api/session")).toBe("session");
    expect(routeLabel("/api/auth/sign-in/email-otp")).toBe("auth");
    expect(routeLabel("/api/admin/status")).toBe("admin");
    expect(routeLabel("/api/health")).toBe("health");
    expect(routeLabel("/api/syncing")).toBe("other");
    expect(routeLabel("/api/unknown")).toBe("other");
    expect(routeLabel("/")).toBe("other");
  });

  test("the app is still the default export", () => {
    expect(typeof app.fetch).toBe("function");
  });
});
