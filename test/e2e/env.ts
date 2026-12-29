// The e2e run's own secrets: random per run, held in the environment only, never committed.
// playwright.config.ts calls this at load time; the test workers and the server script inherit the
// values. The email addresses are example.com ones and the sending key is an obvious fake.

import { randomBytes } from "node:crypto";
import {
  E2E_APP_URL,
  E2E_FAKE_KEY_PREFIX,
  E2E_PHONE_A_EMAIL,
  E2E_PORT,
} from "../../scripts/e2e-marks.ts";

export { E2E_PORT };
export const PHONE_A_EMAIL = E2E_PHONE_A_EMAIL;
export const PHONE_B_EMAIL = "phone-b@example.com";
// A second household's two people, and an address nobody invited.
export const PHONE_C_EMAIL = "phone-c@example.com";
export const PHONE_D_EMAIL = "phone-d@example.com";
export const STRANGER_EMAIL = "stranger@example.com";

const random = () => randomBytes(24).toString("hex");

/** Fills the E2E_* variables that are not set yet (so every process of one run agrees). */
export function ensureE2eEnvironment(): void {
  const env = process.env;
  env.E2E_BETTER_AUTH_SECRET ??= random();
  env.E2E_ADMIN_TOKEN ??= random();
  env.E2E_PLUNK_API_KEY ??= `${E2E_FAKE_KEY_PREFIX}-${random()}`;
  env.E2E_EMAIL_FROM ??= "sender@example.com";
}

/**
 * The four Worker secrets and the three settings, as the Worker names them. There is no allow-list:
 * the first household (A and B) is made by global-setup.ts with `household/create`. The settings
 * are what keeps a run safe and lets it sign in: no email is ever sent (`EMAIL_SENDING=off`), the
 * sign-in code comes from the admin route (`ADMIN_SIGN_IN_CODES=on`), and `APP_URL` is the test
 * server itself.
 */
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
    PLUNK_API_KEY: need("E2E_PLUNK_API_KEY"),
    EMAIL_FROM: need("E2E_EMAIL_FROM"),
    APP_URL: E2E_APP_URL,
    EMAIL_SENDING: "off",
    ADMIN_SIGN_IN_CODES: "on",
  };
}

/** The text of the `.dev.vars.e2e` file the build is made from (and no other form of it). */
export function e2eVarsFileText(secrets: Record<string, string> = e2eSecrets()): string {
  return `${Object.entries(secrets)
    .map(([name, value]) => `${name}='${value}'`)
    .join("\n")}\n`;
}

/** The names and values of a vars file (the one the build copies into dist), or the unreadable lines. */
export function parseVarsFile(text: string): {
  found: Map<string, string[]>;
  unreadable: number;
} {
  const found = new Map<string, string[]>();
  let unreadable = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const match = /^([A-Z][A-Z0-9_]*)=(['"`])(.*)\2$/.exec(line);
    if (match === null) {
      unreadable += 1;
      continue;
    }
    const [, key, , value] = match as unknown as [string, string, string, string];
    found.set(key, [...(found.get(key) ?? []), value]);
  }
  return { found, unreadable };
}
