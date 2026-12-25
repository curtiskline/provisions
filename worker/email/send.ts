import { type PlunkEmail, plunkSend } from "./plunk.ts";

/** What the sender needs from the environment. */
export type MailEnv = {
  PLUNK_API_KEY?: string;
  EMAIL_FROM?: string;
  APP_NAME?: string;
};

export type SendResult =
  | { ok: true }
  | { ok: false; error: "not_configured" | "http_error" | "network_error"; status?: number };

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Plain, short sign-in email: the code, its lifetime, the app name. */
export function signInCodeEmail(
  env: MailEnv,
  to: string,
  code: string,
): PlunkEmail | { error: "not_configured" } {
  const from = env.EMAIL_FROM?.trim();
  if (!from) return { error: "not_configured" };
  const app = (env.APP_NAME ?? "").trim() || "Provisions";
  return {
    to,
    from,
    subject: `${app} sign-in code`,
    body:
      `<p>Your ${escapeHtml(app)} sign-in code is <strong>${escapeHtml(code)}</strong>.</p>` +
      "<p>It expires in 10 minutes. If you did not ask for it, ignore this email.</p>",
  };
}

/**
 * Sends the sign-in code. Never throws. The only things logged are the event name, an error
 * class and the HTTP status: never the code, the address, the key or Plunk's response.
 */
export async function sendSignInCode(env: MailEnv, to: string, code: string): Promise<SendResult> {
  const email = signInCodeEmail(env, to, code);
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
