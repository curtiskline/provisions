// The two strings that mark the browser-test build. test/e2e/env.ts makes its fake secrets from
// them and scripts/check-deploy-target.ts looks for them in dist/, so they live here once.

/** The start of the fake sending key the browser tests use. */
export const E2E_FAKE_KEY_PREFIX = "fake-e2e-not-a-real-key";
/** The first test address, the one phone A signs in with. */
export const E2E_PHONE_A_EMAIL = "phone-a@example.com";
