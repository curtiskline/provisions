// Runs once after the server is up. Proves a second way that the Worker holds the generated
// secrets (the random admin token is accepted, a wrong one is not), then makes the first household
// for the two test addresses with `household/create` (the run has no allow-list). EMAIL_SENDING is
// off, so the invitations are recorded and no email goes anywhere.

import { E2E_PORT, PHONE_A_EMAIL, PHONE_B_EMAIL } from "./env.ts";

const base = `http://localhost:${E2E_PORT}`;

async function admin(path: string, token: string, body: unknown = {}) {
  const res = await fetch(`${base}/api/admin/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

export default async function globalSetup(): Promise<void> {
  const token = process.env.E2E_ADMIN_TOKEN;
  if (!token || token.length < 32) throw new Error("E2E_ADMIN_TOKEN is missing or too short");

  const wrong = await admin("status", `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`);
  if (wrong.status !== 401)
    throw new Error(`a wrong admin token answered ${wrong.status}, not 401`);
  const listed = await admin("households", token);
  if (listed.status !== 200) {
    throw new Error(
      `the generated admin token was refused (${listed.status}): wrong secrets loaded`,
    );
  }
  if ((listed.body.households as unknown[]).length === 0) {
    const made = await admin("household/create", token, {
      name: "Home",
      emails: [PHONE_A_EMAIL, PHONE_B_EMAIL],
    });
    if (made.status !== 200) throw new Error(`household/create answered ${made.status}`);
  }
}
