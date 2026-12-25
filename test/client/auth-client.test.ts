// The auth client's mapping from what the network answered to what the app does (F17).
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthClient } from "../../src/auth/client.ts";

const restore: Array<() => void> = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (status = 200): Response =>
  new Response("<html>Wi-Fi sign-in</html>", { status, headers: { "content-type": "text/html" } });

type Case = [name: string, reply: () => Response | Promise<Response>, expected: string];

const sessionCases: Case[] = [
  ["200 with an address", () => json({ email: "a@example.com" }), "signed-in"],
  ["200 without an address", () => json({}), "offline"],
  ["200 HTML (a captive portal)", () => html(200), "offline"],
  ["401 exactly { error: unauthorized }", () => json({ error: "unauthorized" }, 401), "signed-out"],
  ["401 with another error", () => json({ error: "nope" }, 401), "offline"],
  ["401 with extra keys", () => json({ error: "unauthorized", note: "proxy" }, 401), "offline"],
  ["401 HTML", () => html(401), "offline"],
  ["401 JSON that is not an object", () => json("unauthorized", 401), "offline"],
  ["500 JSON", () => json({ error: "internal" }, 500), "offline"],
  ["a rejected fetch", () => Promise.reject(new TypeError("Failed to fetch")), "offline"],
];

describe("session()", () => {
  it.each(sessionCases)("%s", async (_name, reply, expected) => {
    const client = createAuthClient(async () => reply());
    const result = await client.session();
    expect(result.kind).toBe(expected);
  });
});

const signOutCases: Case[] = [
  ["200 { success: true }", () => json({ success: true }), "done"],
  ["200 { success: true } with provider fields", () => json({ success: true, url: "x" }), "done"],
  ["200 {} (not what Better Auth says)", () => json({}), "offline"],
  ["200 { success: false }", () => json({ success: false }), "offline"],
  ["200 HTML", () => html(200), "offline"],
  ["204 empty", () => new Response(null, { status: 204 }), "offline"],
  [
    "401 exactly { error: unauthorized }: no session to end",
    () => json({ error: "unauthorized" }, 401),
    "done",
  ],
  ["401 HTML", () => html(401), "offline"],
  ["401 other JSON", () => json({ error: "x" }, 401), "offline"],
  [
    "400 { error: bad_request } is a refusal, not 'no session'",
    () => json({ error: "bad_request" }, 400),
    "offline",
  ],
  ["400 HTML", () => html(400), "offline"],
  ["500 { error: internal }", () => json({ error: "internal" }, 500), "offline"],
  ["503 JSON", () => json({ success: true }, 503), "offline"],
  ["a rejected fetch", () => Promise.reject(new TypeError("Failed to fetch")), "offline"],
];

describe("signOut()", () => {
  it.each(signOutCases)("%s", async (_name, reply, expected) => {
    const client = createAuthClient(async () => reply());
    expect(await client.signOut()).toBe(expected);
  });
});

describe("the timeout", () => {
  it("works where AbortSignal.timeout does not exist (iOS 15) and gives up after 15 seconds", async () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
    Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true });
    restore.push(() => {
      if (original !== undefined) Object.defineProperty(AbortSignal, "timeout", original);
    });
    expect((AbortSignal as unknown as { timeout?: unknown }).timeout).toBeUndefined();
    let seen: AbortSignal | undefined;
    const client = createAuthClient(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          seen = init?.signal as AbortSignal;
          seen.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const pending = client.session();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen?.aborted).toBe(true);
    expect((await pending).kind).toBe("offline");
  });

  it("does not leave its timer behind after an answer", async () => {
    vi.useFakeTimers();
    const client = createAuthClient(async () => json({ email: "a@example.com" }));
    await client.session();
    expect(vi.getTimerCount()).toBe(0);
  });
});
