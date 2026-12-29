// The household client's mapping from what the server answered to what the screen does. An answer
// it does not know is told apart: nothing came back ("failed": the screen says household settings
// need a connection), our own JSON 401 ("signed-out"), anything else ("problem").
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
    ["HTML (a captive portal)", () => html(), "failed"],
    ["a rejected fetch", () => Promise.reject(new TypeError("Failed to fetch")), "failed"],
    ["a 401 of ours", () => json({ error: "unauthorized" }, 401), "signed-out"],
    ["a 401 that is not ours", () => json({ error: "unauthorized", extra: 1 }, 401), "problem"],
    ["an answer of the wrong shape", () => json({ ...VIEW, members: [{ email: 4 }] }), "problem"],
    ["a missing list", () => json({ ...VIEW, invitations: undefined }), "problem"],
    ["a 500", () => json({ error: "internal" }, 500), "problem"],
  ] as const)("%s is a failure of kind %s", async (_name, reply, kind) => {
    expect(await recording(reply).client.read()).toEqual({ kind });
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
    for (const [reply, expected] of [
      [() => json({ error: "limit" }, 500), "problem"],
      [() => json({ ok: false }), "problem"],
      [() => html(), "failed"],
      [() => Promise.reject(new TypeError("down")), "failed"],
      [() => json({ error: "unauthorized" }, 401), "signed-out"],
    ] as const) {
      expect(await recording(reply).client.invite("a@example.com")).toBe(expected);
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
    expect(await recording(() => json({}, 500)).client.cancelInvite("i1")).toBe("problem");
    expect(await recording(() => html()).client.cancelInvite("i1")).toBe("failed");
    expect(
      await recording(() => json({ error: "unauthorized" }, 401)).client.cancelInvite("i1"),
    ).toBe("signed-out");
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
      "forbidden",
    );
    expect(await recording(() => json({ error: "bad_origin" }, 403)).client.rename("x")).toBe(
      "problem",
    );
    expect(await recording(() => json({}, 502)).client.rename("x")).toBe("problem");
    expect(await recording(() => html()).client.rename("x")).toBe("failed");
    expect(await recording(() => json({ error: "unauthorized" }, 401)).client.rename("x")).toBe(
      "signed-out",
    );
  });
});

describe("removeMember()", () => {
  it.each([
    ["ok", () => json({ ok: true }), "ok"],
    ["confirm", () => json({ error: "confirm" }, 403), "confirm"],
    ["is-owner", () => json({ error: "is-owner" }, 409), "is-owner"],
    ["not found", () => json({ error: "not_found" }, 404), "not-found"],
    ["forbidden (not the owner)", () => json({ error: "forbidden" }, 403), "forbidden"],
    ["a 403 without the word confirm", () => json({ error: "bad_origin" }, 403), "problem"],
    ["our 401", () => json({ error: "unauthorized" }, 401), "signed-out"],
    ["a 500", () => json({ error: "internal" }, 500), "problem"],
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
