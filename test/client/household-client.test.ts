// The household client's mapping from what the server answered to what the screen does. Every
// answer it does not know is a failure (the screen says household settings need a connection).
import { describe, expect, it } from "vitest";
import { createHouseholdClient, parseHousehold } from "../../src/auth/household.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (status = 200): Response =>
  new Response("<html>Wi-Fi sign-in</html>", { status, headers: { "content-type": "text/html" } });

const VIEW = {
  id: "household-a",
  name: "Alder Family",
  role: "owner",
  you: "alex@example.com",
  members: [{ email: "alex@example.com", role: "owner", you: true }],
  invitations: [{ id: "i1", email: "kim@example.com", expiresAt: null }],
};

function recording(reply: () => Response | Promise<Response>) {
  const seen: { path: string; method: string; body: unknown }[] = [];
  const client = createHouseholdClient(async (input, init) => {
    seen.push({
      path: String(input),
      method: init?.method ?? "GET",
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    return reply();
  });
  return { client, seen };
}

describe("read()", () => {
  it("returns the household as the server described it, and asks with a plain GET", async () => {
    const { client, seen } = recording(() => json(VIEW));
    expect(await client.read()).toEqual({ kind: "ok", household: VIEW });
    expect(seen).toEqual([{ path: "/api/household", method: "GET", body: undefined }]);
  });

  it.each([
    ["an answer of the wrong shape", () => json({ ...VIEW, members: [{ email: 4 }] })],
    ["a missing list", () => json({ ...VIEW, invitations: undefined })],
    ["HTML (a captive portal)", () => html()],
    ["a 401", () => json({ error: "unauthorized" }, 401)],
    ["a 500", () => json({ error: "internal" }, 500)],
    ["a rejected fetch", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("%s is a failure", async (_name, reply) => {
    expect(await recording(reply).client.read()).toEqual({ kind: "failed" });
  });

  it("parseHousehold refuses anything that is not exactly the shape", () => {
    expect(parseHousehold(VIEW)).toEqual(VIEW);
    expect(parseHousehold(null)).toBeNull();
    expect(parseHousehold([])).toBeNull();
    expect(parseHousehold({ ...VIEW, role: "admin" })).toBeNull();
  });
});

describe("invite()", () => {
  it("sends the address and maps each answer", async () => {
    const ok = recording(() => json({ ok: true }));
    expect(await ok.client.invite("kim@example.com")).toBe("ok");
    expect(ok.seen).toEqual([
      { path: "/api/household/invite", method: "POST", body: { email: "kim@example.com" } },
    ]);
    expect(
      await recording(() => json({ error: "limit" }, 409)).client.invite("a@example.com"),
    ).toBe("limit");
    expect(
      await recording(() => json({ error: "bad_request" }, 400)).client.invite("a@example.com"),
    ).toBe("invalid");
    for (const reply of [
      () => json({ error: "limit" }, 500),
      () => json({ ok: false }),
      () => html(),
      () => json({ error: "unauthorized" }, 401),
    ]) {
      expect(await recording(reply).client.invite("a@example.com")).toBe("failed");
    }
  });
});

describe("cancelInvite(), rename()", () => {
  it("map their answers", async () => {
    const cancel = recording(() => json({ ok: true }));
    expect(await cancel.client.cancelInvite("i1")).toBe("ok");
    expect(cancel.seen[0]).toEqual({
      path: "/api/household/invite/cancel",
      method: "POST",
      body: { id: "i1" },
    });
    expect(await recording(() => json({}, 500)).client.cancelInvite("i1")).toBe("failed");
    const rename = recording(() => json({ ok: true }));
    expect(await rename.client.rename("Birch")).toBe("ok");
    expect(rename.seen[0]).toEqual({
      path: "/api/household/rename",
      method: "POST",
      body: { name: "Birch" },
    });
    expect(await recording(() => json({ error: "invalid_name" }, 400)).client.rename("<")).toBe(
      "invalid",
    );
    expect(await recording(() => json({ error: "forbidden" }, 403)).client.rename("x")).toBe(
      "failed",
    );
  });
});

describe("removeMember()", () => {
  it.each([
    ["ok", () => json({ ok: true }), "ok"],
    ["confirm", () => json({ error: "confirm" }, 403), "confirm"],
    ["is-owner", () => json({ error: "is-owner" }, 409), "is-owner"],
    ["not found", () => json({ error: "not_found" }, 404), "not-found"],
    ["forbidden (not the owner)", () => json({ error: "forbidden" }, 403), "failed"],
    ["a 403 without the word confirm", () => json({ error: "bad_origin" }, 403), "failed"],
    ["HTML", () => html(), "failed"],
    ["a rejected fetch", () => Promise.reject(new TypeError("down")), "failed"],
  ] as const)("%s", async (_name, reply, expected) => {
    const { client, seen } = recording(reply);
    expect(await client.removeMember("sam@example.com")).toBe(expected);
    expect(seen[0]).toEqual({
      path: "/api/household/member/remove",
      method: "POST",
      body: { email: "sam@example.com" },
    });
  });
});
