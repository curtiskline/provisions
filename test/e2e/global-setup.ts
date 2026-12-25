// Runs once after the server is up. Proves a second way that the Worker holds the generated
// secrets (the random admin token is accepted, a wrong one is not), then brings the freshly
// created household object out of its "empty" state with the init route.

import { E2E_PORT } from "./env.ts";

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
  const status = await admin("status", token);
  if (status.status !== 200) {
    throw new Error(
      `the generated admin token was refused (${status.status}): wrong secrets loaded`,
    );
  }

  if (status.body.state === "empty") {
    const init = await admin("init", token);
    if (init.status !== 200) throw new Error(`init answered ${init.status}`);
  } else if (status.body.state !== "ready") {
    throw new Error(`the household is in an unexpected state: ${String(status.body.state)}`);
  }
}
