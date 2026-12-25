import { afterEach, expect, test } from "vitest";
import { cleanupMounted, makeApp, renderApp, text } from "./app-helpers.tsx";

afterEach(cleanupMounted);

test("renders the app name", async () => {
  const app = makeApp();
  app.auth.session.mockResolvedValue({ kind: "signed-out" });
  const m = await renderApp(app);
  expect(m.el.querySelector("h1")?.textContent).toBe("Provisions");
  expect(text(m.el)).toContain("Email address");
  expect(indexedDB).toBeDefined();
});
