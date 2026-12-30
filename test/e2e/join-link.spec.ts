import {
  assertGuard,
  createInviteLink,
  expect,
  guardedContext,
  signInCode,
  test,
} from "./helpers.ts";

// An invite link makes a new household for whoever opens it: they give an address and a household
// name, get the usual code, and are signed in as the owner. The code comes from the admin route (no
// email is sent in this run).

test("a link makes a new household whose person signs in as its owner", async ({
  browser,
}, testInfo) => {
  // A new address and name for every attempt, so a retry never meets what the first one left.
  const token = `${testInfo.repeatEachIndex}${testInfo.retry}`;
  const email = `joiner-${token}@example.com`;
  const household = `Linkfig Home ${token}`;
  const link = await createInviteLink();

  const { context, guard } = await guardedContext(browser);
  try {
    const page = await context.newPage();
    await page.goto(link.url);
    await expect(page.getByRole("heading", { name: "Start your household" })).toBeVisible();
    await page.getByLabel("Your email").fill(email);
    await page.getByLabel("Household name").fill(household);
    await page.getByRole("button", { name: "Send code" }).click();

    // On to the sign-in screen's own code step, for the same address.
    await expect(page.getByLabel("Code")).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();
    await page.getByLabel("Code").fill(await signInCode(email));
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    // The list shows, and the link's token is gone from the address bar.
    await expect(
      page.getByRole("contentinfo").getByRole("link", { name: "Add items" }),
    ).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/");

    // The household has the chosen name and this person owns it.
    await page.getByRole("button", { name: /^Settings/ }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("button", { name: "Household", exact: true }).click();
    await expect(settings.getByText(household, { exact: true })).toBeVisible();
    const me = settings
      .getByRole("region", { name: "People" })
      .getByRole("listitem")
      .filter({ hasText: email });
    await expect(me.getByText("Owner", { exact: true })).toBeVisible();
    await expect(me.getByText("You", { exact: true })).toBeVisible();
    assertGuard(guard);
  } finally {
    await context.close();
  }
});

test("a link that was never made shows that it no longer works", async ({ browser }) => {
  const { context, guard } = await guardedContext(browser);
  try {
    const page = await context.newPage();
    await page.goto("/join/made-up-token-0123456789");
    await expect(
      page.getByRole("heading", { name: "This invite link no longer works." }),
    ).toBeVisible();
    await expect(page.getByText("Ask the person who sent it for a new one.")).toBeVisible();
    await expect(page.getByLabel("Your email")).toHaveCount(0);
    // The way to the ordinary sign-in.
    await page.getByRole("button", { name: "Already have an account? Sign in" }).click();
    await expect(page.getByLabel("Email address")).toBeVisible();
    assertGuard(guard);
  } finally {
    await context.close();
  }
});
