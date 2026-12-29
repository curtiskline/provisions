// The invitation email: the exact words, what may never appear in it, the site address it links to,
// and the one decision about whether to send it.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { INVITE_TTL_MS } from "../../shared/household-rules.ts";
import {
  buildInvitation,
  emailInvitation,
  nameForEmail,
  siteAddress,
} from "../../worker/email/invitation.ts";
import type { InviteEmail } from "../../worker/households.ts";
import { installFakePlunk } from "./helpers.ts";

const plunk = installFakePlunk();

const HOUSEHOLD = "household-id-1";
const URL_OK = "https://list.example.com";
const MAIL = {
  PLUNK_API_KEY: "test-plunk-key",
  EMAIL_FROM: "sender@example.com",
  APP_NAME: "Provisions",
  APP_URL: URL_OK,
};
const OPERATOR_INVITE: InviteEmail = {
  address: "invitee@example.com",
  householdName: "Alder Family",
  inviterAddress: null,
};
const MEMBER_INVITE: InviteEmail = { ...OPERATOR_INVITE, inviterAddress: "owner@example.com" };

let logged: string[];
beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  vi.spyOn(console, "log").mockImplementation(capture);
});
afterEach(() => vi.restoreAllMocks());

describe("the words", () => {
  test("the subject is fixed and holds no household name and no address", () => {
    for (const invite of [OPERATOR_INVITE, MEMBER_INVITE]) {
      const built = buildInvitation(invite, URL_OK, "Provisions");
      expect(built?.subject).toBe("You're invited to a shopping list on Provisions");
    }
  });

  test("from a member: the exact text", () => {
    expect(buildInvitation(MEMBER_INVITE, URL_OK, "Provisions")?.paragraphs.join("\n\n")).toBe(
      [
        "owner@example.com invited you to the shopping list Alder Family on Provisions.",
        "Open https://list.example.com and sign in with this email address. You will get a 6-digit code by email; there is no password.",
        "On an iPhone, add the site to your Home Screen first and sign in there.",
        "This invitation lasts 7 days.",
      ].join("\n\n"),
    );
  });

  test("from the operator: the exact text", () => {
    expect(buildInvitation(OPERATOR_INVITE, URL_OK, "Provisions")?.paragraphs.join("\n\n")).toBe(
      [
        "You have been invited to the shopping list Alder Family on Provisions.",
        "Open https://list.example.com and sign in with this email address. You will get a 6-digit code by email; there is no password.",
        "On an iPhone, add the site to your Home Screen first and sign in there.",
        "This invitation lasts 7 days.",
      ].join("\n\n"),
    );
  });

  test("the days come from the rules' constant, and an invitation that never expires omits the sentence", () => {
    expect(INVITE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    const forever = buildInvitation(OPERATOR_INVITE, URL_OK, "Provisions", null);
    expect(forever?.paragraphs.join("\n\n")).not.toContain("lasts");
    expect(forever?.html).not.toContain("lasts");
    const oneDay = buildInvitation(OPERATOR_INVITE, URL_OK, "Provisions", 24 * 60 * 60 * 1000);
    expect(oneDay?.paragraphs.join("\n\n")).toContain("This invitation lasts 1 day.");
  });

  test("the HTML says the same, the link is the site address, and the variable text is escaped", () => {
    const built = buildInvitation(
      {
        householdName: "Tom & Jerry's",
        inviterAddress: "o+w@example.com",
      },
      URL_OK,
      'The <b>"List"</b>',
    );
    expect(built?.html).toContain("Tom &amp; Jerry's");
    expect(built?.html).toContain("The &lt;b&gt;&quot;List&quot;&lt;/b&gt;");
    expect(built?.html).not.toContain("<b>");
    expect(built?.html).toContain(`<a href="${URL_OK}">${URL_OK}</a>`);
    expect(built?.html.match(/<a /g)).toHaveLength(1);
    // The text part is plain: nothing is escaped there.
    expect(built?.paragraphs.join("\n\n")).toContain("Tom & Jerry's");
  });
});

describe("what may never be written into it", () => {
  const hostile: [string, string][] = [
    ["a web address", "https://evil.example/x"],
    ["a scheme without slashes", "http:evil"],
    ["a bare web address", "www.evil.example"],
    ["a protocol-relative link", "go //evil"],
    ["angle brackets", "<b>Alder</b>"],
    ["a closing angle bracket", "Alder>"],
    ["a control character", "Alder\u0007Family"],
    ["a newline", "Alder\nFamily"],
    ["a right-to-left override", "Alder\u202eylimaF"],
    ["a zero-width joiner", "Alder\u200dFamily"],
    ["a zero-width space", "Alder\u200bFamily"],
    ["a byte order mark", "\ufeffAlder"],
    ["a word joiner", "Alder\u2060Family"],
    ["a line separator", "Alder\u2028Family"],
    ["an empty name", ""],
    ["a name that is only spaces", "   "],
    ["a name with doubled spaces (not what the rules store)", "Alder  Family"],
    ["a name that is too long", "A".repeat(41)],
  ];

  test.each(hostile)("a household name with %s is refused: nothing is built", (_what, name) => {
    expect(nameForEmail(name)).toBeNull();
    expect(
      buildInvitation({ householdName: name, inviterAddress: null }, URL_OK, "Provisions"),
    ).toBeNull();
  });

  test("an ordinary name, with an apostrophe and an ampersand, is fine", () => {
    expect(nameForEmail("Tom & Jerry's")).toBe("Tom & Jerry's");
    expect(nameForEmail("Müller-Åström")).toBe("Müller-Åström");
  });

  test.each([
    ["not an address", "somebody"],
    ["with markup", "<x@example.com>"],
    ["with a display name", "Some One <x@example.com>"],
    ["upper case (not as stored)", "Owner@Example.com"],
    ["with a newline", "x@example.com\nBcc: y@example.com"],
    ["empty", ""],
  ])("an inviter address %s is refused", (_what, inviterAddress) => {
    expect(
      buildInvitation({ householdName: "Alder", inviterAddress }, URL_OK, "Provisions"),
    ).toBeNull();
  });

  test("the app name cannot break the HTML", () => {
    const built = buildInvitation(OPERATOR_INVITE, URL_OK, "<script>x</script>");
    expect(built?.html).not.toContain("<script>");
  });
});

describe("the site address", () => {
  test.each([
    ["https://list.example.com", "https://list.example.com"],
    ["https://list.example.com/", "https://list.example.com"],
    ["  https://list.example.com  ", "https://list.example.com"],
    ["HTTPS://List.Example.COM", "https://list.example.com"],
    ["https://list.example.com:8443", "https://list.example.com:8443"],
    ["https://provisions.my-name.workers.dev", "https://provisions.my-name.workers.dev"],
    ["http://localhost", "http://localhost"],
    ["http://localhost:5173", "http://localhost:5173"],
    ["http://127.0.0.1:8787/", "http://127.0.0.1:8787"],
  ])("%s is accepted as %s", (raw, expected) => {
    expect(siteAddress(raw)).toBe(expected);
  });

  test.each([
    ["a path", "https://list.example.com/app"],
    ["a query", "https://list.example.com/?x=1"],
    ["a query without a path", "https://list.example.com?x=1"],
    ["a fragment", "https://list.example.com#top"],
    ["credentials", "https://user:pass@list.example.com"],
    ["javascript:", "javascript:alert(1)"],
    ["a data address", "data:text/html,hi"],
    ["plain http to a real host", "http://list.example.com"],
    ["plain http to a look-alike of localhost", "http://localhost.example.com"],
    ["a different scheme", "ftp://list.example.com"],
    ["no scheme", "list.example.com"],
    ["a port that is not a port", "https://list.example.com:99999"],
    ["port zero", "https://list.example.com:0"],
    ["a space in the host", "https://list .example.com"],
    ["an angle bracket", "https://list.example.com<"],
    ["a quote", 'https://list.example.com"'],
    ["a double slash after the host", "https://list.example.com//"],
    ["an empty string", ""],
    ["whitespace", "   "],
  ])("%s counts as unset", (_what, raw) => {
    expect(siteAddress(raw)).toBeNull();
  });

  test("anything that is not a string counts as unset", () => {
    expect(siteAddress(undefined)).toBeNull();
    expect(siteAddress(null)).toBeNull();
    expect(siteAddress(42)).toBeNull();
  });
});

describe("the decision and the send", () => {
  test("a usable invitation is sent once, through the sender, to the invited address, with the link", async () => {
    const outcome = await emailInvitation(MAIL, HOUSEHOLD, MEMBER_INVITE);
    expect(outcome).toBe("sent");
    expect(plunk.calls).toHaveLength(1);
    const [sent] = plunk.calls;
    expect(sent?.payload).toMatchObject({
      to: "invitee@example.com",
      from: { name: "Provisions", email: "sender@example.com" },
      subject: "You're invited to a shopping list on Provisions",
      subscribed: false,
    });
    expect(sent?.payload.body).toContain(`<a href="${URL_OK}">`);
    expect(sent?.payload.body).toContain("owner@example.com invited you to the shopping list");
  });

  test("the sender's name is the custom app name, cleaned", async () => {
    await emailInvitation({ ...MAIL, APP_NAME: "Our\r\nList" }, HOUSEHOLD, MEMBER_INVITE);
    expect(plunk.calls.at(-1)?.payload.from).toEqual({
      name: "Our List",
      email: "sender@example.com",
    });
  });

  test("an empty app name gives Provisions as the sender's name", async () => {
    await emailInvitation({ ...MAIL, APP_NAME: "  " }, HOUSEHOLD, MEMBER_INVITE);
    expect(plunk.calls.at(-1)?.payload.from.name).toBe("Provisions");
  });

  test("the link comes only from the setting: the invitation's own text is never used for it", async () => {
    await emailInvitation(MAIL, HOUSEHOLD, {
      ...OPERATOR_INVITE,
      householdName: "Alder Family",
    });
    const hrefs = [...(plunk.calls[0]?.payload.body.matchAll(/href="([^"]*)"/g) ?? [])];
    expect(hrefs.map((m) => m[1])).toEqual([URL_OK]);
  });

  test("a void invitation sends nothing and says void", async () => {
    expect(await emailInvitation(MAIL, HOUSEHOLD, null)).toBe("void");
    expect(plunk.calls).toEqual([]);
  });

  test("no site address sends nothing", async () => {
    for (const APP_URL of [undefined, "", "https://list.example.com/path", "javascript:1"]) {
      expect(await emailInvitation({ ...MAIL, APP_URL }, HOUSEHOLD, OPERATOR_INVITE)).toBe(
        "no-site-address",
      );
    }
    expect(plunk.calls).toEqual([]);
  });

  test("EMAIL_SENDING=off sends nothing, before any network call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(
      await emailInvitation({ ...MAIL, EMAIL_SENDING: "off" }, HOUSEHOLD, OPERATOR_INVITE),
    ).toBe("sending-off");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(plunk.calls).toEqual([]);
  });

  test("only the exact value off stops sending", async () => {
    for (const EMAIL_SENDING of ["OFF", "Off", "false", "0", "no", " off", ""]) {
      plunk.calls = [];
      const outcome = await emailInvitation({ ...MAIL, EMAIL_SENDING }, HOUSEHOLD, OPERATOR_INVITE);
      expect(outcome, `EMAIL_SENDING=${JSON.stringify(EMAIL_SENDING)}`).toBe("sent");
    }
  });

  test("a refused name sends nothing and is its own outcome", async () => {
    const outcome = await emailInvitation(MAIL, HOUSEHOLD, {
      ...OPERATOR_INVITE,
      householdName: "https://evil.example",
    });
    expect(outcome).toBe("refused-name");
    const inviter = await emailInvitation(MAIL, HOUSEHOLD, {
      ...MEMBER_INVITE,
      inviterAddress: "<x@example.com>",
    });
    expect(inviter).toBe("refused-name");
    expect(plunk.calls).toEqual([]);
  });

  test("a failed send is caught and is its own outcome", async () => {
    plunk.mode = 500;
    expect(await emailInvitation(MAIL, HOUSEHOLD, OPERATOR_INVITE)).toBe("failed");
    plunk.mode = "throw";
    expect(await emailInvitation(MAIL, HOUSEHOLD, OPERATOR_INVITE)).toBe("failed");
    plunk.mode = "timeout";
    expect(await emailInvitation(MAIL, HOUSEHOLD, OPERATOR_INVITE)).toBe("failed");
    expect(await emailInvitation({ ...MAIL, EMAIL_FROM: "" }, HOUSEHOLD, OPERATOR_INVITE)).toBe(
      "failed",
    );
  });

  test("the log holds the household id and the outcome, and no address, name or app address", async () => {
    await emailInvitation(MAIL, HOUSEHOLD, MEMBER_INVITE);
    plunk.mode = 500;
    await emailInvitation(MAIL, HOUSEHOLD, MEMBER_INVITE);
    await emailInvitation({ ...MAIL, APP_URL: undefined }, HOUSEHOLD, MEMBER_INVITE);
    const lines = logged.filter((line) => line.includes("invitation.email"));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { event: "invitation.email", household: HOUSEHOLD, outcome: "sent" },
      { event: "invitation.email", household: HOUSEHOLD, outcome: "failed" },
      { event: "invitation.email", household: HOUSEHOLD, outcome: "no-site-address" },
    ]);
    const all = logged.join("\n");
    for (const secret of [
      "invitee@example.com",
      "owner@example.com",
      "Alder Family",
      "test-plunk-key",
      "list.example.com",
    ]) {
      expect(all, secret).not.toContain(secret);
    }
  });
});
