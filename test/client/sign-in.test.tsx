import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../src/app-context.tsx";
import { CODE_LENGTH, createAuthClient } from "../../src/auth/client.ts";
import { PENDING_TTL_MS, savePendingSignIn } from "../../src/auth/pending.ts";
import { MESSAGES, RESEND_COOLDOWN_MS, SignInScreen } from "../../src/screens/SignInScreen.tsx";
import {
  button,
  cleanupMounted,
  click,
  IPHONE_SAFARI_TAB,
  makeApp,
  mount,
  renderApp,
  settle,
  type TestApp,
  text,
  type,
} from "./app-helpers.tsx";

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

const ADDRESS = "alex@example.com";
const KEY = "provisions.sign-in";

/** The sign-in screen alone, wired to a test app's services. */
async function screen(app: TestApp, props: { onSignedIn?: (email: string) => void } = {}) {
  return mount(
    <AppProvider services={app.services}>
      <SignInScreen
        needsConnection={false}
        canCancel={false}
        onSignedIn={props.onSignedIn ?? (() => undefined)}
        onCancel={() => undefined}
      />
    </AppProvider>,
  );
}

async function requestCodeFor(m: { el: HTMLElement }, address = ADDRESS) {
  await type(m.el.querySelector("input[type=email]"), address);
  await click(button(m.el, "Send code"));
  await settle();
}

describe("sign-in: the two steps", () => {
  it("entering an address moves to the code step", async () => {
    const app = makeApp();
    const m = await screen(app);
    await requestCodeFor(m);
    expect(app.auth.sendCode).toHaveBeenCalledExactlyOnceWith(ADDRESS);
    expect(text(m.el)).toContain(ADDRESS);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
    expect(m.el.querySelector("input[type=email]")).toBeNull();
  });

  it("after any address is entered the screen says the same words, and does not claim an email was sent", async () => {
    const seen: string[] = [];
    for (const address of ["member@example.com", "someone-else@example.com"]) {
      const m = await screen(makeApp());
      await requestCodeFor(m, address);
      const shown = text(m.el);
      expect(shown).toContain(
        "If this address was invited, a code is on its way. Use the address your invitation was sent to.",
      );
      expect(shown).not.toContain("we sent");
      seen.push(shown.split(address).join("<address>"));
    }
    expect(seen[0]).toBe(seen[1]);
  });

  it("entering the code lands on the list (whole app)", async () => {
    const app = makeApp();
    app.auth.session.mockResolvedValue({ kind: "signed-out" });
    const m = await renderApp(app);
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "123456");
    await click(button(m.el, "Sign in"));
    await settle();
    expect(app.auth.verifyCode).toHaveBeenCalledWith(ADDRESS, "123456");
    expect(m.el.querySelector("h1")?.textContent).toBe("Provisions");
    expect(text(m.el)).toContain("Add items");
    expect(app.calls).toContain("persist");
    expect(app.calls).toContain("engine.start");
    expect(app.calls).toContain("engine.resume");
    // The pending record is gone once signed in.
    expect(app.storage.data.has(KEY)).toBe(false);
  });

  it("the code field carries the autofill hints and the server's code length", async () => {
    const app = makeApp();
    const m = await screen(app);
    expect(m.el.querySelector("input[type=email]")?.getAttribute("autocomplete")).toBe("email");
    expect(m.el.querySelector("input[type=email]")?.getAttribute("inputmode")).toBe("email");
    await requestCodeFor(m);
    const code = m.el.querySelector("input[name=code]");
    expect(code?.getAttribute("autocomplete")).toBe("one-time-code");
    expect(code?.getAttribute("inputmode")).toBe("numeric");
    expect(code?.getAttribute("maxlength")).toBe(String(CODE_LENGTH));
  });
});

describe("sign-in: reloading", () => {
  it("a reload on the code step returns to it with the address, and requests no code", async () => {
    const app = makeApp();
    const first = await screen(app);
    await requestCodeFor(first);
    expect(app.auth.sendCode).toHaveBeenCalledTimes(1);
    await first.unmount();

    // The phone comes back from the Mail app and the page reloads: a fresh mount, same storage.
    const second = await screen(app);
    expect(text(second.el)).toContain(ADDRESS);
    expect(second.el.querySelector("input[name=code]")).not.toBeNull();
    expect(app.auth.sendCode).toHaveBeenCalledTimes(1);
  });

  it("a reload makes no network request at all, whole app included", async () => {
    const app = makeApp();
    savePendingSignIn(app.storage, { email: ADDRESS, step: "code", at: app.clock.ms });
    app.auth.session.mockResolvedValue({ kind: "signed-out" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const m = await renderApp(app);
    expect(text(m.el)).toContain(ADDRESS);
    expect(app.auth.sendCode).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the pending record expires after 15 minutes", async () => {
    const app = makeApp();
    savePendingSignIn(app.storage, {
      email: ADDRESS,
      step: "code",
      at: app.clock.ms - PENDING_TTL_MS - 1,
    });
    const m = await screen(app);
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
    expect(app.storage.data.has(KEY)).toBe(false);
  });

  it("'Use a different address' clears the record and returns to the address step", async () => {
    const app = makeApp();
    const m = await screen(app);
    await requestCodeFor(m);
    await click(button(m.el, "Use a different address"));
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
    expect(app.storage.data.has(KEY)).toBe(false);
  });
});

describe("sign-in: failures", () => {
  it("a wrong code shows one message and keeps the field usable", async () => {
    const app = makeApp();
    app.auth.verifyCode.mockResolvedValue("invalid-code");
    const m = await screen(app);
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "000000");
    await click(button(m.el, "Sign in"));
    await settle();
    expect(text(m.el)).toContain(MESSAGES.badCode);
    const field = m.el.querySelector("input[name=code]") as HTMLInputElement;
    expect(field.disabled).toBe(false);
    expect(field.value).toBe("000000");
    // Both actions stay available.
    expect(button(m.el, "Sign in")?.disabled).toBe(false);
    expect(button(m.el, /Send a new code/)).not.toBeNull();
  });

  // The plan says "an expired code offers a new code". The server answers a wrong, expired,
  // used-up and unlisted code identically (one 400), so the screen cannot tell them apart: the one
  // message covers all of them and "Send a new code" is always on the screen.
  it("an expired code gets the same message and a way to ask for a new one", async () => {
    const app = makeApp();
    app.auth.verifyCode.mockResolvedValue("invalid-code");
    const m = await screen(app);
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "111111");
    await click(button(m.el, "Sign in"));
    await settle();
    expect(text(m.el)).toContain("That code didn't work. Check it, or send a new one.");
    expect(button(m.el, /Send a new code/)).not.toBeNull();
  });

  it("an error never repeats the address or says anything about a list", async () => {
    const app = makeApp();
    app.auth.verifyCode.mockResolvedValue("invalid-code");
    const m = await screen(app);
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "111111");
    await click(button(m.el, "Sign in"));
    await settle();
    const error = m.el.querySelector("[aria-live=polite]:not(:empty)")?.textContent ?? "";
    expect(error).not.toContain("example.com");
    expect(error.toLowerCase()).not.toMatch(/list|allowed|not found|unknown|registered/);
  });

  it("a rate limit says to wait a minute", async () => {
    const app = makeApp();
    app.auth.sendCode.mockResolvedValue("rate-limited");
    const m = await screen(app);
    await requestCodeFor(m);
    expect(text(m.el)).toContain("Too many tries. Wait a minute and try again.");
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
  });

  it("a rate limit on the code says the same", async () => {
    const app = makeApp();
    app.auth.verifyCode.mockResolvedValue("rate-limited");
    const m = await screen(app);
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "123456");
    await click(button(m.el, "Sign in"));
    await settle();
    expect(text(m.el)).toContain(MESSAGES.tooMany);
  });

  it("requesting a code while offline says it needs a connection", async () => {
    const app = makeApp();
    app.auth.sendCode.mockResolvedValue("offline");
    const m = await screen(app);
    await requestCodeFor(m);
    expect(text(m.el)).toContain("Needs a connection.");
    expect(app.storage.data.has(KEY)).toBe(false);
  });

  it("a short code is not sent", async () => {
    const app = makeApp();
    const m = await screen(app);
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "123");
    await click(button(m.el, "Sign in"));
    expect(app.auth.verifyCode).not.toHaveBeenCalled();
    expect(text(m.el)).toContain(MESSAGES.shortCode);
  });

  it("non-digits are dropped from the code", async () => {
    const app = makeApp();
    const m = await screen(app);
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "12 34-56");
    expect((m.el.querySelector("input[name=code]") as HTMLInputElement).value).toBe("123456");
  });

  it("a malformed address is refused before any request", async () => {
    const app = makeApp();
    const m = await screen(app);
    await type(m.el.querySelector("input[type=email]"), "not-an-address");
    await click(button(m.el, "Send code"));
    expect(app.auth.sendCode).not.toHaveBeenCalled();
    expect(text(m.el)).toContain(MESSAGES.badAddress);
  });
});

describe("sign-in: new codes and double taps", () => {
  it("'Send a new code' asks for one only when tapped, after a cooldown", async () => {
    const app = makeApp();
    const m = await screen(app);
    await requestCodeFor(m);
    expect(app.auth.sendCode).toHaveBeenCalledTimes(1);
    // Right after sending: the button is on its cooldown.
    expect(button(m.el, /Send a new code/)?.disabled).toBe(true);
    await settle();
    expect(app.auth.sendCode).toHaveBeenCalledTimes(1);
    await m.unmount();

    // Later (a reload after the cooldown): enabled, and still nothing sent until it is tapped.
    app.clock.ms += RESEND_COOLDOWN_MS + 1;
    const again = await screen(app);
    const resend = button(again.el, "Send a new code");
    expect(resend?.disabled).toBe(false);
    expect(app.auth.sendCode).toHaveBeenCalledTimes(1);
    await click(resend);
    await settle();
    expect(app.auth.sendCode).toHaveBeenCalledTimes(2);
    expect(button(again.el, /Send a new code/)?.disabled).toBe(true);
  });

  it("submitting twice quickly sends one request", async () => {
    const app = makeApp();
    let release: (value: "ok") => void = () => undefined;
    app.auth.verifyCode.mockImplementation(
      () => new Promise<"ok">((resolve) => (release = resolve)),
    );
    const onSignedIn = vi.fn();
    const m = await screen(app, { onSignedIn });
    await requestCodeFor(m);
    await type(m.el.querySelector("input[name=code]"), "123456");
    const form = m.el.querySelector("form") as HTMLFormElement;
    const { act } = await import("react");
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(app.auth.verifyCode).toHaveBeenCalledTimes(1);
    await act(async () => release("ok"));
    await settle();
    expect(onSignedIn).toHaveBeenCalledExactlyOnceWith(ADDRESS);
  });
});

describe("sign-in: the install hint", () => {
  it("on an iPhone Safari tab the install steps show before the form, with a way past them", async () => {
    const app = makeApp({ environment: IPHONE_SAFARI_TAB });
    const m = await screen(app);
    expect(text(m.el)).toContain("Add to Home Screen");
    expect(m.el.querySelector("input[type=email]")).toBeNull();
    await click(button(m.el, "Sign in here instead"));
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
  });

  it("is not shown when the app is already installed", async () => {
    const app = makeApp({ environment: { ...IPHONE_SAFARI_TAB, navigatorStandalone: true } });
    const m = await screen(app);
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
  });

  it("is not shown on the code step (returning from Mail)", async () => {
    const app = makeApp({ environment: IPHONE_SAFARI_TAB });
    savePendingSignIn(app.storage, { email: ADDRESS, step: "code", at: app.clock.ms });
    const m = await screen(app);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
  });
});

describe("the auth client", () => {
  const json = (status: number, body: unknown, type = "application/json") =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": type } });

  it("sends the documented requests", async () => {
    const fetchFn = vi.fn(async () => json(200, { success: true }));
    const client = createAuthClient(fetchFn as unknown as typeof fetch);
    await client.sendCode(ADDRESS);
    await client.verifyCode(ADDRESS, "123456");
    await client.signOut();
    const calls = fetchFn.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map((c) => `${c[1].method} ${c[0]}`)).toEqual([
      "POST /api/auth/email-otp/send-verification-otp",
      "POST /api/auth/sign-in/email-otp",
      "POST /api/auth/sign-out",
    ]);
    expect(JSON.parse(calls[0]?.[1].body as string)).toEqual({ email: ADDRESS, type: "sign-in" });
    expect(JSON.parse(calls[1]?.[1].body as string)).toEqual({ email: ADDRESS, otp: "123456" });
    expect(calls[0]?.[1].headers).toEqual({ "Content-Type": "application/json" });
  });

  it("maps answers: 200, 400, 429, non-JSON and network failure", async () => {
    const answer = (res: Response | Error) =>
      createAuthClient((async () => {
        if (res instanceof Error) throw res;
        return res;
      }) as unknown as typeof fetch);
    expect(await answer(json(200, { ok: true })).verifyCode(ADDRESS, "1")).toBe("ok");
    expect(await answer(json(400, { error: "invalid_code" })).verifyCode(ADDRESS, "1")).toBe(
      "invalid-code",
    );
    expect(await answer(json(429, { error: "rate_limited" })).verifyCode(ADDRESS, "1")).toBe(
      "rate-limited",
    );
    expect(await answer(json(200, "<html>", "text/html")).verifyCode(ADDRESS, "1")).toBe("offline");
    expect(await answer(new TypeError("offline")).sendCode(ADDRESS)).toBe("offline");
    expect(await answer(json(500, { error: "internal" })).sendCode(ADDRESS)).toBe("problem");
  });

  it("reads the session: signed in, JSON 401, and everything else as offline", async () => {
    const answer = (res: Response) =>
      createAuthClient((async () => res) as unknown as typeof fetch).session();
    // The household comes with the answer; one that is missing or is not an id reads as none.
    expect(await answer(json(200, { email: ADDRESS }))).toEqual({
      kind: "signed-in",
      email: ADDRESS,
      householdId: null,
    });
    expect(await answer(json(200, { email: ADDRESS, householdId: "household" }))).toEqual({
      kind: "signed-in",
      email: ADDRESS,
      householdId: "household",
    });
    expect(await answer(json(200, { email: ADDRESS, householdId: "../x" }))).toEqual({
      kind: "signed-in",
      email: ADDRESS,
      householdId: null,
    });
    expect(await answer(json(401, { error: "unauthorized" }))).toEqual({ kind: "signed-out" });
    expect(await answer(json(401, "<html>", "text/html"))).toEqual({ kind: "offline" });
    expect(await answer(json(502, { error: "x" }))).toEqual({ kind: "offline" });
  });
});
