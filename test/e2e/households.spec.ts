import {
  PHONE_A_EMAIL,
  PHONE_B_EMAIL,
  PHONE_C_EMAIL,
  PHONE_D_EMAIL,
  STRANGER_EMAIL,
} from "./env.ts";
import {
  attemptNames,
  endSessions,
  ensureHousehold,
  expect,
  guardedContext,
  listHouseholds,
  signIn,
  signInCodeStatus,
  test,
} from "./helpers.ts";

// Two households on one deployment (the first, A and B, is made by global-setup.ts). Nobody can
// see, or send an item into, the other household's list.

const SYNC_WAIT = 15_000;
const INVITED_WORDS =
  "If this address was invited, a code is on its way. Use the address your invitation was sent to.";

test.beforeAll(async () => {
  await ensureHousehold("Second Home", [PHONE_C_EMAIL, PHONE_D_EMAIL]);
});

test("each household sees only its own list", async ({ phone }, testInfo) => {
  const named = attemptNames(testInfo);
  const mine = named("Housefig one");
  const theirs = named("Housefig two");
  const a = await phone(PHONE_A_EMAIL);
  const b = await phone(PHONE_B_EMAIL);
  const c = await phone(PHONE_C_EMAIL);
  const d = await phone(PHONE_D_EMAIL);

  const addA = await a.list.openAdd();
  await addA.add(mine);
  await addA.back();
  const addC = await c.list.openAdd();
  await addC.add(theirs);
  await addC.back();

  // Each item has reached its own household's other phone: the poll has run.
  await expect(b.list.openLine(mine)).toBeVisible({ timeout: SYNC_WAIT });
  await expect(d.list.openLine(theirs)).toBeVisible({ timeout: SYNC_WAIT });
  // And the other household's phones never show it.
  for (const { list } of [a, b]) await expect(list.openLine(theirs)).toHaveCount(0);
  for (const { list } of [c, d]) await expect(list.openLine(mine)).toHaveCount(0);
});

test("the owner invites someone from Settings, and they join", async ({ phone }, testInfo) => {
  // A new address for every attempt, so a retry never meets what the first one left.
  const newcomer = `newcomer-${testInfo.repeatEachIndex}${testInfo.retry}@example.com`;
  // C owns the second household (invited first); its session is the one test 1 cached.
  const owner = await phone(PHONE_C_EMAIL);
  const page = owner.page;
  const openHousehold = async () => {
    await page.getByRole("button", { name: /^Settings/ }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("button", { name: "Household", exact: true }).click();
    await expect(settings.getByRole("heading", { name: "Household", level: 3 })).toBeFocused();
    return settings;
  };

  const settings = await openHousehold();
  const people = settings.getByRole("region", { name: "People" });
  const invited = settings.getByRole("region", { name: "Invited" });
  // The owner sees themselves, marked Owner and You.
  const me = people.getByRole("listitem").filter({ hasText: PHONE_C_EMAIL });
  await expect(me.getByText("Owner", { exact: true })).toBeVisible();
  await expect(me.getByText("You", { exact: true })).toBeVisible();
  const before = await people.getByRole("listitem").count();

  await settings.getByLabel("Invite someone").fill(newcomer);
  await settings.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(
    settings.getByText(
      "If that address can be invited, an email is on its way. They sign in with that address.",
    ),
  ).toBeVisible();
  await expect(invited.getByText(newcomer)).toBeVisible();

  // The invited address signs in (no email is sent in this run: the code comes from the admin route).
  const joined = await phone(newcomer);
  await expect(joined.list.addLink()).toBeVisible();

  // The household is read again each time the view opens: two people more than one, and the
  // invitation is gone.
  await settings.getByRole("button", { name: "Back", exact: true }).click();
  await settings.getByRole("button", { name: "Household", exact: true }).click();
  await expect(people.getByRole("listitem")).toHaveCount(before + 1);
  await expect(people.getByText(newcomer)).toBeVisible();
  await expect(invited.getByText(newcomer)).toHaveCount(0);
});

test("an address nobody invited sees the same screen, and nothing is made for it", async ({
  browser,
}) => {
  const before = await listHouseholds();
  const { context } = await guardedContext(browser);
  const page = await context.newPage();
  try {
    await page.goto("/");
    for (const email of [STRANGER_EMAIL, PHONE_C_EMAIL]) {
      await page.getByLabel("Email address").fill(email);
      await page.getByRole("button", { name: "Send code" }).click();
      await expect(page.getByLabel("Code")).toBeVisible();
      // The same words for an invited address and a stranger.
      await expect(page.getByText(INVITED_WORDS)).toBeVisible();
      // The code screen is remembered across a reload, so go back through its own button.
      await page.getByRole("button", { name: "Use a different address" }).click();
    }
  } finally {
    await context.close();
  }
  // The operator's route gives the stranger no code, and no household gained a member.
  expect(await signInCodeStatus(STRANGER_EMAIL)).toBe(403);
  expect(await listHouseholds()).toEqual(before);
});

test("a phone signed in to one household and then another carries nothing across", async ({
  phone,
}, testInfo) => {
  const named = attemptNames(testInfo);
  const unsent = named("Leakfig unsent");
  // C is in the second household. Its cached session is used up by this test (it is ended below);
  // no later spec uses C.
  const c = await phone(PHONE_C_EMAIL);
  const b = await phone(PHONE_B_EMAIL);

  // C goes offline and adds an item that is never sent.
  await c.context.setOffline(true);
  await expect(c.list.chip(/Offline/)).toBeVisible();
  const add = await c.list.openAdd();
  await add.add(unsent);
  await add.back();
  await expect(c.list.chip(/changes? waiting/)).toBeVisible();

  // The operator ends C's sessions; the network comes back, and the phone finds out.
  await endSessions(PHONE_C_EMAIL);
  await c.context.setOffline(false);
  await expect(c.list.chip("Sign in to sync")).toBeVisible({ timeout: SYNC_WAIT });

  // The same phone is then signed in as A, of the other household.
  await c.page.getByRole("button", { name: "Sign in to sync" }).click();
  await signIn(c.page, PHONE_A_EMAIL);
  await expect(c.list.addLink()).toBeVisible();

  // Nothing came with the sign-in: the item is not on this phone and no change is waiting.
  await expect(c.list.openLine(unsent)).toHaveCount(0);
  await expect(c.list.chip(/changes? waiting/)).toHaveCount(0);

  // This phone now syncs as A. A marker it adds reaches B (the first household's other phone), so
  // the sync has really run both ways; only then can the item's absence on B mean anything.
  const marker = named("Leakfig marker");
  const addMarker = await c.list.openAdd();
  await addMarker.add(marker);
  await addMarker.back();
  await expect(b.list.openLine(marker)).toBeVisible({ timeout: SYNC_WAIT });
  await expect(b.list.openLine(unsent)).toHaveCount(0);
  // Again, now that the phone has really synced (the marker made the round trip): the pending state
  // has certainly loaded, so these can fail if something leaked.
  await expect(c.list.openLine(unsent)).toHaveCount(0);
  await expect(c.list.chip(/changes? waiting/)).toHaveCount(0);
});
