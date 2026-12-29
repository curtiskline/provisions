// Settings → Connect Claude: the signed-in person's own connector key, over a test double of the
// household routes. What matters most: the key is shown once and kept nowhere, making or replacing
// one goes through confirm-with-a-code in place (leaving this phone exactly as it was), and every
// kind of failed answer is told apart the way the Household section tells them apart.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGES } from "../../src/screens/SignInScreen.tsx";
import {
  button,
  cleanupMounted,
  click,
  fakeAuth,
  fakeHousehold,
  makeApp,
  renderApp,
  settle,
  text,
  type,
} from "./app-helpers.tsx";
import { dump } from "./helpers.ts";
import { seedStore } from "./list-helpers.tsx";

beforeEach(() => {
  history.replaceState(null, "", "/");
});
afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const NEEDS_CONNECTION = "Connecting Claude needs a connection.";
const WENT_WRONG = "Something went wrong. Try again.";
const NOT_REFRESHED = "The list could not be refreshed.";
const LIMIT = "That's the limit for now. Try again tomorrow.";
const ONCE = "This key can't be shown again. Copy it now and paste it into Claude.";
const KEY = `pvc_${"abcdefghij".repeat(4)}_-A`;
const HAS_KEY = { exists: true, createdAt: Date.UTC(2026, 11, 20), lastUsedAt: null };

const settings = (root: ParentNode) =>
  root.querySelector("dialog[aria-label='Settings']") as HTMLElement;
const field = (root: ParentNode, label: string) =>
  ([...root.querySelectorAll("label")].find((l) => l.textContent === label)?.control ??
    null) as HTMLInputElement | null;
const status = (dialog: HTMLElement) =>
  dialog.querySelector("p[role=status][aria-live=polite]")?.textContent ?? "";
const pressEscape = async (dialog: HTMLElement): Promise<boolean> => {
  const event = new Event("cancel", { cancelable: true });
  await act(async () => void dialog.dispatchEvent(event));
  return event.defaultPrevented;
};
const keyField = (dialog: HTMLElement) => field(dialog, "Key");
const question = (dialog: HTMLElement) => dialog.querySelector("[role=alert]") as HTMLElement;

async function open(
  options: {
    household?: ReturnType<typeof fakeHousehold>;
    auth?: ReturnType<typeof fakeAuth>;
  } = {},
) {
  const calls: string[] = [];
  const { store } = await seedStore((s) => {
    s.addText("Milk");
  });
  const household = options.household ?? fakeHousehold();
  const auth = options.auth ?? fakeAuth(calls);
  const app = makeApp({ store, household, auth, calls });
  const m = await renderApp(app);
  await click(button(m.el, /^Settings/));
  const dialog = settings(m.el);
  await click(button(dialog, "Connect Claude"));
  return { app, m, dialog, household, auth, calls };
}

const withKey = () => {
  const household = fakeHousehold();
  household.state.key = { ...HAS_KEY };
  return household;
};

/** The phone as it is: its data, its queue, localStorage. */
const phone = (app: Awaited<ReturnType<typeof open>>["app"]) => ({
  data: dump(app.store),
  queue: app.store.getQueue().map((op) => op.id),
  storage: [...app.storage.data.entries()],
});

describe("the section", () => {
  it("opens from a Connect Claude row, is read when it opens, and focuses its heading", async () => {
    const { dialog, household } = await open();
    expect(household.state.calls).toEqual(["readKey"]);
    expect(dialog.querySelector("h3")?.textContent).toBe("Connect Claude");
    expect(document.activeElement).toBe(dialog.querySelector("h3"));
  });

  it("with no key says so and offers Create key only", async () => {
    const { dialog } = await open();
    expect(text(dialog)).toContain("You don't have a key.");
    expect(button(dialog, "Create key")).not.toBeNull();
    expect(button(dialog, "Replace key")).toBeNull();
    expect(button(dialog, "Revoke")).toBeNull();
    expect(keyField(dialog)).toBeNull();
  });

  it("with a key shows when it was made and that it was never used, with Replace key and Revoke", async () => {
    const { dialog } = await open({ household: withKey() });
    expect(text(dialog)).toContain("You have a key.");
    expect(text(dialog)).toContain(
      `Made ${new Date(HAS_KEY.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`,
    );
    expect(text(dialog)).toContain("Never used");
    expect(button(dialog, "Replace key")).not.toBeNull();
    expect(button(dialog, "Revoke")).not.toBeNull();
    expect(button(dialog, "Create key")).toBeNull();
  });

  it("shows when it was last used", async () => {
    const household = fakeHousehold();
    household.state.key = { ...HAS_KEY, lastUsedAt: Date.UTC(2026, 11, 25) };
    const { dialog } = await open({ household });
    expect(text(dialog)).toContain(
      `Last used ${new Date(Date.UTC(2026, 11, 25)).toLocaleDateString(undefined, { dateStyle: "medium" })}`,
    );
    expect(text(dialog)).not.toContain("Never used");
  });

  it("Back returns to Settings with focus on its row", async () => {
    const { dialog } = await open();
    await click(button(dialog, "Back"));
    expect(button(dialog, "Sign out")?.closest("[hidden]")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Connect Claude"));
  });
});

describe("making a key", () => {
  it("shows the key once, with Copy, the connector address and the sentence that it cannot be shown again", async () => {
    const { dialog, household } = await open();
    await click(button(dialog, "Create key"));
    expect(household.state.calls).toEqual(["readKey", "createKey", "readKey"]);
    expect(keyField(dialog)?.value).toBe(KEY);
    expect(keyField(dialog)?.readOnly).toBe(true);
    expect(text(dialog)).toContain(ONCE);
    expect(text(dialog)).toContain(`${window.location.origin}/api/mcp`);
    expect(button(dialog, "Copy key")).not.toBeNull();
    expect(status(dialog)).toContain("New key made.");
    // The view now says there is a key, made today, and never used.
    expect(text(dialog)).toContain("You have a key.");
    expect(text(dialog)).toContain("Never used");
    // Focus lands on the new key's heading so a screen reader reads it first.
    expect(document.activeElement?.textContent).toBe("Your new key");
  });

  it("Done hides the key for good: it is not on the page and not asked for again", async () => {
    const { dialog, household } = await open();
    await click(button(dialog, "Create key"));
    await click(button(dialog, "Done"));
    expect(keyField(dialog)).toBeNull();
    expect(text(dialog)).not.toContain(KEY);
    expect(document.activeElement).toBe(button(dialog, "Replace key"));
    // The server never sends it again; the double would hand over a new one only on a new create.
    expect(household.state.calls.filter((c) => c === "createKey")).toHaveLength(1);
  });

  it("the key is gone when the view is left or the sheet is closed, and is stored nowhere on the phone", async () => {
    const { app, dialog } = await open();
    const before = phone(app);
    await click(button(dialog, "Create key"));
    expect(text(dialog)).toContain(ONCE);
    // Nothing on the phone holds it: not the data, the queue, localStorage, or any database name.
    expect(phone(app)).toEqual(before);
    expect(JSON.stringify([...app.storage.data.values()])).not.toContain(KEY);
    expect(JSON.stringify(dump(app.store))).not.toContain(KEY);
    const names = (await indexedDB.databases()).map((d) => d.name);
    expect(names.every((n) => n?.startsWith("test-db-"))).toBe(true);

    // Escape leaves the view; the key is gone from the page.
    expect(await pressEscape(dialog)).toBe(true);
    expect(text(document.body)).not.toContain(KEY);
    expect(keyField(dialog)).toBeNull();
    // Closing the sheet and opening the view again does not bring it back.
    await pressEscape(dialog);
    await click(button(document.body, /^Settings/));
    await click(button(settings(document.body), "Connect Claude"));
    expect(text(document.body)).not.toContain(KEY);
    expect(keyField(settings(document.body))).toBeNull();
    expect(phone(app)).toEqual(before);
  });

  it("a second tap while the call is out does nothing", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    let release: () => void = () => {};
    household.createConnectorKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ kind: "limit" });
        }),
    );
    await click(button(dialog, "Create key"));
    await click(button(dialog, "Create key"));
    expect(household.createConnectorKey).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await settle();
  });

  it("the daily limit is said in place and nothing is shown", async () => {
    const household = fakeHousehold();
    household.state.next.createKey = ["limit"];
    const { dialog } = await open({ household });
    await click(button(dialog, "Create key"));
    expect(text(dialog)).toContain(LIMIT);
    expect(keyField(dialog)).toBeNull();
    expect(button(dialog, "Create key")).not.toBeNull();
  });
});

describe("replacing a key", () => {
  it("asks first, saying the old one stops working at once, and Cancel changes nothing", async () => {
    const { dialog, household } = await open({ household: withKey() });
    await click(button(dialog, "Replace key"));
    expect(question(dialog).textContent).toContain("The old one stops working at once");
    expect(household.state.calls).toEqual(["readKey"]);
    expect(document.activeElement).toBe(button(question(dialog), "Cancel"));
    await click(button(question(dialog), "Cancel"));
    expect(question(dialog)).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Replace key"));
    expect(household.state.calls).toEqual(["readKey"]);
  });

  it("Escape closes the question first, then leaves the view", async () => {
    const { dialog } = await open({ household: withKey() });
    await click(button(dialog, "Replace key"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(question(dialog)).toBeNull();
    expect(dialog.querySelector("h3")?.textContent).toBe("Connect Claude");
    expect(await pressEscape(dialog)).toBe(true);
    expect(dialog.querySelector("h3")?.textContent).not.toBe("Connect Claude");
  });

  it("confirming makes a new key, says the old one no longer works and shows the new one once", async () => {
    const household = withKey();
    const { dialog } = await open({ household });
    await click(button(dialog, "Replace key"));
    await click(button(question(dialog), "Replace key"));
    expect(household.state.calls).toEqual(["readKey", "createKey", "readKey"]);
    expect(keyField(dialog)?.value).toBe(KEY);
    expect(status(dialog)).toContain("The old key no longer works.");
    expect(question(dialog)).toBeNull();
  });
});

describe("revoking a key", () => {
  it("asks first; Revoke then deletes it, says so and goes back to no key", async () => {
    const household = withKey();
    const { dialog } = await open({ household });
    await click(button(dialog, "Revoke"));
    expect(question(dialog).textContent).toContain("Claude stops being able to use this list");
    expect(household.state.calls).toEqual(["readKey"]);
    await click(button(question(dialog), "Revoke"));
    expect(household.state.calls).toEqual(["readKey", "revokeKey", "readKey"]);
    expect(status(dialog)).toBe("Key revoked. Claude can no longer use it.");
    expect(text(dialog)).toContain("You don't have a key.");
    expect(document.activeElement).toBe(button(dialog, "Create key"));
  });

  it("Cancel keeps the key and puts focus back on Revoke", async () => {
    const household = withKey();
    const { dialog } = await open({ household });
    await click(button(dialog, "Revoke"));
    await click(button(question(dialog), "Cancel"));
    expect(household.state.calls).toEqual(["readKey"]);
    expect(document.activeElement).toBe(button(dialog, "Revoke"));
  });

  it("revoking the key that was just made hides it too", async () => {
    const { dialog } = await open();
    await click(button(dialog, "Create key"));
    await click(button(dialog, "Revoke"));
    await click(button(question(dialog), "Revoke"));
    expect(keyField(dialog)).toBeNull();
    expect(text(dialog)).not.toContain(KEY);
  });
});

describe("confirm with a code", () => {
  async function withCode(prepare: (h: ReturnType<typeof fakeHousehold>) => void = () => {}) {
    const household = fakeHousehold();
    prepare(household);
    household.state.next.createKey = ["confirm"];
    const calls: string[] = [];
    const auth = fakeAuth(calls);
    const opened = await open({ household, auth });
    return { ...opened, household, auth, calls };
  }

  it("asks for a code to the person's own address, signs in in place and makes the key, touching nothing local", async () => {
    const { app, dialog, household, auth, calls } = await withCode();
    const before = {
      ...phone(app),
      engine: [...calls],
      session: auth.session.mock.calls.length,
      household: app.engine.calls.filter((c) => c.startsWith("engine.learnHousehold")),
    };
    expect(before.queue.length).toBeGreaterThan(0);

    await click(button(dialog, "Create key"));
    expect(text(dialog)).toContain(
      "To make a key, confirm it's you. We'll email a code to alex@example.com.",
    );
    expect(auth.sendCode).toHaveBeenCalledTimes(1);
    expect(auth.sendCode).toHaveBeenCalledWith("alex@example.com");
    expect(document.activeElement).toBe(field(dialog, "Code"));
    expect(household.state.calls).toEqual(["readKey", "createKey"]);
    expect(keyField(dialog)).toBeNull();

    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and make key"));
    expect(auth.verifyCode).toHaveBeenCalledWith("alex@example.com", "123456");
    // The call is tried once more, and only once, then the dates are read again.
    expect(household.state.calls).toEqual(["readKey", "createKey", "createKey", "readKey"]);
    expect(keyField(dialog)?.value).toBe(KEY);
    expect(field(dialog, "Code")).toBeNull();

    // Nothing local moved: not signed out, not through the sign-in screen, no data or queue touched.
    expect(app.destroySpy).not.toHaveBeenCalled();
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(calls).not.toContain("store.destroy");
    expect(calls).not.toContain("caches.clear");
    expect(calls).not.toContain("engine.stop");
    expect(app.engine.calls.filter((c) => c.startsWith("engine.learnHousehold"))).toEqual(
      before.household,
    );
    expect(auth.session.mock.calls.length).toBe(before.session);
    expect(app.session.getSnapshot().phase.kind).toBe("ready");
    expect(app.session.getSnapshot().email).toBe("alex@example.com");
    expect(phone(app)).toEqual({
      data: before.data,
      queue: before.queue,
      storage: before.storage,
    });
    expect(text(document.body)).toContain("Milk");
  });

  it("works the same for a replacement, after the question", async () => {
    const { dialog, household, auth } = await withCode((h) => {
      h.state.key = { ...HAS_KEY };
    });
    await click(button(dialog, "Replace key"));
    await click(button(question(dialog), "Replace key"));
    expect(auth.sendCode).toHaveBeenCalledTimes(1);
    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and make key"));
    expect(household.state.calls.filter((c) => c === "createKey")).toHaveLength(2);
    expect(status(dialog)).toContain("The old key no longer works.");
  });

  it("a wrong code says the usual words, makes nothing, and the right one then works", async () => {
    const { dialog, household, auth } = await withCode();
    await click(button(dialog, "Create key"));
    auth.verifyCode.mockResolvedValueOnce("invalid-code");
    await type(field(dialog, "Code"), "000000");
    await click(button(dialog, "Confirm and make key"));
    expect(text(dialog)).toContain(MESSAGES.badCode);
    expect(household.state.calls).toEqual(["readKey", "createKey"]);
    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and make key"));
    expect(keyField(dialog)?.value).toBe(KEY);
  });

  it("a short code is refused at once; a code that could not be sent says why; Send a new code asks again", async () => {
    const { dialog, auth } = await withCode();
    auth.sendCode.mockResolvedValueOnce("rate-limited");
    await click(button(dialog, "Create key"));
    expect(text(dialog)).toContain(MESSAGES.tooMany);
    await type(field(dialog, "Code"), "12");
    await click(button(dialog, "Confirm and make key"));
    expect(text(dialog)).toContain(MESSAGES.shortCode);
    expect(auth.verifyCode).not.toHaveBeenCalled();
    await click(button(dialog, "Send a new code"));
    expect(auth.sendCode).toHaveBeenCalledTimes(2);
  });

  it("the code verifies and the retried call STILL asks for confirmation: the generic message, no loop", async () => {
    const { dialog, household, auth } = await withCode();
    household.state.next.createKey = ["confirm", "confirm"];
    await click(button(dialog, "Create key"));
    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and make key"));
    await settle();
    expect(text(dialog)).toContain(MESSAGES.problem);
    expect(auth.verifyCode).toHaveBeenCalledTimes(1);
    expect(auth.sendCode).toHaveBeenCalledTimes(1);
    expect(keyField(dialog)).toBeNull();
  });

  it("Cancel abandons it: nothing is made and nothing else changes", async () => {
    const { app, dialog, household, auth } = await withCode();
    const before = phone(app);
    await click(button(dialog, "Create key"));
    await click(button(dialog.querySelector("form") as HTMLElement, "Cancel"));
    expect(field(dialog, "Code")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Create key"));
    expect(auth.verifyCode).not.toHaveBeenCalled();
    expect(household.state.calls).toEqual(["readKey", "createKey"]);
    expect(phone(app)).toEqual(before);
    // Escape does the same.
    household.state.next.createKey = ["confirm"];
    await click(button(dialog, "Create key"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(field(dialog, "Code")).toBeNull();
  });
});

describe("a call still in flight when the question is closed", () => {
  it("Cancel, then a `confirm` answer: no code form, no code sent", async () => {
    const household = withKey();
    const { dialog, auth } = await open({ household });
    let release: (answer: { kind: "confirm" }) => void = () => {};
    household.createConnectorKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await click(button(dialog, "Replace key"));
    await click(button(question(dialog), "Replace key"));
    await click(button(question(dialog), "Cancel"));
    await act(async () => release({ kind: "confirm" }));
    await settle();
    expect(field(dialog, "Code")).toBeNull();
    expect(auth.sendCode).not.toHaveBeenCalled();
  });

  it("Escape, then a `confirm` answer: the same", async () => {
    const household = withKey();
    const { dialog, auth } = await open({ household });
    let release: (answer: { kind: "confirm" }) => void = () => {};
    household.createConnectorKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await click(button(dialog, "Replace key"));
    await click(button(question(dialog), "Replace key"));
    expect(await pressEscape(dialog)).toBe(true);
    await act(async () => release({ kind: "confirm" }));
    await settle();
    expect(field(dialog, "Code")).toBeNull();
    expect(auth.sendCode).not.toHaveBeenCalled();
  });

  it("leaving the view first: a late answer is ignored and no code is sent", async () => {
    const household = fakeHousehold();
    const { dialog, auth } = await open({ household });
    let release: (answer: { kind: "confirm" }) => void = () => {};
    household.createConnectorKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await click(button(dialog, "Create key"));
    await click(button(dialog, "Back"));
    await act(async () => release({ kind: "confirm" }));
    await settle();
    expect(auth.sendCode).not.toHaveBeenCalled();
  });
});

describe("copying", () => {
  const stubClipboard = (writeText: (text: string) => Promise<void>) =>
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

  it("copies the key with the clipboard and says so", async () => {
    const writeText = vi.fn(async () => {});
    stubClipboard(writeText);
    const { dialog } = await open();
    await click(button(dialog, "Create key"));
    await click(button(dialog, "Copy key"));
    expect(writeText).toHaveBeenCalledWith(KEY);
    expect(status(dialog)).toBe("Copied.");
  });

  it("when the clipboard is refused, selects the key and says to copy it by hand", async () => {
    stubClipboard(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    const { dialog } = await open();
    await click(button(dialog, "Create key"));
    await click(button(dialog, "Copy key"));
    expect(status(dialog)).toContain("copy it by hand");
    const input = keyField(dialog) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(KEY.length);
    // The key is still there to be selected by hand.
    expect(input.value).toBe(KEY);
  });

  it("when there is no clipboard at all, it is the same", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    const { dialog } = await open();
    await click(button(dialog, "Create key"));
    await click(button(dialog, "Copy key"));
    expect(status(dialog)).toContain("copy it by hand");
    expect(document.activeElement).toBe(keyField(dialog));
  });
});

describe("offline and failed calls", () => {
  it("a read that fails says Connect Claude needs a connection, with a retry", async () => {
    const household = fakeHousehold();
    household.state.next.readKey = ["failed"];
    const { dialog } = await open({ household });
    expect(dialog.querySelector("[role=status]")?.textContent).toBe(NEEDS_CONNECTION);
    expect(button(dialog, "Create key")).toBeNull();
    await click(button(dialog, "Try again"));
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
    expect(button(dialog, "Create key")).not.toBeNull();
  });

  it("a first read answered with a 5xx says something went wrong, not that a connection is needed", async () => {
    const household = fakeHousehold();
    household.state.next.readKey = ["problem"];
    const { dialog } = await open({ household });
    expect(dialog.querySelector("[role=status]")?.textContent).toBe(WENT_WRONG);
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
  });

  it("making a key that fails for want of a connection says the same, and shows no key", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    household.state.next.createKey = ["failed"];
    await click(button(dialog, "Create key"));
    expect(text(dialog)).toContain(NEEDS_CONNECTION);
    expect(keyField(dialog)).toBeNull();
    await click(button(dialog, "Try again"));
    expect(button(dialog, "Create key")).not.toBeNull();
  });

  it("making a key answered with a 5xx says something went wrong where the person is looking", async () => {
    const household = fakeHousehold();
    household.state.next.createKey = ["problem"];
    const { dialog } = await open({ household });
    await click(button(dialog, "Create key"));
    expect(text(dialog)).toContain(WENT_WRONG);
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
    expect(button(dialog, "Create key")).not.toBeNull();
  });

  it("revoking answered with a 5xx or no answer keeps the key and says what happened", async () => {
    const household = withKey();
    const { dialog } = await open({ household });
    household.state.next.revokeKey = ["problem"];
    await click(button(dialog, "Revoke"));
    await click(button(question(dialog), "Revoke"));
    expect(question(dialog).textContent).toContain(WENT_WRONG);
    household.state.next.revokeKey = ["failed"];
    await click(button(question(dialog), "Revoke"));
    expect(text(dialog)).toContain(NEEDS_CONNECTION);
  });

  it("a 401 on any call takes the app's signed-out path, not the connection message, and the key is not kept", async () => {
    for (const make of [
      (h: ReturnType<typeof fakeHousehold>) => {
        h.state.next.readKey = ["signed-out"];
      },
      (h: ReturnType<typeof fakeHousehold>) => {
        h.state.next.createKey = ["signed-out"];
      },
    ]) {
      const household = fakeHousehold();
      make(household);
      const { app, dialog, auth } = await open({ household });
      const before = phone(app);
      if (button(dialog, "Create key") !== null) await click(button(dialog, "Create key"));
      await settle();
      expect(app.engine.calls).toContain("engine.noteSignedOut");
      expect(app.session.getSnapshot().phase).toMatchObject({ kind: "sign-in", canCancel: true });
      expect(text(document.body)).not.toContain(NEEDS_CONNECTION);
      expect(text(document.body)).not.toContain(WENT_WRONG);
      expect(auth.signOut).not.toHaveBeenCalled();
      expect(app.destroySpy).not.toHaveBeenCalled();
      expect(phone(app)).toEqual(before);
      await cleanupMounted();
    }
  });

  it("a read that fails after a key was made keeps the view and the key, with one quiet line and Try again", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    household.state.next.readKey = ["failed"];
    await click(button(dialog, "Create key"));
    expect(keyField(dialog)?.value).toBe(KEY);
    expect(status(dialog)).toContain(NOT_REFRESHED);
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
    expect(dialog.querySelectorAll("p[role=status]")).toHaveLength(1);
    await click(button(dialog, "Try again"));
    expect(status(dialog)).not.toContain(NOT_REFRESHED);
    expect(button(dialog, "Try again")).toBeNull();
  });
});

describe("announcements and focus", () => {
  it("one live region says what happened, and every control and field has a name", async () => {
    const { dialog } = await open({ household: withKey() });
    const regions = dialog.querySelectorAll("p[role=status]");
    expect(regions).toHaveLength(1);
    expect(regions[0]?.getAttribute("aria-live")).toBe("polite");
    await click(button(dialog, "Replace key"));
    await click(button(question(dialog), "Replace key"));
    for (const b of dialog.querySelectorAll("button")) {
      expect((b.textContent ?? "").trim() !== "" || b.getAttribute("aria-label")).toBeTruthy();
    }
    for (const input of dialog.querySelectorAll("input")) {
      expect(input.labels?.length, "an unlabelled field").toBeGreaterThan(0);
    }
    expect(dialog.querySelectorAll("p[role=status]")).toHaveLength(1);
  });

  it("the question is announced as an alert and takes focus on Cancel", async () => {
    const { dialog } = await open({ household: withKey() });
    await click(button(dialog, "Revoke"));
    expect(question(dialog).getAttribute("role")).toBe("alert");
    expect(document.activeElement).toBe(button(question(dialog), "Cancel"));
  });
});
