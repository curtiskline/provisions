// The invite-link client's mapping from what the network answered to what the screen does.
import { describe, expect, it, vi } from "vitest";
import { createJoinClient } from "../../src/auth/join.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (status = 200): Response =>
  new Response("<html>Wi-Fi sign-in</html>", { status, headers: { "content-type": "text/html" } });
const brokenJson = (status = 200): Response =>
  new Response("{not json", { status, headers: { "content-type": "application/json" } });

type Case = [name: string, reply: () => Response | Promise<Response>, expected: string];

const checkCases: Case[] = [
  ["200 ok", () => json({ ok: true }), "valid"],
  ["404 invalid_link", () => json({ error: "invalid_link" }, 404), "invalid"],
  ["200 without ok", () => json({}), "problem"],
  ["404 with another error", () => json({ error: "nope" }, 404), "problem"],
  ["500 internal", () => json({ error: "internal" }, 500), "problem"],
  ["200 HTML (a captive portal)", () => html(), "offline"],
  ["malformed JSON", () => brokenJson(), "offline"],
  ["a rejected fetch", () => Promise.reject(new TypeError("Failed to fetch")), "offline"],
];

describe("checkLink()", () => {
  it.each(checkCases)("%s", async (_name, reply, expected) => {
    const client = createJoinClient(async () => reply());
    expect((await client.checkLink("tok")).kind).toBe(expected);
  });

  it("posts the token as JSON to the check route, same-origin", async () => {
    const fetchFn = vi.fn(async () => json({ ok: true }));
    await createJoinClient(fetchFn as unknown as typeof fetch).checkLink("tok_1-A");
    const [path, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/join/check");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual({ token: "tok_1-A" });
  });
});

const redeemCases: Case[] = [
  ["200 ok", () => json({ ok: true }), "ok"],
  ["400 invalid_address", () => json({ error: "invalid_address" }, 400), "invalid-address"],
  ["400 invalid_name", () => json({ error: "invalid_name" }, 400), "invalid-name"],
  ["404 invalid_link", () => json({ error: "invalid_link" }, 404), "invalid-link"],
  ["500 internal", () => json({ error: "internal" }, 500), "problem"],
  ["400 with an unknown error", () => json({ error: "other" }, 400), "problem"],
  ["200 without ok", () => json({ done: true }), "problem"],
  ["a JSON body that is not an object", () => json("ok"), "problem"],
  ["200 HTML (a captive portal)", () => html(), "offline"],
  ["malformed JSON", () => brokenJson(), "offline"],
  ["a rejected fetch", () => Promise.reject(new TypeError("Failed to fetch")), "offline"],
];

describe("redeemLink()", () => {
  it.each(redeemCases)("%s", async (_name, reply, expected) => {
    const client = createJoinClient(async () => reply());
    expect((await client.redeemLink("tok", "a@example.com", "Test Home")).kind).toBe(expected);
  });

  it("posts the token, address and name as JSON to /api/join", async () => {
    const fetchFn = vi.fn(async () => json({ ok: true }));
    await createJoinClient(fetchFn as unknown as typeof fetch).redeemLink(
      "tok",
      "a@example.com",
      "Test Home",
    );
    const [path, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/join");
    expect(JSON.parse(init.body as string)).toEqual({
      token: "tok",
      email: "a@example.com",
      name: "Test Home",
    });
  });
});
