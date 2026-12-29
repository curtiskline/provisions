/// <reference lib="dom" />
import { expect, type Page, test } from "@playwright/test";

// The privacy page is written by the Worker (worker/privacy.ts), reached Worker-first, and skipped
// by the service worker. None of this needs a sign-in.

const privacyHeading = (page: Page) =>
  page.getByRole("heading", { name: /^Privacy at /, level: 1 });

/** Collects console errors, page errors and Content-Security-Policy violations on a page. */
async function watchPage(page: Page) {
  const problems: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  return problems;
}

test("opens signed out, with and without a trailing slash, as an HTML page and not the app", async ({
  page,
}) => {
  for (const path of ["/privacy", "/privacy/"]) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBe(200);
    expect(res?.headers()["content-type"], path).toContain("text/html");
    await expect(privacyHeading(page), path).toBeVisible();
    await expect(page.getByLabel("Email address"), path).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send code" }), path).toHaveCount(0);
  }
});

test("its stylesheet loads and applies under the Content-Security-Policy", async ({
  page,
  request,
}) => {
  const css = await request.get("/privacy.css");
  expect(css.status()).toBe(200);
  expect(css.headers()["content-type"]).toContain("text/css");

  const problems = await watchPage(page);
  await page.goto("/privacy");
  await expect(privacyHeading(page)).toBeVisible();
  // `.page { max-width: 34rem }` is the stylesheet's; an unstyled <main> has no maximum width.
  const maxWidth = await page.evaluate(
    () => getComputedStyle(document.querySelector("main.page") as Element).maxWidth,
  );
  expect(maxWidth).not.toBe("none");
  expect(Number.parseFloat(maxWidth)).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  expect(problems).toEqual([]);
});

test("the sign-in screen links to it, and Back to the app returns", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "How your information is handled" }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(privacyHeading(page)).toBeVisible();

  await page.getByRole("link", { name: "Back to the app" }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByLabel("Email address")).toBeVisible();
});

test("with the service worker in control it still opens, not the cached app shell", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  // A navigation (not a link click in the app's router) goes through the service worker.
  const res = await page.goto("/privacy");
  expect(res?.status()).toBe(200);
  await expect(privacyHeading(page)).toBeVisible();
  await expect(page.getByLabel("Email address")).toHaveCount(0);
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
});

// Not covered here: the Settings row. It needs a signed-in page, and a spec that runs alone has no
// cached session to reuse (newPhone would sign in from nothing).
