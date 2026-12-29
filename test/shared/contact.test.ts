import { describe, expect, test } from "vitest";
import { isContactAddress } from "../../shared/contact.ts";

describe("isContactAddress", () => {
  test.each(["me@example.com", "first.last+shop@example.com", "a_b-c@example.com"])(
    "accepts %j",
    (good) => {
      expect(isContactAddress(good)).toBe(true);
    },
  );

  test.each([
    "me@example.com?subject=x",
    "me@example.com&cc=a",
    "me@example.com#top",
    "a%40b@example.com",
    "me@example.com/path",
    "me\\you@example.com",
    "mailto:me@example.com",
    "me@example.com=1",
    "a?b@example.com",
    "me@example.com?subject",
    "not an address",
    "a@b",
    "<a@example.com>",
    "a@example.com, b@example.com",
    `${"a".repeat(250)}@example.com`,
  ])("refuses %j", (bad) => {
    expect(isContactAddress(bad)).toBe(false);
  });
});
