import { PHONE_A_EMAIL } from "./env.ts";
import {
  attemptNames,
  callConnectorTool,
  createConnectorKey,
  expect,
  revokeConnectorKey,
  test,
} from "./helpers.ts";

// What Claude's servers do: call the connector over HTTP with an API key. The signed-in phone is
// the proof: it shows the new line within one poll (three seconds) and the round trip.

test("an item added through the connector appears on a signed-in phone", async ({
  phone,
}, testInfo) => {
  const item = attemptNames(testInfo)("Quillmelon");
  const a = await phone(PHONE_A_EMAIL);
  const key = await createConnectorKey(PHONE_A_EMAIL);
  try {
    const result = await callConnectorTool(key, "add_items", {
      items: [{ name: item, note: "2 tins" }],
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ added: 1, alreadyOnList: 0, invalid: 0 });

    await expect(a.list.noteLine(item, "2 tins")).toBeVisible({ timeout: 5000 });

    // Asking again changes nothing: it is already on the list.
    const again = await callConnectorTool(key, "add_items", { items: [{ name: item }] });
    expect(again.structuredContent).toMatchObject({ added: 0, alreadyOnList: 1 });
  } finally {
    await revokeConnectorKey(PHONE_A_EMAIL);
  }
});
