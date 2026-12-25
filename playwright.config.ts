import { defineConfig, devices } from "@playwright/test";
import { E2E_PORT, ensureE2eEnvironment } from "./test/e2e/env.ts";

// Random fake secrets for this run, shared with the server script and the test workers through the
// environment (set before they start). The repository's own secrets are never used: see
// test/e2e/serve.ts.
ensureE2eEnvironment();

// Serves the BUILT app with the Worker locally (vite preview with the Cloudflare plugin).
export default defineConfig({
  testDir: "./test/e2e",
  // One worker: the specs share one household (and the sign-in-ending scenario ends a person's
  // sessions), so they run one after another. The suite is small.
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  globalSetup: "./test/e2e/global-setup.ts",
  use: { baseURL: `http://localhost:${E2E_PORT}`, trace: "on-first-retry" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // Builds with its own fake secrets, proves it, migrates a fresh local D1, then serves.
    command: "node test/e2e/serve.ts",
    url: `http://localhost:${E2E_PORT}/api/health`,
    // Never reuse a server: it would hold other secrets and other state.
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
