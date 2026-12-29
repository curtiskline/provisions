// Settings → Household: the people, invitations, renaming and removing, over a test double of the
// household routes. The part that matters most is the confirm-with-a-code path: it must sign in again
// in place and leave this phone's list, unsent changes and sync engine exactly as they were.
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
  settleUntil,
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
});

const SENT =
  "If that address can be invited, an email is on its way. They sign in with that address.";
const NEEDS_CONNECTION = "Household settings need a connection.";
const WENT_WRONG = "Something went wrong. Try again.";
const ONLY_OWNER = "Only the owner can do that.";
const NOT_REFRESHED = "The list could not be refreshed.";
const settings = (root: ParentNode) =>
  root.querySelector("dialog[aria-label='Settings']") as HTMLElement;

const field = (root: ParentNode, label: string) =>
  ([...root.querySelectorAll("label")].find((l) => l.textContent === label)?.control ??
    null) as HTMLInputElement | null;

const pressEscape = async (dialog: HTMLElement): Promise<boolean> => {
  const event = new Event("cancel", { cancelable: true });
  await act(async () => void dialog.dispatchEvent(event));
  return event.defaultPrevented;
};

async function open(
  options: {
    household?: ReturnType<typeof fakeHousehold>;
    auth?: ReturnType<typeof fakeAuth>;
    online?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const { store } = await seedStore((s) => {
    s.addText("Milk");
  });
  const household = options.household ?? fakeHousehold();
  const auth = options.auth ?? fakeAuth(calls);
  const app = makeApp({ store, household, auth, calls, online: options.online });
  const m = await renderApp(app);
  await click(button(m.el, /^Settings/));
  const dialog = settings(m.el);
  await click(button(dialog, "Household"));
  return { app, m, dialog, household, auth, calls };
}

/** The people shown: address, then the labels beside it. */
const people = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll("section[aria-labelledby='household-people'] li")].map((li) => [
    li.querySelector("p")?.textContent ?? "",
    [...li.querySelectorAll("span")].map((s) => s.textContent),
  ]);
const invited = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll("section[aria-labelledby='household-invited'] li p")].map(
    (p) => p.textContent,
  );
const status = (dialog: HTMLElement) =>
  dialog.querySelector("p[role=status][aria-live=polite]")?.textContent ?? "";

describe("the section", () => {
  it("opens from a Household row, is read when it opens, and focuses its heading", async () => {
    const { dialog, household } = await open();
    expect(household.state.calls).toEqual(["read"]);
    expect(dialog.querySelector("h3")?.textContent).toBe("Household");
    expect(document.activeElement).toBe(dialog.querySelector("h3"));
    expect(text(dialog)).toContain("Alder Family");
  });

  it("shows the owner's view: Owner and You marked, Rename, and Remove beside the others only", async () => {
    const { dialog } = await open();
    expect(people(dialog)).toEqual([
      ["alex@example.com", ["Owner", "You"]],
      ["sam@example.com", []],
    ]);
    expect(button(dialog, "Rename Alder Family")).not.toBeNull();
    expect(button(dialog, "Remove sam@example.com")).not.toBeNull();
    expect(button(dialog, "Remove alex@example.com")).toBeNull();
    // Nothing invited: nothing shown for it.
    expect(text(dialog)).not.toContain("Invited");
    expect(dialog.querySelector("section[aria-labelledby='household-invited']")).toBeNull();
  });

  it("shows a member's view: the people and Invite, but no Rename and no Remove", async () => {
    const { dialog } = await open({
      household: fakeHousehold({
        role: "member",
        you: "sam@example.com",
        members: [
          { email: "alex@example.com", role: "owner", you: false },
          { email: "sam@example.com", role: "member", you: true },
        ],
      }),
    });
    expect(people(dialog)).toEqual([
      ["alex@example.com", ["Owner"]],
      ["sam@example.com", ["You"]],
    ]);
    expect(button(dialog, /^Rename/)).toBeNull();
    expect(button(dialog, /^Remove/)).toBeNull();
    expect(field(dialog, "Invite someone")).not.toBeNull();
  });

  it("lists the invitations, each with a Cancel", async () => {
    const { dialog } = await open({
      household: fakeHousehold({
        invitations: [
          { id: "i1", email: "kim@example.com", expiresAt: null },
          { id: "i2", email: "lee@example.com", expiresAt: 5 },
        ],
      }),
    });
    expect(invited(dialog)).toEqual(["kim@example.com", "lee@example.com"]);
    expect(button(dialog, "Cancel invitation for kim@example.com")).not.toBeNull();
  });

  it("a very long address and a right-to-left name are contained and marked for direction", async () => {
    const long = `${"a".repeat(60)}@${"b".repeat(60)}.example.com`;
    const { dialog } = await open({
      household: fakeHousehold({
        name: "משפחת כהן",
        members: [
          { email: "alex@example.com", role: "owner", you: true },
          { email: long, role: "member", you: false },
        ],
      }),
    });
    const address = [...dialog.querySelectorAll("li p")].find((p) => p.textContent === long);
    expect(address?.className).toContain("break-all");
    expect(address?.getAttribute("dir")).toBe("ltr");
    const name = [...dialog.querySelectorAll("p")].find((p) => p.textContent === "משפחת כהן");
    expect(name?.getAttribute("dir")).toBe("auto");
    expect(name?.className).toContain("break-words");
  });

  it("Back returns to settings with focus on the Household row", async () => {
    const { dialog } = await open();
    await click(button(dialog, "Back"));
    expect(button(dialog, "Sign out")?.closest("[hidden]")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Household"));
  });

  it("is read again each time it opens, and stores nothing on the phone", async () => {
    const { dialog, household, app } = await open();
    const keys = [...app.storage.data.keys()];
    await click(button(dialog, "Back"));
    await click(button(dialog, "Household"));
    expect(household.state.calls).toEqual(["read", "read"]);
    expect([...app.storage.data.keys()]).toEqual(keys);
    // No database was made for it either.
    const names = (await indexedDB.databases()).map((d) => d.name);
    expect(names.every((n) => n?.startsWith("test-db-"))).toBe(true);
    expect(JSON.stringify([...app.storage.data.values()])).not.toContain("sam@example.com");
  });
});

describe("offline and failed calls", () => {
  it("a read that fails says household settings need a connection, with a retry", async () => {
    const household = fakeHousehold();
    household.state.next.read = ["failed"];
    const { dialog } = await open({ household });
    expect(text(dialog)).toContain(NEEDS_CONNECTION);
    expect(text(dialog)).not.toContain("sam@example.com");
    expect(dialog.querySelector("[role=status]")?.textContent).toBe(NEEDS_CONNECTION);
    await click(button(dialog, "Try again"));
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
    expect(people(dialog)).toHaveLength(2);
  });

  it("a call that fails afterwards says the same, and Try again reads the list again", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    household.state.next.invite = ["failed"];
    await type(field(dialog, "Invite someone"), "kim@example.com");
    await click(button(dialog, "Invite"));
    expect(text(dialog)).toContain(NEEDS_CONNECTION);
    await click(button(dialog, "Try again"));
    expect(people(dialog)).toHaveLength(2);
    household.state.next.removeMember = ["failed"];
    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(text(dialog)).toContain(NEEDS_CONNECTION);
  });
});

const askToRemove = async (dialog: HTMLElement, who = "sam@example.com") => {
  await click(button(dialog, `Remove ${who}`));
  return dialog.querySelector("[role=alert]") as HTMLElement;
};

describe("a session that is gone", () => {
  /** The phone as it is: its data and its queue. */
  const phone = (app: {
    store: Parameters<typeof dump>[0] & { getQueue(): { id: string }[] };
  }) => ({
    data: dump(app.store),
    queue: app.store.getQueue().map((op) => op.id),
  });
  const withInvitation = () =>
    fakeHousehold({ invitations: [{ id: "i1", email: "kim@example.com", expiresAt: null }] });

  it.each([
    [
      "load",
      async () => {
        const household = fakeHousehold();
        household.state.next.read = ["signed-out"];
        return { household, act: async () => {} };
      },
    ],
    [
      "invite",
      async () => {
        const household = fakeHousehold();
        household.state.next.invite = ["signed-out"];
        return {
          household,
          act: async (dialog: HTMLElement) => {
            await type(field(dialog, "Invite someone"), "kim@example.com");
            await click(button(dialog, "Invite"));
          },
        };
      },
    ],
    [
      "cancel",
      async () => {
        const household = withInvitation();
        household.state.next.cancelInvite = ["signed-out"];
        return {
          household,
          act: async (dialog: HTMLElement) =>
            click(button(dialog, "Cancel invitation for kim@example.com")),
        };
      },
    ],
    [
      "remove",
      async () => {
        const household = fakeHousehold();
        household.state.next.removeMember = ["signed-out"];
        return {
          household,
          act: async (dialog: HTMLElement) => {
            await click(button(await askToRemove(dialog), "Remove"));
          },
        };
      },
    ],
    [
      "rename",
      async () => {
        const household = fakeHousehold();
        household.state.next.rename = ["signed-out"];
        return {
          household,
          act: async (dialog: HTMLElement) => {
            await click(button(dialog, "Rename Alder Family"));
            await type(field(dialog, "New name for Alder Family"), "Birch");
            await click(button(dialog, "Save"));
          },
        };
      },
    ],
  ])(
    "a 401 on %s takes the app's signed-out path, not the connection message",
    async (_name, make) => {
      const { household, act: doIt } = await make();
      const { app, dialog, auth } = await open({ household });
      const before = phone(app);
      await doIt(dialog);
      await settle();
      // The engine is put where a sync 401 puts it, and the sign-in form is shown as "Sign in to sync" shows it.
      expect(app.engine.calls).toContain("engine.noteSignedOut");
      expect(app.session.getSnapshot().phase).toMatchObject({ kind: "sign-in", canCancel: true });
      expect(text(document.body)).not.toContain(NEEDS_CONNECTION);
      expect(text(document.body)).not.toContain(WENT_WRONG);
      // The data on the device is treated exactly as a sync 401 treats it: kept.
      expect(auth.signOut).not.toHaveBeenCalled();
      expect(app.destroySpy).not.toHaveBeenCalled();
      expect(phone(app)).toEqual(before);
    },
  );
});

describe("a role that changed, and answers that are not about the connection", () => {
  it("a 403 forbidden on remove reads the list again and says only the owner can do that", async () => {
    const household = fakeHousehold();
    household.state.next.removeMember = ["forbidden"];
    const { dialog } = await open({ household });
    household.state.view.role = "member";
    await click(button(await askToRemove(dialog), "Remove"));
    expect(household.state.calls).toEqual(["read", "remove sam@example.com", "read"]);
    expect(status(dialog)).toBe(ONLY_OWNER);
    expect(dialog.querySelector("[role=alert]")).toBeNull();
    expect(button(dialog, /^Remove/)).toBeNull();
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
  });

  it("a 403 forbidden on rename does the same", async () => {
    const household = fakeHousehold();
    household.state.next.rename = ["forbidden"];
    const { dialog } = await open({ household });
    household.state.view.role = "member";
    await click(button(dialog, "Rename Alder Family"));
    await type(field(dialog, "New name for Alder Family"), "Birch");
    await click(button(dialog, "Save"));
    expect(household.state.calls).toEqual(["read", "rename Birch", "read"]);
    expect(status(dialog)).toBe(ONLY_OWNER);
    expect(button(dialog, "Rename Alder Family")).toBeNull();
    expect(field(dialog, "New name for Alder Family")).toBeNull();
  });

  it("a 5xx says something went wrong, never that a connection is needed, and keeps the view", async () => {
    const household = fakeHousehold({
      invitations: [{ id: "i1", email: "kim@example.com", expiresAt: null }],
    });
    const { dialog } = await open({ household });
    household.state.next.invite = ["problem"];
    await type(field(dialog, "Invite someone"), "lee@example.com");
    await click(button(dialog, "Invite"));
    expect(text(dialog)).toContain(WENT_WRONG);
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);

    household.state.next.cancelInvite = ["problem"];
    await click(button(dialog, "Cancel invitation for kim@example.com"));
    expect(status(dialog)).toBe(WENT_WRONG);

    household.state.next.removeMember = ["problem"];
    const ask = await askToRemove(dialog);
    await click(button(ask, "Remove"));
    expect(ask.textContent).toContain(WENT_WRONG);

    await click(button(ask, "Cancel"));
    household.state.next.rename = ["problem"];
    await click(button(dialog, "Rename Alder Family"));
    await type(field(dialog, "New name for Alder Family"), "Birch");
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain(WENT_WRONG);
    expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
    expect(people(dialog)).toHaveLength(2);
  });

  it("a first read that is answered with a 5xx says something went wrong, with a retry", async () => {
    const household = fakeHousehold();
    household.state.next.read = ["problem"];
    const { dialog } = await open({ household });
    expect(dialog.querySelector("[role=status]")?.textContent).toBe(WENT_WRONG);
    await click(button(dialog, "Try again"));
    expect(people(dialog)).toHaveLength(2);
  });
});

describe("a list that cannot be read again after a change", () => {
  it.each(["failed", "problem"] as const)(
    "keeps the view and the announcement, with one quiet line and Try again (%s)",
    async (kind) => {
      const household = fakeHousehold();
      const { dialog } = await open({ household });
      household.state.next.read = [kind];
      await type(field(dialog, "Invite someone"), "kim@example.com");
      await click(button(dialog, "Invite"));
      expect(people(dialog)).toHaveLength(2);
      expect(status(dialog)).toContain(SENT);
      expect(status(dialog)).toContain(NOT_REFRESHED);
      expect(text(dialog)).not.toContain(NEEDS_CONNECTION);
      expect(dialog.querySelectorAll("p[role=status]")).toHaveLength(1);

      await click(button(dialog, "Try again"));
      expect(status(dialog)).toBe(SENT);
      expect(invited(dialog)).toEqual(["kim@example.com"]);
      expect(button(dialog, "Try again")).toBeNull();
    },
  );
});

describe("a step that the list no longer supports", () => {
  it("closes when a refresh no longer holds the member, with focus on the invite field", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    await askToRemove(dialog);
    household.state.view.members = household.state.view.members.filter(
      (m) => m.email !== "sam@example.com",
    );
    await type(field(dialog, "Invite someone"), "kim@example.com");
    await click(button(dialog, "Invite"));
    expect(dialog.querySelector("[role=alert]")).toBeNull();
    expect(people(dialog)).toEqual([["alex@example.com", ["Owner", "You"]]]);
    expect(document.activeElement).toBe(field(dialog, "Invite someone"));
  });

  it("closes a rename when the person is no longer the owner", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    await click(button(dialog, "Rename Alder Family"));
    household.state.view.role = "member";
    await type(field(dialog, "Invite someone"), "kim@example.com");
    await click(button(dialog, "Invite"));
    expect(field(dialog, "New name for Alder Family")).toBeNull();
  });
});

describe("addresses in controls", () => {
  it("an address with a double quote or a bracket gets its focus back without a broken selector", async () => {
    // The invitation rule cannot make such an address, but a member from an older list may be one.
    const odd = 'we"ird]@example.com';
    const household = fakeHousehold({
      members: [
        { email: "alex@example.com", role: "owner", you: true },
        { email: odd, role: "member", you: false },
      ],
    });
    const { dialog } = await open({ household });
    const ask = await askToRemove(dialog, odd);
    await click(button(ask, "Cancel"));
    expect(document.activeElement).toBe(button(dialog, `Remove ${odd}`));
    await askToRemove(dialog, odd);
    expect(await pressEscape(dialog)).toBe(true);
    expect(document.activeElement).toBe(button(dialog, `Remove ${odd}`));
  });
});

describe("a removal still in flight when the question is closed", () => {
  it("Escape, then a `confirm` answer: no code form, no code sent", async () => {
    const household = fakeHousehold();
    const calls: string[] = [];
    const auth = fakeAuth(calls);
    const { dialog } = await open({ household, auth });
    let release: (answer: "confirm") => void = () => {};
    household.removeMember.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const ask = await askToRemove(dialog);
    await click(button(ask, "Remove"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(dialog.querySelector("[role=alert]")).toBeNull();
    await act(async () => release("confirm"));
    await settle();
    expect(field(dialog, "Code")).toBeNull();
    expect(dialog.querySelector("form[novalidate] input[name=code]")).toBeNull();
    expect(auth.sendCode).not.toHaveBeenCalled();
    expect(people(dialog)).toHaveLength(2);
  });

  it("Cancel, then a `confirm` answer: the same", async () => {
    const household = fakeHousehold();
    const { dialog, auth } = await open({ household });
    let release: (answer: "confirm") => void = () => {};
    household.removeMember.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const ask = await askToRemove(dialog);
    await click(button(ask, "Remove"));
    await click(button(ask, "Cancel"));
    await act(async () => release("confirm"));
    await settle();
    expect(field(dialog, "Code")).toBeNull();
    expect(auth.sendCode).not.toHaveBeenCalled();
  });
});

describe("a late answer belongs to the step it was started from", () => {
  const THREE = fakeHousehold({
    members: [
      { email: "alex@example.com", role: "owner", you: true },
      { email: "sam@example.com", role: "member", you: false },
      { email: "kim@example.com", role: "member", you: false },
    ],
  });
  const three = () => {
    const household = fakeHousehold({
      members: structuredClone(THREE.state.view.members),
    });
    return household;
  };
  const hold = (household: ReturnType<typeof fakeHousehold>) => {
    let release: (answer: "confirm" | "is-owner" | "ok" | "signed-out" | "failed") => void =
      () => {};
    household.removeMember.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    return (answer: Parameters<typeof release>[0]) => act(async () => release(answer));
  };
  const idle = (dialog: HTMLElement) => dialog.querySelector("button[disabled]") === null;

  it("remove A, Escape, remove A again, then the first answer is `confirm`: no code form, no code sent", async () => {
    const household = fakeHousehold();
    const { dialog, auth } = await open({ household });
    const answer = hold(household);
    await click(button(await askToRemove(dialog), "Remove"));
    expect(await pressEscape(dialog)).toBe(true);
    // The same question about the same person, opened again before the first answer came back.
    const again = await askToRemove(dialog);
    expect(again.textContent).toContain("Remove sam@example.com?");
    await answer("confirm");
    await settleUntil(() => idle(dialog));
    expect(field(dialog, "Code")).toBeNull();
    expect(auth.sendCode).not.toHaveBeenCalled();
    expect((dialog.querySelector("[role=alert]") as HTMLElement).textContent).toContain(
      "Remove sam@example.com?",
    );
  });

  it("cancel, then another person's question opens: a late `is-owner` is not written into it", async () => {
    const household = three();
    const { dialog } = await open({ household });
    const answer = hold(household);
    await click(button(await askToRemove(dialog), "Remove"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Cancel"));
    const other = await askToRemove(dialog, "kim@example.com");
    expect(other.textContent).toContain("Remove kim@example.com?");
    await answer("is-owner");
    await settleUntil(() => idle(dialog));
    expect((dialog.querySelector("[role=alert]") as HTMLElement).textContent).not.toContain(
      "The owner can't be removed.",
    );
  });

  it("a late signed-out still takes the signed-out path", async () => {
    const household = fakeHousehold();
    const { app, dialog } = await open({ household });
    const answer = hold(household);
    await click(button(await askToRemove(dialog), "Remove"));
    expect(await pressEscape(dialog)).toBe(true);
    await answer("signed-out");
    await settleUntil(() => app.engine.calls.includes("engine.noteSignedOut"));
  });

  it("a late success still announces and refreshes the list, and leaves the question now open alone", async () => {
    const household = three();
    const { dialog } = await open({ household });
    const answer = hold(household);
    await click(button(await askToRemove(dialog), "Remove"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Cancel"));
    await askToRemove(dialog, "kim@example.com");
    // The held call stands in for the server, which removes sam.
    household.state.view.members = household.state.view.members.filter(
      (m) => m.email !== "sam@example.com",
    );
    await answer("ok");
    await settleUntil(() => text(dialog).includes("Removed sam@example.com."));
    expect(people(dialog)).toHaveLength(2);
    expect(text(dialog)).not.toContain("Remove sam@example.com");
    expect((dialog.querySelector("[role=alert]") as HTMLElement).textContent).toContain(
      "Remove kim@example.com?",
    );
  });

  it("a late `failed` after the step was closed reads the list again, quietly, and leaves the open step alone", async () => {
    const household = three();
    const { dialog } = await open({ household });
    const answer = hold(household);
    await click(button(await askToRemove(dialog), "Remove"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Cancel"));
    await askToRemove(dialog, "kim@example.com");
    // The server did remove sam, but the answer never came.
    household.state.view.members = household.state.view.members.filter(
      (m) => m.email !== "sam@example.com",
    );
    expect(household.state.calls).toEqual(["read"]);
    await answer("failed");
    await settleUntil(() => people(dialog).length === 2);
    expect(household.state.calls).toEqual(["read", "read"]);
    expect(text(dialog)).not.toContain("sam@example.com");
    expect(text(dialog)).not.toContain("needs a connection");
    expect(text(dialog)).not.toContain("Removed");
    expect((dialog.querySelector("[role=alert]") as HTMLElement).textContent).toContain(
      "Remove kim@example.com?",
    );
  });

  it("Cancel is disabled while a code is being checked, and the removal still goes through", async () => {
    const household = fakeHousehold();
    household.state.next.removeMember = ["confirm"];
    const { dialog, auth } = await open({ household });
    await click(button(await askToRemove(dialog), "Remove"));
    let verified: (answer: "ok") => void = () => {};
    auth.verifyCode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          verified = resolve;
        }),
    );
    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and remove"));
    const form = dialog.querySelector("form[novalidate]") as HTMLElement;
    expect(button(form, "Cancel")?.disabled).toBe(true);
    await act(async () => verified("ok"));
    await settleUntil(() => text(dialog).includes("Removed sam@example.com."));
  });
});

describe("inviting", () => {
  it("says the same words for any accepted address, then reads the list again", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    for (const address of ["kim@example.com", "sam@example.com", "alex@example.com"]) {
      await type(field(dialog, "Invite someone"), address);
      await click(button(dialog, "Invite"));
      expect(status(dialog)).toBe(SENT);
      expect(field(dialog, "Invite someone")?.value).toBe("");
    }
    expect(household.state.calls.filter((c) => c === "read")).toHaveLength(4);
    expect(invited(dialog)).toEqual(["kim@example.com", "sam@example.com", "alex@example.com"]);
  });

  it("the limit has its own sentence and the field keeps what was typed", async () => {
    const household = fakeHousehold();
    household.state.next.invite = ["limit"];
    const { dialog } = await open({ household });
    await type(field(dialog, "Invite someone"), "kim@example.com");
    await click(button(dialog, "Invite"));
    expect(text(dialog)).toContain("That's the limit for now. Try again tomorrow.");
    expect(status(dialog)).toBe("");
    expect(field(dialog, "Invite someone")?.value).toBe("kim@example.com");
  });

  it.each([
    ["", MESSAGES.noAddress],
    ["not an address", MESSAGES.badAddress],
  ])("refuses %j before asking the server", async (typed, message) => {
    const { dialog, household } = await open();
    await type(field(dialog, "Invite someone"), typed);
    await click(button(dialog, "Invite"));
    expect(text(dialog)).toContain(message);
    expect(household.state.calls).toEqual(["read"]);
  });

  it("the server's refusal of the shape reads as an address problem", async () => {
    const household = fakeHousehold();
    household.state.next.invite = ["invalid"];
    const { dialog } = await open({ household });
    await type(field(dialog, "Invite someone"), "odd@example.com");
    await click(button(dialog, "Invite"));
    expect(text(dialog)).toContain(MESSAGES.badAddress);
  });

  it("cancelling an invitation asks no question, says so, and puts focus on the invite field", async () => {
    const household = fakeHousehold({
      invitations: [{ id: "i1", email: "kim@example.com", expiresAt: null }],
    });
    const { dialog } = await open({ household });
    await click(button(dialog, "Cancel invitation for kim@example.com"));
    expect(household.state.calls).toEqual(["read", "cancel i1", "read"]);
    expect(invited(dialog)).toEqual([]);
    expect(status(dialog)).toBe("Cancelled the invitation for kim@example.com.");
    expect(document.activeElement).toBe(field(dialog, "Invite someone"));
  });
});

describe("renaming", () => {
  it("opens a form on the name, saves the cleaned name and says so", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    await click(button(dialog, "Rename Alder Family"));
    expect(document.activeElement).toBe(field(dialog, "New name for Alder Family"));
    await type(field(dialog, "New name for Alder Family"), "  Alder   Home ");
    await click(button(dialog, "Save"));
    expect(household.state.calls).toContain("rename Alder Home");
    expect(text(dialog)).toContain("Alder Home");
    expect(status(dialog)).toBe("Renamed to Alder Home.");
    expect(document.activeElement).toBe(button(dialog, "Rename Alder Home"));
  });

  it.each([
    ["", "Enter a name."],
    ["<b>", "That name can't be used. Use letters, numbers and spaces."],
    ["y".repeat(41), "Keep the name to 40 characters or fewer."],
  ])("refuses %j at once", async (typed, message) => {
    const { dialog, household } = await open();
    await click(button(dialog, "Rename Alder Family"));
    await type(field(dialog, "New name for Alder Family"), typed);
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain(message);
    expect(household.state.calls).toEqual(["read"]);
  });

  it("the same name asks nothing; the server's refusal shows the same wording", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    await click(button(dialog, "Rename Alder Family"));
    await click(button(dialog, "Save"));
    expect(household.state.calls).toEqual(["read"]);
    expect(field(dialog, "New name for Alder Family")).toBeNull();
    household.state.next.rename = ["invalid"];
    await click(button(dialog, "Rename Alder Family"));
    await type(field(dialog, "New name for Alder Family"), "Birch");
    await click(button(dialog, "Save"));
    expect(text(dialog)).toContain("That name can't be used.");
  });

  it("Back and Escape close the form first, with focus back on Rename, then leave the view", async () => {
    const { dialog } = await open();
    await click(button(dialog, "Rename Alder Family"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(field(dialog, "New name for Alder Family")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Rename Alder Family"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(button(dialog, "Household")).not.toBeNull();
    expect(dialog.querySelector("h3")?.textContent).not.toBe("Household");
  });
});

describe("removing", () => {
  it("asks first, naming the address; Cancel removes nobody and returns focus to Remove", async () => {
    const { dialog, household } = await open();
    await click(button(dialog, "Remove sam@example.com"));
    const ask = dialog.querySelector("[role=alert]") as HTMLElement;
    expect(ask.textContent).toContain(
      "Remove sam@example.com? They will be signed out and lose access to this list.",
    );
    expect(household.state.calls).toEqual(["read"]);
    await click(button(ask, "Cancel"));
    expect(household.state.calls).toEqual(["read"]);
    expect(document.activeElement).toBe(button(dialog, "Remove sam@example.com"));
  });

  it("confirming removes them, says so, reads the list again and puts focus on the invite field", async () => {
    const { dialog, household } = await open();
    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(household.state.calls).toEqual(["read", "remove sam@example.com", "read"]);
    expect(people(dialog)).toEqual([["alex@example.com", ["Owner", "You"]]]);
    expect(status(dialog)).toBe("Removed sam@example.com.");
    expect(document.activeElement).toBe(field(dialog, "Invite someone"));
  });

  it("Back and Escape close the question before leaving the view", async () => {
    const { dialog, household } = await open();
    await click(button(dialog, "Remove sam@example.com"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(dialog.querySelector("[role=alert]")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Remove sam@example.com"));
    expect(household.state.calls).toEqual(["read"]);
  });

  it("an owner who cannot be removed is told so", async () => {
    const household = fakeHousehold();
    household.state.next.removeMember = ["is-owner"];
    const { dialog } = await open({ household });
    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(text(dialog)).toContain("The owner can't be removed.");
  });
});

describe("confirm with a code", () => {
  /** A phone with a list, one unsent change, and a server that wants a recent sign-in first. */
  async function withCode() {
    const household = fakeHousehold();
    household.state.next.removeMember = ["confirm"];
    const calls: string[] = [];
    const auth = fakeAuth(calls);
    const opened = await open({ household, auth });
    return { ...opened, household, auth, calls };
  }

  it("asks for a code to the caller's own address, signs in in place and removes them, touching nothing local", async () => {
    const { app, dialog, household, auth, calls } = await withCode();
    // The phone as it is: its data, its queue, the engine's calls so far, localStorage.
    const before = {
      data: dump(app.store),
      queue: app.store.getQueue().map((op) => op.id),
      engine: [...calls],
      storage: [...app.storage.data.entries()],
      session: auth.session.mock.calls.length,
      household: app.engine.calls.filter((c) => c.startsWith("engine.learnHousehold")),
    };
    expect(before.queue.length).toBeGreaterThan(0);

    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(text(dialog)).toContain(
      "To remove someone, confirm it's you. We'll email a code to alex@example.com.",
    );
    // The code went to the signed-in person's own address, not to the one being removed.
    expect(auth.sendCode).toHaveBeenCalledTimes(1);
    expect(auth.sendCode).toHaveBeenCalledWith("alex@example.com");
    expect(document.activeElement).toBe(field(dialog, "Code"));
    expect(household.state.calls).toEqual(["read", "remove sam@example.com"]);

    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and remove"));
    expect(auth.verifyCode).toHaveBeenCalledWith("alex@example.com", "123456");
    // The removal is tried once more, and only once.
    expect(household.state.calls).toEqual([
      "read",
      "remove sam@example.com",
      "remove sam@example.com",
      "read",
    ]);
    expect(people(dialog)).toEqual([["alex@example.com", ["Owner", "You"]]]);
    expect(status(dialog)).toBe("Removed sam@example.com.");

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
    expect(dump(app.store)).toEqual(before.data);
    expect(app.store.getQueue().map((op) => op.id)).toEqual(before.queue);
    expect([...app.storage.data.entries()]).toEqual(before.storage);
    expect(button(dialog, "Sign out")).not.toBeNull();
    expect(text(document.body)).toContain("Milk");
  });

  it("a wrong code says the usual words, removes nobody, and the right one then works", async () => {
    const { dialog, household, auth } = await withCode();
    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    auth.verifyCode.mockResolvedValueOnce("invalid-code");
    await type(field(dialog, "Code"), "000000");
    await click(button(dialog, "Confirm and remove"));
    expect(text(dialog)).toContain(MESSAGES.badCode);
    expect(household.state.calls).toEqual(["read", "remove sam@example.com"]);
    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and remove"));
    expect(household.state.calls.filter((c) => c === "remove sam@example.com")).toHaveLength(2);
    expect(status(dialog)).toBe("Removed sam@example.com.");
  });

  it("a short code is refused at once; a code that could not be sent says why; Send a new code asks again", async () => {
    const { dialog, auth } = await withCode();
    auth.sendCode.mockResolvedValueOnce("rate-limited");
    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(text(dialog)).toContain(MESSAGES.tooMany);
    await type(field(dialog, "Code"), "12");
    await click(button(dialog, "Confirm and remove"));
    expect(text(dialog)).toContain(MESSAGES.shortCode);
    expect(auth.verifyCode).not.toHaveBeenCalled();
    await click(button(dialog, "Send a new code"));
    expect(auth.sendCode).toHaveBeenCalledTimes(2);
    expect(text(dialog)).not.toContain(MESSAGES.tooMany);
  });

  it("Back (and Cancel) abandon the removal: nobody is removed and nothing else changes", async () => {
    const { app, dialog, household, auth } = await withCode();
    const before = dump(app.store);
    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    expect(await pressEscape(dialog)).toBe(true);
    expect(field(dialog, "Code")).toBeNull();
    expect(document.activeElement).toBe(button(dialog, "Remove sam@example.com"));
    expect(auth.verifyCode).not.toHaveBeenCalled();
    expect(household.state.calls).toEqual(["read", "remove sam@example.com"]);
    expect(people(dialog)).toHaveLength(2);
    expect(dump(app.store)).toEqual(before);

    household.state.next.removeMember = ["confirm"];
    await click(button(dialog, "Remove sam@example.com"));
    await click(button(dialog.querySelector("[role=alert]") as HTMLElement, "Remove"));
    await click(button(dialog.querySelector("form") as HTMLElement, "Cancel"));
    expect(field(dialog, "Code")).toBeNull();
    expect(people(dialog)).toHaveLength(2);
  });
});

describe("confirm with a code, when it does not go through", () => {
  async function toTheCodeForm(household = fakeHousehold()) {
    const calls: string[] = [];
    const auth = fakeAuth(calls);
    const opened = await open({ household, auth });
    return { ...opened, household, auth };
  }

  it("the code verifies and the retried removal STILL asks for confirmation: the generic message, no loop, no new code", async () => {
    const household = fakeHousehold();
    household.state.next.removeMember = ["confirm", "confirm"];
    const { dialog, auth } = await toTheCodeForm(household);
    await click(button(await askToRemove(dialog), "Remove"));
    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and remove"));
    await settle();
    expect(text(dialog)).toContain(MESSAGES.problem);
    expect(auth.verifyCode).toHaveBeenCalledTimes(1);
    expect(auth.sendCode).toHaveBeenCalledTimes(1);
    expect(household.state.calls).toEqual([
      "read",
      "remove sam@example.com",
      "remove sam@example.com",
    ]);
    expect(field(dialog, "Code")).not.toBeNull();
    expect(people(dialog)).toHaveLength(2);
  });

  it("a rate-limited verification says so, removes nobody and tries the removal only once", async () => {
    const household = fakeHousehold();
    household.state.next.removeMember = ["confirm"];
    const { dialog, auth } = await toTheCodeForm(household);
    auth.verifyCode.mockResolvedValueOnce("rate-limited");
    await click(button(await askToRemove(dialog), "Remove"));
    await type(field(dialog, "Code"), "123456");
    await click(button(dialog, "Confirm and remove"));
    expect(text(dialog)).toContain(MESSAGES.tooMany);
    expect(household.state.calls).toEqual(["read", "remove sam@example.com"]);
    expect(people(dialog)).toHaveLength(2);
  });
});

describe("announcements and focus", () => {
  it("one live region says what happened, and nothing is conveyed by colour alone", async () => {
    const { dialog } = await open();
    const regions = dialog.querySelectorAll("p[role=status]");
    expect(regions).toHaveLength(1);
    expect(regions[0]?.getAttribute("aria-live")).toBe("polite");
    // Every control has a name; the owner and the caller are marked in words.
    for (const b of dialog.querySelectorAll("button")) {
      expect((b.textContent ?? "").trim() !== "" || b.getAttribute("aria-label")).toBeTruthy();
    }
    expect(text(dialog)).toContain("Owner");
    expect(text(dialog)).toContain("You");
  });

  it("while a call is out a second tap does nothing", async () => {
    const household = fakeHousehold();
    const { dialog } = await open({ household });
    let release: () => void = () => {};
    household.invite.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve("ok");
        }),
    );
    await type(field(dialog, "Invite someone"), "kim@example.com");
    await click(button(dialog, "Invite"));
    await click(button(dialog, "Invite"));
    expect(household.invite).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await settleUntil(() => status(dialog) === SENT);
    await settle();
  });
});
