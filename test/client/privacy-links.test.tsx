// The privacy page is a page the Worker writes, so the app reaches it with plain links (a full page
// load that needs no session), never through the in-app router.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../src/app-context.tsx";
import { SignInScreen } from "../../src/screens/SignInScreen.tsx";
import { button, cleanupMounted, click, makeApp, mount, settle, type } from "./app-helpers.tsx";
import { renderList } from "./list-helpers.tsx";

beforeEach(() => {
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  await cleanupMounted();
  vi.restoreAllMocks();
});

const privacyLinks = (root: ParentNode) =>
  [...root.querySelectorAll("a")].filter((a) => a.getAttribute("href") === "/privacy");

describe("links to the privacy page", () => {
  it("the sign-in screen links to it on both steps, as a plain link", async () => {
    const m = await mount(
      <AppProvider services={makeApp().services}>
        <SignInScreen
          needsConnection={false}
          canCancel={false}
          onSignedIn={() => undefined}
          onCancel={() => undefined}
        />
      </AppProvider>,
    );
    expect(privacyLinks(m.el)).toHaveLength(1);
    expect(privacyLinks(m.el)[0]?.getAttribute("target")).toBeNull();
    await type(m.el.querySelector("input[type=email]"), "alex@example.com");
    await click(button(m.el, "Send code"));
    await settle();
    expect(m.el.querySelector("input[name=code]")).not.toBeNull();
    expect(privacyLinks(m.el)).toHaveLength(1);
  });

  it("Settings links to it", async () => {
    const { m } = await renderList(() => undefined);
    await click(button(m.el, /^Settings/));
    const dialog = m.el.querySelector("dialog[aria-label='Settings']") as HTMLElement;
    const links = privacyLinks(dialog);
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toContain("Privacy");
  });

  it("Settings shows Privacy as plain text with a hint while the app is offline, and a link again online", async () => {
    const { m, app } = await renderList(() => undefined);
    await act(async () => app.engine.set({ state: "offline", online: false }));
    await click(button(m.el, /^Settings/));
    const dialog = m.el.querySelector("dialog[aria-label='Settings']") as HTMLElement;
    expect(privacyLinks(dialog)).toHaveLength(0);
    expect(dialog.textContent).toContain("Needs a connection");
    expect(dialog.textContent).toContain("Privacy");
    expect([...dialog.querySelectorAll("span")].some((x) => x.textContent === "Read")).toBe(false);
    await act(async () => app.engine.set({ state: "idle", online: true }));
    expect(privacyLinks(dialog)).toHaveLength(1);
    expect(dialog.textContent).not.toContain("Needs a connection");
  });
});
