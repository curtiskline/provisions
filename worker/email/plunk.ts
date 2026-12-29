/** The one Plunk request this app makes. Throws on network failure; send.ts catches. */

const PLUNK_SEND_URL = "https://next-api.useplunk.com/v1/send";

/** A hung connection must not hold the background work; send.ts logs the abort as a network error. */
const PLUNK_TIMEOUT_MS = 8000;

export type PlunkEmail = {
  to: string;
  /** The sender's address. */
  from: string;
  /** The sender's display name. Without it Plunk would use the name of the operator's Plunk project. */
  fromName: string;
  subject: string;
  /** HTML body. */
  body: string;
};

/** Returns the HTTP status Plunk answered with. The caller decides what counts as success. */
export async function plunkSend(apiKey: string, email: PlunkEmail): Promise<number> {
  const res = await fetch(PLUNK_SEND_URL, {
    method: "POST",
    signal: AbortSignal.timeout(PLUNK_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      to: email.to,
      from: { name: email.fromName, email: email.from },
      subject: email.subject,
      body: email.body,
      subscribed: false,
    }),
  });
  // The response body is never read: it could echo the address.
  await res.body?.cancel();
  return res.status;
}
