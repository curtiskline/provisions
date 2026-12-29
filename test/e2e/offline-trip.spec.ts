import { PHONE_A_EMAIL, PHONE_B_EMAIL } from "./env.ts";
import {
  attemptNames,
  endSessions,
  expect,
  rememberSession,
  signIn,
  slowCommits,
  test,
} from "./helpers.ts";

// A shopping trip with the connection gone. Offline is `context.setOffline(true)`: it fails every
// request of the context, the service worker's included, so the app sees what a phone in airplane
// mode sees (the browser also reports itself offline). Making only /api/ requests fail by routing
// would not work: the service worker's own fetches do not pass through page routing.

const SYNC_WAIT = 15_000;

test("offline on phone A while B edits: both phones end with the same list, the four checks count as bought", async ({
  phone,
}, testInfo) => {
  const named = attemptNames(testInfo);
  const a = await phone(PHONE_A_EMAIL);
  const b = await phone(PHONE_B_EMAIL);

  // Before the trip: five lines made on A and seen on B.
  const trip = [
    named("Tripfig one"),
    named("Tripfig two"),
    named("Tripfig three"),
    named("Tripfig four"),
    named("Tripfig gone"),
  ];
  const addA = await a.list.openAdd();
  for (const name of trip) await addA.add(name);
  await addA.back();
  for (const name of trip) await expect(b.list.openLine(name)).toBeVisible({ timeout: SYNC_WAIT });

  // A loses the connection, checks four lines and adds one.
  await a.context.setOffline(true);
  await expect(a.list.chip(/Offline/)).toBeVisible();
  for (const name of trip.slice(0, 4)) await a.list.check(name);
  const addOffline = await a.list.openAdd();
  await addOffline.add(named("Tripfig from A"));
  await addOffline.back();
  await expect(a.list.chip(/changes? waiting/)).toBeVisible();

  // B, meanwhile, adds two and removes one.
  const addB = await b.list.openAdd();
  await addB.add(named("Tripfig from B one"));
  await addB.add(named("Tripfig from B two"));
  await addB.back();
  await b.list.remove(named("Tripfig gone"));

  // A reconnects.
  await a.context.setOffline(false);
  await expect(a.list.chip(/Offline|waiting/)).toHaveCount(0, { timeout: SYNC_WAIT });

  const open = [named("Tripfig from A"), named("Tripfig from B one"), named("Tripfig from B two")];
  const checked = trip.slice(0, 4);
  for (const { list } of [a, b]) {
    for (const name of open) await expect(list.openLine(name)).toBeVisible({ timeout: SYNC_WAIT });
    for (const name of checked)
      await expect(list.checkedLine(name)).toBeVisible({ timeout: SYNC_WAIT });
    await expect(list.openLine(named("Tripfig gone"))).toHaveCount(0);
    await expect(list.checkedLine(named("Tripfig gone"))).toHaveCount(0);
  }

  // The four checked lines count as bought today: they rank on B's Add grid, the others do not.
  const grid = await b.list.openAdd();
  for (const name of checked) await expect(grid.tile(name)).toBeVisible();
  for (const name of open) await expect(grid.tile(name)).toHaveCount(0);
});

test("an ended session keeps working locally and delivers its changes after signing in again", async ({
  phone,
}, testInfo) => {
  const named = attemptNames(testInfo);
  // A signs in from nothing through the real screen (no cached session), then again after the end.
  const a = await phone(PHONE_A_EMAIL, { fresh: true });
  const b = await phone(PHONE_B_EMAIL);

  const addA = await a.list.openAdd();
  await addA.add(named("Sessionfig one"));
  await addA.add(named("Sessionfig two"));
  await addA.back();
  await expect(b.list.openLine(named("Sessionfig two"))).toBeVisible({ timeout: SYNC_WAIT });

  // The deployer ends A's session mid-trip. A's next sync finds out; B is not affected.
  await endSessions(PHONE_A_EMAIL);
  await expect(a.list.chip("Sign in to sync")).toBeVisible({ timeout: SYNC_WAIT });

  // A keeps checking off, locally.
  await a.list.check(named("Sessionfig one"));
  await a.list.check(named("Sessionfig two"));
  await expect(a.list.chip(/changes? waiting/)).toHaveCount(0);
  await expect(b.list.openLine(named("Sessionfig one"))).toBeVisible();

  // Sign in again from the banner; the waiting changes arrive on B.
  await a.page.getByRole("button", { name: "Sign in to sync" }).click();
  await signIn(a.page, PHONE_A_EMAIL);
  await expect(a.list.addLink()).toBeVisible();
  // The old cached session was just ended; this one is the live one for the tests that follow.
  await rememberSession(a.context, PHONE_A_EMAIL);
  await expect(b.list.checkedLine(named("Sessionfig one"))).toBeVisible({ timeout: SYNC_WAIT });
  await expect(b.list.checkedLine(named("Sessionfig two"))).toBeVisible({ timeout: SYNC_WAIT });
  await expect(a.list.checkedLine(named("Sessionfig two"))).toBeVisible();
});

test("with the service worker installed and the network off, a reload shows the list", async ({
  phone,
}, testInfo) => {
  const named = attemptNames(testInfo);
  const a = await phone(PHONE_A_EMAIL);
  const add = await a.list.openAdd();
  await add.add(named("Reloadfig one"));
  await add.add(named("Reloadfig two"));
  await add.back();
  await a.list.check(named("Reloadfig two"));

  // Everything has reached the server before the network goes.
  await expect(a.list.chip(/waiting/)).toHaveCount(0, { timeout: SYNC_WAIT });
  await a.page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await a.page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  await a.context.setOffline(true);
  await a.page.reload();

  await expect(a.list.openLine(named("Reloadfig one"))).toBeVisible();
  await expect(a.list.checkedLine(named("Reloadfig two"))).toBeVisible();
  await expect(a.page.getByLabel("Email address")).toHaveCount(0);
  await expect(a.page.getByText("Needs a connection")).toHaveCount(0);
});

test("what the screen shows is on disk: an add, check, un-check, edit and remove survive an immediate offline reload", async ({
  phone,
}, testInfo) => {
  // A name of its own per attempt: a failed attempt leaves its item on the shared household, and a
  // retry that typed the same name would find it instead of adding it.
  const item = attemptNames(testInfo)("Durafig");
  // A check shown on the screen but still being written when the page is reloaded came back open
  // with "1 change waiting" (the add that did land). Every write takes 400 ms here, so the page is
  // reloaded well inside the window; the screen must not have shown anything the disk lacks.
  const a = await phone(PHONE_A_EMAIL);
  await a.page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await a.page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  async function reloadOffline(): Promise<void> {
    await a.context.setOffline(true);
    await a.page.reload();
  }
  async function backOnline(): Promise<void> {
    await a.context.setOffline(false);
    await expect(a.list.chip(/Offline|waiting/)).toHaveCount(0, { timeout: SYNC_WAIT });
  }

  // An add.
  await slowCommits(a.page, 400);
  const add = await a.list.openAdd();
  await add.add(item);
  await add.back();
  await reloadOffline();
  await expect(a.list.openLine(item)).toBeVisible();
  await backOnline();

  // A check. The network goes first: the test then asserts that the check is still waiting to be
  // sent, and with the network up it sometimes reached the server before the reload.
  await slowCommits(a.page, 400);
  await a.context.setOffline(true);
  await a.list.check(item);
  await reloadOffline();
  await expect(a.list.checkedLine(item)).toBeVisible();
  await expect(a.list.chip(/1 change waiting/)).toBeVisible();
  await backOnline();

  // An un-check.
  await slowCommits(a.page, 400);
  await a.list.uncheck(item);
  await reloadOffline();
  await expect(a.list.openLine(item)).toBeVisible();
  await backOnline();

  // An edit.
  await slowCommits(a.page, 400);
  await a.list.setNote(item, "2 litres");
  await reloadOffline();
  await expect(a.list.noteLine(item, "2 litres")).toBeVisible();
  await backOnline();

  // A remove.
  await slowCommits(a.page, 400);
  await a.list.remove(item);
  await reloadOffline();
  await expect(a.list.addLink()).toBeVisible();
  await expect(a.page.getByText(item)).toHaveCount(0);
  await backOnline();
});
