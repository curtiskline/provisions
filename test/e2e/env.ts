// The e2e run's own secrets: random per run, held in the environment only, never committed.
// playwright.config.ts calls this at load time; the test workers and the server script inherit the
// values. The email addresses are example.com ones and the sending key is an obvious fake.

import { randomBytes } from "node:crypto";
import { E2E_FAKE_KEY_PREFIX, E2E_PHONE_A_EMAIL } from "../../scripts/e2e-marks.ts";

export const E2E_PORT = 4173;
export const PHONE_A_EMAIL = E2E_PHONE_A_EMAIL;
export const PHONE_B_EMAIL = "phone-b@example.com";

const random = () => randomBytes(24).toString("hex");

/** Fills the E2E_* variables that are not set yet (so every process of one run agrees). */
export function ensureE2eEnvironment(): void {
  const env = process.env;
  env.E2E_BETTER_AUTH_SECRET ??= random();
  env.E2E_ADMIN_TOKEN ??= random();
  env.E2E_PLUNK_API_KEY ??= `${E2E_FAKE_KEY_PREFIX}-${random()}`;
  env.E2E_ALLOWED_EMAILS ??= `${PHONE_A_EMAIL},${PHONE_B_EMAIL}`;
  env.E2E_EMAIL_FROM ??= "sender@example.com";
}

/** The five Worker secrets as the Worker names them. */
export function e2eSecrets(): Record<string, string> {
  const env = process.env;
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set (ensureE2eEnvironment was not called)`);
    return value;
  };
  return {
    BETTER_AUTH_SECRET: need("E2E_BETTER_AUTH_SECRET"),
    ADMIN_TOKEN: need("E2E_ADMIN_TOKEN"),
    ALLOWED_EMAILS: need("E2E_ALLOWED_EMAILS"),
    PLUNK_API_KEY: need("E2E_PLUNK_API_KEY"),
    EMAIL_FROM: need("E2E_EMAIL_FROM"),
  };
}
