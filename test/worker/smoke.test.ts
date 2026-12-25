import { SELF } from "cloudflare:test";
import { expect, test } from "vitest";

test("unknown /api/admin/ path returns a JSON 404 with nosniff", async () => {
  const res = await SELF.fetch("https://example.com/api/admin/nope");
  expect(res.status).toBe(404);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await res.json()).toEqual({ error: "not_found" });
});

test("health endpoint responds", async () => {
  const res = await SELF.fetch("https://example.com/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

test("plain HTTP to /api/ is refused, whatever the path", async () => {
  for (const path of ["/api/health", "/api/session", "/api/auth/sign-in/email-otp"]) {
    const res = await SELF.fetch(`http://example.com${path}`);
    expect(res.status, path).toBe(400);
    expect(await res.json()).toEqual({ error: "https_required" });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  }
});

test("plain HTTP is allowed only for localhost and 127.0.0.1", async () => {
  expect((await SELF.fetch("http://localhost/api/health")).status).toBe(200);
  expect((await SELF.fetch("http://127.0.0.1/api/health")).status).toBe(200);
  // Look-alikes are not local.
  for (const host of ["localhost.example.com", "example.com.localhost.evil.net", "127.0.0.2"]) {
    expect((await SELF.fetch(`http://${host}/api/health`)).status, host).toBe(400);
  }
});
