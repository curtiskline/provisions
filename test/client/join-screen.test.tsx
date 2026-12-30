import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../src/app-context.tsx";
import { CODE_LENGTH } from "../../src/auth/client.ts";
import type { CheckLinkResult, RedeemLinkResult } from "../../src/auth/join.ts";
import { joinLinkFor, MAX_JOIN_TOKEN_LENGTH, routeFor } from "../../src/router.tsx";
import { JOIN_MESSAGES, JoinScreen } from "../../src/screens/JoinScreen.tsx";
import { MESSAGES } from "../../src/screens/SignInScreen.tsx";
import {
  button,
  cleanupMounted,
  click,
  fakeJoin,
  makeApp,
  mount,
  renderApp,
  seededStore,
  settle,
  type TestApp,
  text,
  type,
} from "./app-helpers.tsx";

const LINK_PART = "made-up-link-part-for-tests";
const ADDRESS = "river@example.com";
const HOME = "The Rivera family";

beforeEach(() => {
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

function setup(options: { check?: CheckLinkResult; redeem?: RedeemLinkResult } = {}) {
  const join = fakeJoin();
  if (options.check) join.checkLink.mockResolvedValue(options.check);
  if (options.redeem) join.redeemLink.mockResolvedValue(options.redeem);
  const app = makeApp({ join });
  return { app, join };
}

async function screen(
  app: TestApp,
  props: { token?: string | null; onLeave?: () => void; onSignedIn?: (e: string) => void } = {},
) {
  const m = await mount(
    <AppProvider services={app.services}>
      <JoinScreen
        token={props.token === undefined ? LINK_PART : props.token}
        onSignedIn={props.onSignedIn ?? (() => undefined)}
        onLeave={props.onLeave ?? (() => undefined)}
      />
    </AppProvider>,
  );
  await settle();
  return m;
}

const field = (m: { el: HTMLElement }, name: string) =>
  m.el.querySelector(`input[name=${name}]`) as HTMLInputElement;

async function fill(m: { el: HTMLElement }, address = ADDRESS, name = HOME) {
  await type(field(m, "email"), address);
  await type(field(m, "household-name"), name);
}

async function send(m: { el: HTMLElement }) {
  await click(button(m.el, "Send code"));
  await settle();
}

describe("join screen: the link check", () => {
  it("shows a quiet loading state while the link is checked", async () => {
    const { app, join } = setup();
    let release: (value: CheckLinkResult) => void = () => undefined;
    join.checkLink.mockReturnValue(new Promise<CheckLinkResult>((r) => (release = r)));
    const m = await screen(app);
    expect(text(m.el)).toContain("Loading");
    expect(m.el.querySelector("input")).toBeNull();
    release({ kind: "valid" });
    await settle();
    expect(text(m.el)).toContain(JOIN_MESSAGES.heading);
  });

  it("checks the token it was given, once", async () => {
    const { app, join } = setup();
    await screen(app);
    expect(join.checkLink).toHaveBeenCalledExactlyOnceWith(LINK_PART);
  });

  it("a link that does not work is a dead end with a way to the ordinary sign-in", async () => {
    const { app } = setup({ check: { kind: "invalid" } });
    const onLeave = vi.fn();
    const m = await screen(app, { onLeave });
    expect(m.el.querySelector("h1")?.textContent).toBe("This invite link no longer works.");
    expect(text(m.el)).toContain("Ask the person who sent it for a new one.");
    expect(m.el.querySelector("input")).toBeNull();
    await click(button(m.el, "Already have an account? Sign in"));
    expect(onLeave).toHaveBeenCalledOnce();
  });

  it("a missing token is the same dead end, without asking the server", async () => {
    const { app, join } = setup();
    const m = await screen(app, { token: null });
    expect(m.el.querySelector("h1")?.textContent).toBe(JOIN_MESSAGES.deadEnd);
    expect(join.checkLink).not.toHaveBeenCalled();
  });

  it("no connection says so and offers Try again, which checks again", async () => {
    const { app, join } = setup({ check: { kind: "offline" } });
    const m = await screen(app);
    expect(text(m.el)).toContain("Needs a connection.");
    join.checkLink.mockResolvedValue({ kind: "valid" });
    await click(button(m.el, "Try again"));
    expect(join.checkLink).toHaveBeenCalledTimes(2);
    expect(text(m.el)).toContain(JOIN_MESSAGES.heading);
  });

  it("an answer that is neither valid nor invalid says something went wrong", async () => {
    const { app } = setup({ check: { kind: "problem" } });
    const m = await screen(app);
    expect(text(m.el)).toContain(JOIN_MESSAGES.problem);
    expect(button(m.el, "Try again")).not.toBeNull();
  });
});

describe("join screen: the form", () => {
  it("shows the heading, what will happen, both fields, a privacy link and one button", async () => {
    const { app } = setup();
    const m = await screen(app);
    expect(m.el.querySelector("h1")?.textContent).toBe("Start your household");
    expect(text(m.el)).toContain("We'll email you a code to sign in.");
    expect(text(m.el)).toContain("You'll be the owner of your household");
    expect(m.el.querySelector("label[for]")).not.toBeNull();
    expect(text(m.el)).toContain("Your email");
    expect(text(m.el)).toContain("Household name");
    expect(field(m, "household-name").placeholder).toBe("For example: The Rivera family");
    expect(m.el.querySelector("a[href='/privacy']")).not.toBeNull();
    expect(button(m.el, "Send code")).not.toBeNull();
    expect(text(m.el)).not.toContain("!");
  });

  it("never puts the token on the page", async () => {
    const { app } = setup();
    const m = await screen(app);
    await fill(m);
    expect(m.el.innerHTML).not.toContain(LINK_PART);
    const dead = await screen(setup({ check: { kind: "invalid" } }).app);
    expect(dead.el.innerHTML).not.toContain(LINK_PART);
  });

  it("checks the fields before sending anything", async () => {
    const { app, join } = setup();
    const m = await screen(app);
    await send(m);
    expect(text(m.el)).toContain(MESSAGES.noAddress);
    expect(text(m.el)).toContain(JOIN_MESSAGES.noName);
    await fill(m, "not an address", "x".repeat(41));
    await send(m);
    expect(text(m.el)).toContain(MESSAGES.badAddress);
    expect(text(m.el)).toContain("40 characters");
    await fill(m, ADDRESS, "<b>Home</b>");
    await send(m);
    expect(text(m.el)).toContain("That name can't be used.");
    expect(join.redeemLink).not.toHaveBeenCalled();
  });

  it("an address the server refuses is an error on the address field, and the name stays", async () => {
    const { app } = setup({ redeem: { kind: "invalid-address" } });
    const m = await screen(app);
    await fill(m);
    await send(m);
    expect(text(m.el)).toContain(MESSAGES.badAddress);
    expect(field(m, "household-name").value).toBe(HOME);
    expect(app.auth.sendCode).not.toHaveBeenCalled();
  });

  it("a name the server refuses is an error on the name field", async () => {
    const { app } = setup({ redeem: { kind: "invalid-name" } });
    const m = await screen(app);
    await fill(m);
    await send(m);
    expect(text(m.el)).toContain("That name can't be used.");
    expect(field(m, "email").value).toBe(ADDRESS);
  });

  it("a link that stopped working meanwhile becomes the dead end", async () => {
    const { app } = setup({ redeem: { kind: "invalid-link" } });
    const m = await screen(app);
    await fill(m);
    await send(m);
    expect(m.el.querySelector("h1")?.textContent).toBe(JOIN_MESSAGES.deadEnd);
  });

  it.each([
    ["problem", JOIN_MESSAGES.problem],
    ["offline", JOIN_MESSAGES.offline],
  ] as const)("a %s answer keeps what was typed and allows another try", async (kind, words) => {
    const { app, join } = setup({ redeem: { kind } });
    const m = await screen(app);
    await fill(m);
    await send(m);
    expect(text(m.el)).toContain(words);
    expect(field(m, "email").value).toBe(ADDRESS);
    expect(field(m, "household-name").value).toBe(HOME);
    join.redeemLink.mockResolvedValue({ kind: "ok" });
    await send(m);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
  });

  it("does not send twice while a send is out", async () => {
    const { app, join } = setup();
    let release: (value: RedeemLinkResult) => void = () => undefined;
    join.redeemLink.mockReturnValue(new Promise<RedeemLinkResult>((r) => (release = r)));
    const m = await screen(app);
    await fill(m);
    const submit = button(m.el, "Send code");
    await click(submit);
    await click(submit);
    expect(join.redeemLink).toHaveBeenCalledOnce();
    expect(button(m.el, "Send code")?.disabled).toBe(true);
    release({ kind: "ok" });
    await settle();
    expect(join.redeemLink).toHaveBeenCalledOnce();
  });
});

describe("join screen: on to the code", () => {
  it("sends the cleaned values, asks for a code, and shows the code step for that address", async () => {
    const { app, join } = setup();
    const m = await screen(app);
    await fill(m, `  River@Example.com `, "  The   Rivera family ");
    await send(m);
    expect(join.redeemLink).toHaveBeenCalledExactlyOnceWith(LINK_PART, ADDRESS, HOME);
    expect(app.auth.sendCode).toHaveBeenCalledExactlyOnceWith(ADDRESS);
    expect(m.el.querySelector("input[type=email]")).toBeNull();
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
    expect(text(m.el)).toContain(ADDRESS);
    expect(text(m.el)).toContain(MESSAGES.codeOnItsWay);
    expect(text(m.el)).not.toMatch(/created|was made/i);
    expect(document.activeElement).toBe(m.el.querySelector("input[name=code]"));
    expect(m.el.innerHTML).not.toContain(LINK_PART);
  });

  it("a code that cannot be sent keeps the form, and a retry does not use the link again", async () => {
    const { app, join } = setup();
    app.auth.sendCode.mockResolvedValueOnce("rate-limited");
    const m = await screen(app);
    await fill(m);
    await send(m);
    expect(text(m.el)).toContain(MESSAGES.tooMany);
    expect(m.el.querySelector("input[name=code]")).toBeNull();
    await send(m);
    expect(join.redeemLink).toHaveBeenCalledOnce();
    expect(app.auth.sendCode).toHaveBeenCalledTimes(2);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
  });

  it("entering the code signs in through the ordinary route", async () => {
    const { app } = setup();
    const onSignedIn = vi.fn();
    const m = await screen(app, { onSignedIn });
    await fill(m);
    await send(m);
    await type(m.el.querySelector("input[name=code]"), "1".repeat(CODE_LENGTH));
    await click(button(m.el, "Sign in"));
    expect(app.auth.verifyCode).toHaveBeenCalledExactlyOnceWith(ADDRESS, "1".repeat(CODE_LENGTH));
    expect(onSignedIn).toHaveBeenCalledExactlyOnceWith(ADDRESS);
  });
});

describe("join screen: back from the code step", () => {
  const PENDING_KEY = "provisions.sign-in";
  const OTHER = "rivera@example.com";

  async function backToForm(m: { el: HTMLElement }) {
    await fill(m);
    await send(m);
    await click(button(m.el, "Use a different address"));
  }

  it("'Use a different address' returns to the join form with both values kept and the address focused", async () => {
    const { app } = setup();
    const m = await screen(app);
    await backToForm(m);
    expect(text(m.el)).toContain(JOIN_MESSAGES.heading);
    expect(m.el.querySelector("input[name=code]")).toBeNull();
    expect(field(m, "email").value).toBe(ADDRESS);
    expect(field(m, "household-name").value).toBe(HOME);
    expect(document.activeElement).toBe(field(m, "email"));
  });

  it("clears the pending sign-in record when going back", async () => {
    const { app } = setup();
    const m = await screen(app);
    await fill(m);
    await send(m);
    expect(app.storage.data.has(PENDING_KEY)).toBe(true);
    await click(button(m.el, "Use a different address"));
    expect(app.storage.data.has(PENDING_KEY)).toBe(false);
  });

  it("a corrected address redeems again with the new address and reaches the code step for it", async () => {
    const { app, join } = setup();
    const m = await screen(app);
    await backToForm(m);
    await type(field(m, "email"), OTHER);
    await send(m);
    expect(join.redeemLink).toHaveBeenCalledTimes(2);
    expect(join.redeemLink).toHaveBeenLastCalledWith(LINK_PART, OTHER, HOME);
    expect(app.auth.sendCode).toHaveBeenLastCalledWith(OTHER);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
    expect(text(m.el)).toContain(OTHER);
    expect(text(m.el)).not.toContain(ADDRESS);
  });

  it("the same address and name again asks for a new code without using the link again", async () => {
    const { app, join } = setup();
    const m = await screen(app);
    await backToForm(m);
    await send(m);
    expect(join.redeemLink).toHaveBeenCalledOnce();
    expect(app.auth.sendCode).toHaveBeenCalledTimes(2);
    expect(app.auth.sendCode).toHaveBeenLastCalledWith(ADDRESS);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
    expect(text(m.el)).toContain(ADDRESS);
  });

  it("after the server accepted an address its name is settled: read-only, explained, and not sent again", async () => {
    const { app, join } = setup();
    app.auth.sendCode.mockResolvedValueOnce("rate-limited");
    const m = await screen(app);
    await fill(m);
    await send(m);
    const nameField = field(m, "household-name");
    expect(nameField.readOnly).toBe(true);
    expect(nameField.getAttribute("aria-readonly")).toBe("true");
    expect(nameField.value).toBe(HOME);
    const help = m.el.querySelector(`#${nameField.getAttribute("aria-describedby")}`);
    expect(help?.textContent).toBe("You can change the name later in Settings.");
    // A typing attempt changes nothing, and a resubmit only asks for a code.
    await type(nameField, "Another name");
    expect(field(m, "household-name").value).toBe(HOME);
    await send(m);
    expect(join.redeemLink).toHaveBeenCalledOnce();
    expect(app.auth.sendCode).toHaveBeenCalledTimes(2);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
  });

  it("the same address in other letters is still the settled one", async () => {
    const { app, join } = setup();
    const m = await screen(app);
    await backToForm(m);
    await type(field(m, "email"), "  River@Example.COM ");
    expect(field(m, "household-name").readOnly).toBe(true);
    await send(m);
    expect(join.redeemLink).toHaveBeenCalledOnce();
  });

  it("a different address makes the name editable from the name shown, and redeems with the new name", async () => {
    const { app, join } = setup();
    const m = await screen(app);
    await backToForm(m);
    await type(field(m, "email"), OTHER);
    const nameField = field(m, "household-name");
    expect(nameField.readOnly).toBe(false);
    expect(nameField.hasAttribute("aria-readonly")).toBe(false);
    expect(nameField.value).toBe(HOME);
    expect(text(m.el)).not.toContain(JOIN_MESSAGES.nameSettled);
    await type(nameField, "The Lopez family");
    await send(m);
    expect(join.redeemLink).toHaveBeenLastCalledWith(LINK_PART, OTHER, "The Lopez family");
    // And now that address is the settled one, with its own name.
    await click(button(m.el, "Use a different address"));
    expect(field(m, "household-name").value).toBe("The Lopez family");
    expect(field(m, "household-name").readOnly).toBe(true);
  });

  it("going back to the first address shows its settled name again", async () => {
    const { app } = setup();
    const m = await screen(app);
    await backToForm(m);
    await type(field(m, "email"), OTHER);
    await type(field(m, "household-name"), "Scratch name");
    await type(field(m, "email"), ADDRESS);
    expect(field(m, "household-name").readOnly).toBe(true);
    expect(field(m, "household-name").value).toBe(HOME);
  });

  it("the form before any success has an editable name and no helper sentence", async () => {
    const { app } = setup();
    const m = await screen(app);
    await fill(m);
    expect(field(m, "household-name").readOnly).toBe(false);
    expect(text(m.el)).not.toContain(JOIN_MESSAGES.nameSettled);
  });

  // The sign-in screen without the prop is unchanged: the existing test "'Use a different address'
  // clears the record and returns to the address step" in sign-in.test.tsx covers it.
});

describe("join screen: a reload on the code step", () => {
  const PENDING_KEY = "provisions.sign-in";

  function savePending(app: TestApp, email = ADDRESS, ageMs = 1000) {
    app.storage.setItem(
      PENDING_KEY,
      JSON.stringify({ email, step: "code", at: app.services.now() - ageMs }),
    );
  }

  it("starts on the code step for the saved address without asking for another code", async () => {
    const { app, join } = setup();
    savePending(app);
    const m = await screen(app);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
    expect(text(m.el)).toContain(ADDRESS);
    expect(m.el.querySelector("input[name=household-name]")).toBeNull();
    expect(app.auth.sendCode).not.toHaveBeenCalled();
    expect(join.redeemLink).not.toHaveBeenCalled();
    // The link is still checked, once, in the background.
    expect(join.checkLink).toHaveBeenCalledExactlyOnceWith(LINK_PART);
  });

  it("stays on the code step even when the link no longer works", async () => {
    const { app } = setup({ check: { kind: "invalid" } });
    savePending(app);
    const m = await screen(app);
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
    expect(text(m.el)).not.toContain(JOIN_MESSAGES.deadEnd);
  });

  it("'Use a different address' then shows what the link check decided", async () => {
    const dead = setup({ check: { kind: "invalid" } });
    savePending(dead.app);
    const m = await screen(dead.app);
    await click(button(m.el, "Use a different address"));
    expect(m.el.querySelector("h1")?.textContent).toBe(JOIN_MESSAGES.deadEnd);

    const live = setup();
    savePending(live.app);
    const m2 = await screen(live.app);
    await click(button(m2.el, "Use a different address"));
    expect(text(m2.el)).toContain(JOIN_MESSAGES.heading);
    expect(field(m2, "email").value).toBe("");
    expect(field(m2, "household-name").readOnly).toBe(false);
    expect(live.app.storage.data.has(PENDING_KEY)).toBe(false);
  });

  it("a check still out when 'Use a different address' is pressed settles into the form", async () => {
    const { app, join } = setup();
    let release: (value: CheckLinkResult) => void = () => undefined;
    join.checkLink.mockReturnValue(new Promise<CheckLinkResult>((r) => (release = r)));
    savePending(app);
    const m = await screen(app);
    await click(button(m.el, "Use a different address"));
    expect(text(m.el)).toContain("Loading");
    release({ kind: "valid" });
    await settle();
    expect(text(m.el)).toContain(JOIN_MESSAGES.heading);
    expect(join.checkLink).toHaveBeenCalledOnce();
  });

  it("an expired or unreadable record starts at the form", async () => {
    const old = setup();
    savePending(old.app, ADDRESS, 16 * 60_000);
    const m = await screen(old.app);
    expect(text(m.el)).toContain(JOIN_MESSAGES.heading);
    const junk = setup();
    junk.app.storage.setItem(PENDING_KEY, "{not json");
    const m2 = await screen(junk.app);
    expect(text(m2.el)).toContain(JOIN_MESSAGES.heading);
  });

  it("the link's token is in no page text, storage key or value, nor the pending record", async () => {
    const { app } = setup();
    const m = await screen(app);
    await fill(m);
    await send(m);
    expect(m.el.innerHTML).not.toContain(LINK_PART);
    for (const [key, value] of app.storage.data) {
      expect(key).not.toContain(LINK_PART);
      expect(value).not.toContain(LINK_PART);
    }
    expect(JSON.parse(app.storage.data.get(PENDING_KEY) ?? "{}")).toEqual({
      email: ADDRESS,
      step: "code",
      at: expect.any(Number),
    });
    // The settled (read-only) form and a reloaded code step show it nowhere either.
    await click(button(m.el, "Use a different address"));
    expect(m.el.innerHTML).not.toContain(LINK_PART);
    const reloaded = setup();
    savePending(reloaded.app);
    const m2 = await screen(reloaded.app);
    expect(m2.el.innerHTML).not.toContain(LINK_PART);
    expect(sessionStorage.length + localStorage.length).toBe(0);
  });
});

describe("routing", () => {
  it("joinLinkFor reads one URL-safe segment, up to the cap, and nothing else", () => {
    expect(joinLinkFor("/join/abc-DEF_123")).toEqual({ token: "abc-DEF_123" });
    expect(joinLinkFor("/join/abc/")).toEqual({ token: "abc" });
    const longest = "a".repeat(MAX_JOIN_TOKEN_LENGTH);
    expect(joinLinkFor(`/join/${longest}`)).toEqual({ token: longest });
    for (const odd of [
      `/join/${longest}a`,
      "/join/",
      "/join",
      "/join/a/b",
      "/join/a%20b",
      "/join/a.b",
      "/join/a b",
      "/join//a",
    ]) {
      expect(joinLinkFor(odd)).toEqual({ token: null });
    }
    for (const other of ["/", "/add", "/joint", "/joined/abc", "/x/join/abc"]) {
      expect(joinLinkFor(other)).toBeNull();
    }
    expect(routeFor("/")).toBe("/");
    expect(routeFor("/add")).toBe("/add");
  });

  async function signedOutApp() {
    const { app, join } = setup();
    app.auth.session.mockResolvedValue({ kind: "signed-out" });
    return { app, join };
  }

  it("a signed-out visitor at /join/<token> sees the join screen, not the sign-in screen", async () => {
    history.replaceState(null, "", `/join/${LINK_PART}`);
    const { app, join } = await signedOutApp();
    const m = await renderApp(app);
    expect(join.checkLink).toHaveBeenCalledWith(LINK_PART);
    expect(text(m.el)).toContain(JOIN_MESSAGES.heading);
    expect(text(m.el)).not.toContain("Sign in with your email address");
    // The token stays in the bar until the person is signed in.
    expect(window.location.pathname).toBe(`/join/${LINK_PART}`);
  });

  it("signing in through the link takes the token out of the address bar and shows the app", async () => {
    history.replaceState(null, "", `/join/${LINK_PART}`);
    const { app } = await signedOutApp();
    const m = await renderApp(app);
    await fill(m);
    await send(m);
    await type(m.el.querySelector("input[name=code]"), "2".repeat(CODE_LENGTH));
    await click(button(m.el, "Sign in"));
    await settle();
    expect(window.location.pathname).toBe("/");
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(m.el.querySelector("h1")?.textContent).toBe("Provisions");
  });

  it("someone already signed in never redeems: the app shows and the address bar is cleaned", async () => {
    history.replaceState(null, "", `/join/${LINK_PART}`);
    const join = fakeJoin();
    const app = makeApp({ join, store: await seededStore() });
    const m = await renderApp(app);
    expect(join.checkLink).not.toHaveBeenCalled();
    expect(join.redeemLink).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/");
    expect(m.el.querySelector("h1")?.textContent).toBe("Provisions");
  });

  it.each([`/join/${"a".repeat(MAX_JOIN_TOKEN_LENGTH + 1)}`, "/join/a/b", "/join/a%20b", "/join"])(
    "%s is shown as a link that does not work",
    async (path) => {
      history.replaceState(null, "", path);
      const { app, join } = await signedOutApp();
      const m = await renderApp(app);
      expect(m.el.querySelector("h1")?.textContent).toBe(JOIN_MESSAGES.deadEnd);
      expect(join.checkLink).not.toHaveBeenCalled();
    },
  );

  it("'Already have an account? Sign in' shows the ordinary sign-in and cleans the address bar", async () => {
    history.replaceState(null, "", `/join/${LINK_PART}`);
    const { app } = await signedOutApp();
    const m = await renderApp(app);
    await click(button(m.el, "Already have an account? Sign in"));
    expect(m.el.querySelector("input[type=email]")).not.toBeNull();
    expect(text(m.el)).toContain("Sign in with your email address");
    expect(window.location.pathname).toBe("/");
  });

  it("/ and /add are unchanged, and a signed-out visitor there sees the ordinary sign-in", async () => {
    const { app, join } = await signedOutApp();
    const m = await renderApp(app);
    expect(text(m.el)).toContain("Sign in with your email address");
    expect(join.checkLink).not.toHaveBeenCalled();
    history.replaceState(null, "", "/add");
    expect(routeFor(window.location.pathname)).toBe("/add");
  });
});
