import { describe, expect, test } from "vitest";
import {
  cleanHouseholdName,
  INVITE_RETENTION_MS,
  INVITE_TTL_MS,
  isHouseholdId,
  isInvitableAddress,
  normalizeAddress,
} from "../../shared/household-rules.ts";
import { normalizeEmail } from "../../worker/allowlist.ts";

describe("household names", () => {
  test.each([
    ["Smith Family", "Smith Family"],
    ["  Smith   Family  ", "Smith Family"],
    ["Smith\tFamily\n", "Smith Family"],
    ["O'Brien & Sons", "O'Brien & Sons"],
    ["O’Brien", "O’Brien"],
    ["Jean-Luc", "Jean-Luc"],
    ["Café 42", "Café 42"],
    ["Cafe\u0301", "Café"], // decomposed input comes out as NFC
    ["Жилой дом", "Жилой дом"],
    ["家族", "家族"],
    ["a", "a"],
    ["x".repeat(40), "x".repeat(40)],
    ["é".repeat(40), "é".repeat(40)],
  ])("%j is accepted as %j", (raw, cleaned) => {
    expect(cleanHouseholdName(raw)).toBe(cleaned);
  });

  test.each([
    "",
    "   ",
    "\u0000\u0007",
    "x".repeat(41),
    "a.b",
    "a/b",
    "a\\b",
    "a:b",
    "me@example",
    "<b>x</b>",
    "a>b",
    "Home 🏠",
    "evil\u202Efdp",
    "a\u200Fb",
    "a\u200Bb",
    "(home)",
    "a_b",
    "a,b",
  ])("%j is refused", (raw) => {
    expect(cleanHouseholdName(raw)).toBeNull();
  });

  test("a non-string is refused", () => {
    expect(cleanHouseholdName(undefined)).toBeNull();
    expect(cleanHouseholdName(5)).toBeNull();
  });
});

describe("addresses", () => {
  test.each([
    "a@example.com",
    "first.last+tag@mail.example.com",
    "a_b-c@sub-domain.example.com",
    `${"a".repeat(64)}@example.com`,
    "x@a.example",
    "1@2.example",
  ])("%s is invitable", (address) => {
    expect(isInvitableAddress(address)).toBe(true);
  });

  test.each([
    "",
    "a@b",
    "a@@example.com",
    "a@b@example.com",
    "a b@example.com",
    "a/b@example.com",
    "http://x@example.com",
    "a:b@example.com",
    "é@example.com",
    "a@exämple.com",
    `${"a".repeat(65)}@example.com`,
    "@example.com",
    "a@",
    "a@-x.example.com",
    "a@x-.example.com",
    "a@x..com",
    "a@.com",
    "a@example.c",
    "a@example.c0m",
    "a@example.123",
    `a@${"b".repeat(64)}.com`,
    `${"a".repeat(60)}@${"b.".repeat(100)}com`,
    "A@example.com", // not normalised yet
    "a@example.com ",
  ])("%j is not invitable", (address) => {
    expect(isInvitableAddress(address)).toBe(false);
  });

  test("a 63-character label is allowed and the 254-character limit holds", () => {
    expect(isInvitableAddress(`a@${"b".repeat(63)}.com`)).toBe(true);
    const host = `${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(56)}.com`;
    expect(`a@${host}`.length).toBe(254);
    expect(isInvitableAddress(`a@${host}`)).toBe(true);
    expect(isInvitableAddress(`a@b${host}`)).toBe(false);
  });

  test("the normaliser agrees with the allow-list's", () => {
    for (const input of [
      "",
      " A@Example.COM ",
      "a@example.com",
      "\tMixed.Case+Tag@Example.com\n",
      "É@EXAMPLE.COM",
      "İ@example.com",
      "   ",
    ]) {
      expect(normalizeAddress(input)).toBe(normalizeEmail(input));
    }
  });
});

test("a household id is the app's plain id", () => {
  expect(isHouseholdId("household")).toBe(true);
  expect(isHouseholdId(crypto.randomUUID())).toBe(true);
  expect(isHouseholdId("a b")).toBe(false);
  expect(isHouseholdId("")).toBe(false);
  expect(isHouseholdId("x".repeat(65))).toBe(false);
});

test("an invitation lives seven days and its row is kept thirty", () => {
  expect(INVITE_TTL_MS).toBe(7 * 24 * 3600 * 1000);
  expect(INVITE_RETENTION_MS).toBe(30 * 24 * 3600 * 1000);
});

test("something that is not a string normalises to an address that is not invitable", () => {
  for (const value of [undefined, null, 5, {}, ["a@example.com"]]) {
    expect(normalizeAddress(value)).toBe("");
    expect(isInvitableAddress(normalizeAddress(value))).toBe(false);
  }
});
