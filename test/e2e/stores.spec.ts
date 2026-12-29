import type { Page } from "@playwright/test";
import { PHONE_A_EMAIL, PHONE_B_EMAIL } from "./env.ts";
import { attemptNames, expect, type ListPage, test } from "./helpers.ts";

// Stores on screen. The household is shared with the other specs, so the built-in stores are never
// renamed or removed here, a store this spec makes is removed again, and so is every line it adds
// (a leftover open line in a second store would turn the other specs' lists into titled sections).

const SYNC_WAIT = 15_000;
const exact = (name: string) => ({ name, exact: true });

/** The titled section of one store on the list. */
const section = (page: Page, store: string) => page.getByRole("region", exact(store));
const title = (page: Page, store: string) =>
  page.getByRole("heading", { level: 2, ...exact(store) });

/** Adds default-store lines from the Add screen and goes back to the list. */
async function addLines(list: ListPage, names: string[]): Promise<void> {
  const add = await list.openAdd();
  for (const name of names) await add.add(name);
  await add.back();
}

/** Opens a line's edit sheet and its store picker. */
async function openPicker(page: Page, line: string, current: string) {
  await page.getByRole("button", exact(`Edit ${line}`)).click();
  const sheet = page.getByRole("dialog", exact("Edit item"));
  await sheet.getByRole("button", exact(`Store: ${current}`)).click();
  return sheet;
}

async function closeSheet(page: Page, sheet: string): Promise<void> {
  await page.getByRole("dialog", exact(sheet)).getByRole("button", exact("Close")).click();
  await expect(page.getByRole("dialog", exact(sheet))).toBeHidden();
}

// Clean-up runs in afterEach, so a failure part-way through cannot leave open lines in a second
// store (which would make the lists of the specs that follow titled sections) or a stray store.
const cleanups: Array<() => Promise<void>> = [];

test.afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) {
    try {
      await run();
    } catch {
      // Best effort: the test's own failure is the one to report.
    }
  }
});

/** Removes these lines from the list at the end of the test, whatever happened. */
function cleanLines(page: Page, list: ListPage, names: string[]): void {
  cleanups.push(async () => {
    await page.goto("/");
    await expect(list.addLink()).toBeVisible();
    for (const name of names) {
      if ((await page.getByRole("button", exact(`Edit ${name}`)).count()) > 0)
        await list.remove(name);
    }
  });
}

/** Removes this store at the end of the test if it is still there. Register before cleanLines. */
function cleanStore(page: Page, list: ListPage, store: string): void {
  cleanups.push(async () => {
    await page.goto("/");
    await expect(list.addLink()).toBeVisible();
    await page.getByRole("button", { name: /^Settings/ }).click();
    const settings = page.getByRole("dialog", exact("Settings"));
    await settings.getByRole("button", { name: /^Stores: \d+$/ }).click();
    if ((await settings.getByRole("button", exact(`Remove ${store}`)).count()) > 0) {
      await removeStoreInSettings(page, store, true);
    }
  });
}

/** Settings → Stores → Remove <store>, confirmed (`open`: the Stores view is already showing). */
async function removeStoreInSettings(page: Page, store: string, open = false): Promise<void> {
  const settings = page.getByRole("dialog", exact("Settings"));
  if (!open) {
    await page.getByRole("button", { name: /^Settings/ }).click();
    await settings.getByRole("button", { name: /^Stores: \d+$/ }).click();
  }
  await settings.getByRole("button", exact(`Remove ${store}`)).click();
  await settings.getByRole("alert").getByRole("button", exact("Remove")).click();
  await expect(settings.getByRole("button", exact(`Rename ${store}`))).toHaveCount(0);
  await settings.getByRole("button", exact("Close")).click();
  await expect(settings).toBeHidden();
}

test("a new item is filed under the store chosen on the Add screen, which resets when Add reopens", async ({
  phone,
}, testInfo) => {
  const named = attemptNames(testInfo);
  const [plain, pills] = [named("Stubloaf"), named("Stubpills")];
  const a = await phone(PHONE_A_EMAIL);
  const { page, list } = a;

  cleanLines(page, list, [plain, pills]);
  await addLines(list, [plain]);
  const add = await list.openAdd();
  await add.search().fill(pills);
  await page.getByRole("button", exact("Store: Grocery Store")).click();
  await page
    .getByRole("dialog", exact("Choose a store"))
    .getByRole("button", exact("Drugstore"))
    .click();
  await expect(page.getByRole("button", exact("Store: Drugstore"))).toBeVisible();
  // The Add row, not Enter: Enter would take the first fuzzy match if another name resembles it.
  await page.getByRole("button", exact(`Add “${pills}”`)).click();
  await expect(page.getByText(`Added ${pills}`)).toBeVisible();

  // Open the Add screen again: the selector is back on the default store.
  await add.back();
  await expect(title(page, "Grocery Store")).toBeVisible();
  await expect(title(page, "Drugstore")).toBeVisible();
  await expect(
    section(page, "Drugstore").getByRole("button", exact(`${pills}. Check off`)),
  ).toBeVisible();
  const again = await list.openAdd();
  await again.search().fill(`${pills} again`);
  await expect(page.getByRole("button", exact("Store: Grocery Store"))).toBeVisible();
  await again.search().fill("");
  await again.back();
});

test("choosing a store on a line moves it; 'New store…' makes one and files the line in it", async ({
  phone,
}, testInfo) => {
  const named = attemptNames(testInfo);
  const [stay, move, newShop] = [named("Stubrice"), named("Stubsoap"), named("Corner shop")];
  const a = await phone(PHONE_A_EMAIL);
  const { page, list } = a;
  cleanStore(page, list, newShop);
  cleanLines(page, list, [stay, move]);
  await addLines(list, [stay, move]);

  // (b) to Target.
  const sheet = await openPicker(page, move, "Grocery Store");
  await sheet.getByRole("button", exact("Target")).click();
  await closeSheet(page, "Edit item");
  await expect(
    section(page, "Target").getByRole("button", exact(`${move}. Check off`)),
  ).toBeVisible();
  await expect(
    section(page, "Grocery Store").getByRole("button", exact(`${stay}. Check off`)),
  ).toBeVisible();

  // (c) a store made on the spot.
  const picker = await openPicker(page, move, "Target");
  await picker.getByRole("button", exact("New store…")).click();
  await picker.getByLabel("New store name").fill(newShop);
  await picker.getByRole("button", exact("Save store")).click();
  await closeSheet(page, "Edit item");
  await expect(
    section(page, newShop).getByRole("button", exact(`${move}. Check off`)),
  ).toBeVisible();

  // (e) removing that store puts the line back under the default store at once.
  await removeStoreInSettings(page, newShop);
  // Both lines are in the default store now, so the list is one untitled list again.
  await expect(list.openLine(move)).toBeVisible();
  await expect(title(page, newShop)).toHaveCount(0);
  await expect(page.getByRole("region", exact(newShop))).toHaveCount(0);

  // Escape steps back through Settings without the browser's limit on prevented `cancel` events
  // closing the sheet: the third and fourth presses below are the ones that used to fail.
  await page.getByRole("button", { name: /^Settings/ }).click();
  const settings = page.getByRole("dialog", exact("Settings"));
  const storesRow = settings.getByRole("button", { name: /^Stores: \d+$/ });
  const storesView = settings.getByRole("heading", exact("Stores"));
  await storesRow.click();
  await settings.getByRole("button", exact("Rename Grocery Store")).click();
  await expect(settings.getByRole("button", exact("Save"))).toBeVisible();
  await page.keyboard.press("Escape"); // the rename form closes
  await expect(settings.getByRole("button", exact("Save"))).toHaveCount(0);
  await expect(storesView).toBeVisible();
  await page.keyboard.press("Escape"); // back to the Settings list
  await expect(storesRow).toBeVisible();
  await storesRow.click();
  await expect(storesView).toBeVisible();
  await page.keyboard.press("Escape"); // back to the Settings list again; the sheet stays
  await expect(storesRow).toBeVisible();
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape"); // nothing inner left: the sheet closes
  await expect(settings).toBeHidden();
});

test("a line moved to another store on phone A shows under it on phone B within a poll", async ({
  phone,
}, testInfo) => {
  const named = attemptNames(testInfo);
  const [stay, move] = [named("Stubtea"), named("Stubfoil")];
  const a = await phone(PHONE_A_EMAIL);
  const b = await phone(PHONE_B_EMAIL);
  cleanLines(a.page, a.list, [stay, move]);
  await addLines(a.list, [stay, move]);
  for (const name of [stay, move])
    await expect(b.list.openLine(name)).toBeVisible({ timeout: SYNC_WAIT });

  const sheet = await openPicker(a.page, move, "Grocery Store");
  await sheet.getByRole("button", exact("Target")).click();
  await closeSheet(a.page, "Edit item");

  await expect(
    section(b.page, "Target").getByRole("button", exact(`${move}. Check off`)),
  ).toBeVisible({ timeout: SYNC_WAIT });
  await expect(
    section(b.page, "Grocery Store").getByRole("button", exact(`${stay}. Check off`)),
  ).toBeVisible();
});
