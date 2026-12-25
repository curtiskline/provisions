import { PHONE_A_EMAIL, PHONE_B_EMAIL } from "./env.ts";
import { attemptNames, expect, test } from "./helpers.ts";

// Two phones, one household. The poll is three seconds, so "within five seconds" is one poll plus
// the round trip.

test("an add on phone A appears on phone B within five seconds", async ({ phone }, testInfo) => {
  const item = attemptNames(testInfo)("Quillberry jam");
  const a = await phone(PHONE_A_EMAIL);
  const b = await phone(PHONE_B_EMAIL);

  const add = await a.list.openAdd();
  await add.add(item);
  await add.back();

  await expect(b.list.openLine(item)).toBeVisible({ timeout: 5000 });
});
