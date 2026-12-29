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
  signInCode,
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

test("an address nobody invited sees the same screen, and nothing is made for it", async ({
  browser,
}) => {
  const before = await listHouseholds();
  const { context } = await guardedContext(browser);
  const page = await context.newPage();
  try {
    for (const email of [STRANGER_EMAIL, PHONE_C_EMAIL]) {
      await page.goto("/");
      await page.getByLabel("Email address").fill(email);
      await page.getByRole("button", { name: "Send code" }).click();
      await expect(page.getByLabel("Code")).toBeVisible();
      // The same words for an invited address and a stranger.
      await expect(page.getByText(INVITED_WORDS)).toBeVisible();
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
  const d = await phone(PHONE_D_EMAIL);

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
  await c.page.getByLabel("Email address").fill(PHONE_A_EMAIL);
  await c.page.getByRole("button", { name: "Send code" }).click();
  await expect(c.page.getByLabel("Code")).toBeVisible();
  await c.page.getByLabel("Code").fill(await signInCode(PHONE_A_EMAIL));
  await c.page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(c.list.addLink()).toBeVisible();

  // Neither the item nor a "waiting" change came with it, here or on the first household's other
  // phone; and it never reached the household it was made in (its owner never signed back in).
  await expect(c.list.openLine(unsent)).toHaveCount(0);
  await expect(c.list.chip(/changes? waiting/)).toHaveCount(0);
  await c.page.waitForTimeout(4000);
  await expect(b.list.openLine(unsent)).toHaveCount(0);
  await expect(c.list.openLine(unsent)).toHaveCount(0);
  await expect(d.list.openLine(unsent)).toHaveCount(0);
});
