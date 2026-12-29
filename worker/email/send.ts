import { type PlunkEmail, plunkSend } from "./plunk.ts";

/** What the sender needs from the environment. */
export type MailEnv = {
  PLUNK_API_KEY?: string;
  EMAIL_FROM?: string;
  APP_NAME?: string;
  /** The exact value `off` stops every outbound email before any network call. */
  EMAIL_SENDING?: string;
};

export type SendResult =
  | { ok: true }
  | {
      ok: false;
      error: "not_configured" | "http_error" | "network_error" | "sending_off";
      status?: number;
    };

const DEFAULT_APP_NAME = "Provisions";
const APP_NAME_MAX = 64;

/**
 * The app's name as emails show it (subject, body and the sender's display name). The display name
 * ends up in a mail header, so control characters (CR and LF included) are dropped, whitespace is
 * collapsed, the length is capped, and "Provisions" is used when nothing is left. The one place
 * this is worked out for email. (Setup already rejects control characters and over-long names; this
 * covers a hand-edited setting.)
 */
export function emailAppName(env: { APP_NAME?: string }): string {
  const cleaned = (env.APP_NAME ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, APP_NAME_MAX).join("").trim() || DEFAULT_APP_NAME;
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Plain, short sign-in email: the code, its lifetime, the app name. */
export function signInCodeEmail(
  env: MailEnv,
  to: string,
  code: string,
): PlunkEmail | { error: "not_configured" } {
  const from = env.EMAIL_FROM?.trim();
  if (!from) return { error: "not_configured" };
  const app = emailAppName(env);
  return {
    to,
    from,
    fromName: app,
    subject: `${app} sign-in code`,
    body:
      `<p>Your ${escapeHtml(app)} sign-in code is <strong>${escapeHtml(code)}</strong>.</p>` +
      "<p>It expires in 10 minutes. If you did not ask for it, ignore this email.</p>",
  };
}

/**
 * The one place every outbound email passes through (sign-in codes and invitations). The exact
 * setting EMAIL_SENDING=off stops it before the sender is even looked at, so no network call is
 * made. Never throws. The only things logged are the event name, an error class and the HTTP
 * status: never the code, the address, the key or Plunk's response.
 */
export async function deliver(
  env: MailEnv,
  email: PlunkEmail | { error: "not_configured" },
): Promise<SendResult> {
  if (env.EMAIL_SENDING === "off") return { ok: false, error: "sending_off" };
  const apiKey = env.PLUNK_API_KEY;
  if ("error" in email || !apiKey) return fail({ ok: false, error: "not_configured" });
  try {
    const status = await plunkSend(apiKey, email);
    if (status < 200 || status >= 300) return fail({ ok: false, error: "http_error", status });
    return { ok: true };
  } catch {
    return fail({ ok: false, error: "network_error" });
  }
}

/** Sends the sign-in code through `deliver`. */
export function sendSignInCode(env: MailEnv, to: string, code: string): Promise<SendResult> {
  return deliver(env, signInCodeEmail(env, to, code));
}

function fail(result: Extract<SendResult, { ok: false }>): SendResult {
  console.warn(
    JSON.stringify({
      event: "email.send_failed",
      error: result.error,
      ...(result.status !== undefined ? { status: result.status } : {}),
    }),
  );
  return result;
}
