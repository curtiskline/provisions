import { expect, test } from "@playwright/test";

test("an unknown app path returns the app shell with a Content-Security-Policy", async ({
  page,
}) => {
  const res = await page.goto("/some/unknown/path");
  expect(res?.status()).toBe(200);
  const csp = res?.headers()["content-security-policy"];
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  // Same _headers file as the CSP: no includeSubDomains, no preload (a self-hoster may share the domain).
  expect(res?.headers()["strict-transport-security"]).toBe("max-age=31536000");
  await expect(page.getByRole("heading", { name: "Provisions" })).toBeVisible();
});

test("an unknown /api/ path needs a session: JSON 401", async ({ request }) => {
  const res = await request.get("/api/nope");
  expect(res.status()).toBe(401);
  expect(res.headers()["content-type"]).toContain("application/json");
  expect(await res.json()).toEqual({ error: "unauthorized" });
});

test("the reserved admin prefix returns a JSON 404 with nosniff", async ({ request }) => {
  // The e2e Worker has an admin token (generated per run), so an unknown admin path is a 401 until
  // the token is presented, and a 404 after it.
  const res = await request.get("/api/admin/nope", {
    headers: { authorization: `Bearer ${process.env.E2E_ADMIN_TOKEN}` },
  });
  expect(res.status()).toBe(404);
  expect(res.headers()["content-type"]).toContain("application/json");
  expect(res.headers()["x-content-type-options"]).toBe("nosniff");
});
