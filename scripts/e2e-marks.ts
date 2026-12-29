// What marks the browser-test build. test/e2e/env.ts makes its fake secrets and settings from these
// and scripts/check-deploy-target.ts looks for them in dist/, so they live here once.

/** The start of the fake sending key the browser tests use. */
export const E2E_FAKE_KEY_PREFIX = "fake-e2e-not-a-real-key";
/** The first test address, the one phone A signs in with. */
export const E2E_PHONE_A_EMAIL = "phone-a@example.com";
/** The port the browser tests serve on, and so the test build's `APP_URL`. */
export const E2E_PORT = 4173;
export const E2E_APP_URL = `http://localhost:${E2E_PORT}`;
