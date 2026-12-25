import { describe, expect, test } from "vitest";
import { isAllowed, parseAllowList } from "../../worker/allowlist.ts";

describe("allow-list", () => {
  const raw = " First@Example.com , second@example.com,, ";

  test("accepts differing case and surrounding spaces", () => {
    expect(isAllowed(raw, "first@example.com")).toBe(true);
    expect(isAllowed(raw, "  FIRST@EXAMPLE.COM ")).toBe(true);
    expect(isAllowed(raw, "Second@Example.com")).toBe(true);
  });

  test("rejects a plus-suffixed variant and a dotted variant", () => {
    expect(isAllowed(raw, "first+shopping@example.com")).toBe(false);
    expect(isAllowed("a.b@example.com", "ab@example.com")).toBe(false);
  });

  test("an empty or missing list admits nobody, including the empty address", () => {
    expect(isAllowed("", "first@example.com")).toBe(false);
    expect(isAllowed(" , ,", "")).toBe(false);
    expect(isAllowed(undefined, "first@example.com")).toBe(false);
  });

  test("ignores empty entries and rejects non-strings", () => {
    expect([...parseAllowList(raw)]).toEqual(["first@example.com", "second@example.com"]);
    expect(isAllowed(raw, undefined)).toBe(false);
    expect(isAllowed(raw, 42)).toBe(false);
  });
});
