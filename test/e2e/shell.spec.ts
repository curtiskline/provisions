/// <reference lib="dom" />
import { expect, type Page, test } from "@playwright/test";

// The built app, served by `vite preview` with the Worker. Signing in end to end needs a code, so
// that is covered by a later unit; here: the shell, the manifest, the service worker and headers.

/** Collects Content-Security-Policy violations and console errors on a page. */
async function watchPage(page: Page) {
  const problems: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // The expected 401 of the session check (nobody is signed in) is logged by the browser itself.
    if (message.location().url.endsWith("/api/session")) return;
    problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  return problems;
}

const heading = (page: Page) => page.getByRole("heading", { name: "Provisions", level: 1 });

test("loads with no Content-Security-Policy violations and no console errors", async ({ page }) => {
  const problems = await watchPage(page);
  await page.goto("/");
  await expect(heading(page)).toBeVisible();
  // Everything the page draws came from its own stylesheet.
  const accent = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim(),
  );
  expect(accent).toMatch(/^#/);
  expect(await page.locator("[style]").count()).toBe(0);
  await page.waitForTimeout(300);
  expect(problems).toEqual([]);
});

test("shows the sign-in screen when /api/session answers 401", async ({ page }) => {
  const answered = page.waitForResponse((res) => res.url().endsWith("/api/session"));
  await page.goto("/");
  expect((await answered).status()).toBe(401);
  await expect(page.getByLabel("Email address")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send code" })).toBeVisible();
});

test("the manifest is linked, parses, and its icons load as PNG", async ({ page, request }) => {
  await page.goto("/");
  const href = await page.locator("link[rel=manifest]").first().getAttribute("href");
  expect(href).toBeTruthy();
  expect(await page.locator("link[rel=manifest]").count()).toBe(1);
  const res = await request.get(href as string);
  expect(res.status()).toBe(200);
  const manifest = await res.json();
  expect(manifest).toMatchObject({
    name: "Provisions",
    short_name: "Provisions",
    display: "standalone",
    start_url: "/",
    scope: "/",
  });
  expect(manifest.icons.map((i: { sizes: string }) => i.sizes)).toEqual([
    "192x192",
    "512x512",
    "512x512",
  ]);
  expect(manifest.icons.some((i: { purpose?: string }) => i.purpose === "maskable")).toBe(true);

  const touch = await page.locator("link[rel=apple-touch-icon]").getAttribute("href");
  for (const src of [...manifest.icons.map((i: { src: string }) => i.src), touch as string]) {
    const icon = await request.get(src);
    expect(icon.status(), src).toBe(200);
    expect(icon.headers()["content-type"], src).toBe("image/png");
    expect((await icon.body()).length, src).toBeLessThan(50_000);
  }
  await expect(page).toHaveTitle("Provisions");
});

test("the service worker takes control and the app shell opens with the network off", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  await context.setOffline(true);
  await page.reload();
  await expect(heading(page)).toBeVisible();
  // First use with no connection: the sign-in screen says so.
  await expect(page.getByText("Needs a connection")).toBeVisible();

  // The API is never served from the worker's cache.
  const outcome = await page.evaluate(() =>
    fetch("/api/health").then(
      () => "served",
      () => "failed",
    ),
  );
  expect(outcome).toBe("failed");
});

test("the service worker leaves /api/ alone while online", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const body = await page.evaluate(() => fetch("/api/health").then((r) => r.json()));
  expect(body).toEqual({ ok: true });
  // An unknown API path still answers JSON, not the app shell.
  const status = await page.evaluate(() => fetch("/api/nope").then((r) => r.status));
  expect(status).toBe(401);
});

test("the worker, the shell and the manifest are not cached long; hashed assets are", async ({
  page,
  request,
}) => {
  for (const path of ["/sw.js", "/", "/manifest.webmanifest"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    expect(res.headers()["cache-control"], path).toBe("no-cache");
    // The security headers stay on everything.
    expect(res.headers()["content-security-policy"], path).toContain("default-src 'self'");
  }
  await page.goto("/");
  const asset = await page.locator("script[src^='/assets/']").first().getAttribute("src");
  const res = await request.get(asset as string);
  expect(res.headers()["cache-control"]).toContain("immutable");
  expect(res.headers()["cache-control"]).toContain("max-age=31536000");
  expect(res.headers()["content-security-policy"]).toContain("default-src 'self'");
});
