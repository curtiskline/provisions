import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { emailAppName, sendSignInCode, signInCodeEmail } from "../../worker/email/send.ts";
import { installFakePlunk } from "./helpers.ts";

const plunk = installFakePlunk();
const env = {
  PLUNK_API_KEY: "test-plunk-key",
  EMAIL_FROM: "sender@example.com",
  APP_NAME: "Our List",
};
const CODE = "482913";

let logged: string[];
beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  vi.spyOn(console, "log").mockImplementation(capture);
});
afterEach(() => vi.restoreAllMocks());

test("sends one Plunk request with the key, the configured sender and a short plain body", async () => {
  const result = await sendSignInCode(env, "someone@example.com", CODE);
  expect(result).toEqual({ ok: true });
  expect(plunk.calls).toHaveLength(1);
  const [sent] = plunk.calls;
  expect(sent?.url).toBe("https://next-api.useplunk.com/v1/send");
  expect(sent?.authorization).toBe("Bearer test-plunk-key");
  expect(sent?.payload).toMatchObject({
    to: "someone@example.com",
    from: { name: "Our List", email: "sender@example.com" },
  });
  expect(sent?.payload.subscribed).toBe(false);
  expect(sent?.payload.subject).toContain("Our List");
  expect(sent?.payload.body).toContain(CODE);
  expect(sent?.payload.body).toContain("10 minutes");
  expect(logged).toEqual([]);
});

test.each([
  ["a custom name", "Pantry Pal", "Pantry Pal"],
  ["unset", undefined, "Provisions"],
  ["empty", "", "Provisions"],
  ["only whitespace", "  \t ", "Provisions"],
  ["only control characters", "\r\n\u0000", "Provisions"],
  ["a CR and LF", "Our\r\nBcc: x@example.com List", "Our Bcc: x@example.com List"],
  ["a control character", "Our\u0007List\u007f", "Our List"],
  ["runs of whitespace", "  Our   \t List ", "Our List"],
])("the sender's name for %s", async (_what, appName, expected) => {
  expect(emailAppName({ APP_NAME: appName })).toBe(expected);
  await sendSignInCode({ ...env, APP_NAME: appName }, "someone@example.com", CODE);
  expect(plunk.calls.at(-1)?.payload.from).toEqual({ name: expected, email: "sender@example.com" });
});

test("an over-long app name is cut to 64 characters", async () => {
  const name = emailAppName({ APP_NAME: "x".repeat(200) });
  expect(name).toBe("x".repeat(64));
  await sendSignInCode({ ...env, APP_NAME: "x".repeat(200) }, "someone@example.com", CODE);
  expect(plunk.calls.at(-1)?.payload.from.name).toBe("x".repeat(64));
});

test("escapes the app name in the body", () => {
  const email = signInCodeEmail({ ...env, APP_NAME: "<b>x</b>" }, "a@example.com", CODE);
  expect("body" in email && email.body).not.toContain("<b>x</b>");
});

test("a Plunk error status is returned, not thrown, and the log has no code or address", async () => {
  plunk.mode = 500;
  const result = await sendSignInCode(env, "someone@example.com", CODE);
  expect(result).toEqual({ ok: false, error: "http_error", status: 500 });
  const log = logged.join("\n");
  expect(log).toContain("email.send_failed");
  expect(log).not.toContain(CODE);
  expect(log).not.toContain("someone@example.com");
  expect(log).not.toContain("test-plunk-key");
});

test("a rejected fetch is returned, not thrown, and the log has no code or address", async () => {
  plunk.mode = "throw";
  const result = await sendSignInCode(env, "someone@example.com", CODE);
  expect(result).toEqual({ ok: false, error: "network_error" });
  const log = logged.join("\n");
  expect(log).not.toContain(CODE);
  expect(log).not.toContain("someone@example.com");
});

test("a missing sender or key sends nothing", async () => {
  expect(await sendSignInCode({ ...env, EMAIL_FROM: "" }, "a@example.com", CODE)).toEqual({
    ok: false,
    error: "not_configured",
  });
  expect(await sendSignInCode({ ...env, PLUNK_API_KEY: undefined }, "a@example.com", CODE)).toEqual(
    {
      ok: false,
      error: "not_configured",
    },
  );
  expect(plunk.calls).toEqual([]);
});

test("the Plunk request carries a time limit of 8 seconds", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  await sendSignInCode(env, "someone@example.com", CODE);
  expect(timeout).toHaveBeenCalledWith(8000);
  expect(plunk.lastSignal).toBeInstanceOf(AbortSignal);
});

test("a timed-out request is one network_error line with no code or address", async () => {
  plunk.mode = "timeout";
  const result = await sendSignInCode(env, "someone@example.com", CODE);
  expect(result).toEqual({ ok: false, error: "network_error" });
  expect(logged).toHaveLength(1);
  expect(logged[0]).toContain("email.send_failed");
  expect(logged.join("\n")).not.toContain(CODE);
  expect(logged.join("\n")).not.toContain("someone@example.com");
});

test("EMAIL_SENDING=off sends nothing and makes no network call, and logs nothing", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const result = await sendSignInCode(
    { ...env, EMAIL_SENDING: "off" },
    "someone@example.com",
    CODE,
  );
  expect(result).toEqual({ ok: false, error: "sending_off" });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(plunk.calls).toEqual([]);
  expect(logged).toEqual([]);
});

test("only the exact value off stops sending", async () => {
  for (const value of ["OFF", "on", "", "false", " off"]) {
    plunk.calls = [];
    const result = await sendSignInCode({ ...env, EMAIL_SENDING: value }, "a@example.com", CODE);
    expect(result, value).toEqual({ ok: true });
    expect(plunk.calls).toHaveLength(1);
  }
});
