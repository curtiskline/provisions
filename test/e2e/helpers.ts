/// <reference lib="dom" />
import {
  type Browser,
  type BrowserContext,
  test as base,
  type Cookie,
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { E2E_PORT } from "./env.ts";

const BASE = `http://localhost:${E2E_PORT}`;
const SEND_CODE = "**/api/auth/email-otp/send-verification-otp";

/** Phone-sized, touch, Chromium's own user agent (an iPhone one would show the install hint). */
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
  baseURL: BASE,
} as const;

// ---- the admin routes ---------------------------------------------------------------------------

async function adminPost<T>(path: string, body: unknown): Promise<T> {
  const token = process.env.E2E_ADMIN_TOKEN;
  if (!token) throw new Error("E2E_ADMIN_TOKEN is not set");
  const res = await fetch(`${BASE}/api/admin/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`admin ${path} answered ${res.status}`);
  return (await res.json()) as T;
}

/** A fresh sign-in code for an allow-listed address, from the admin route (no email is sent). */
export async function signInCode(email: string): Promise<string> {
  return (await adminPost<{ code: string }>("sign-in-code", { email })).code;
}

/** What the sign-in-code route answers for an address (403 when it is neither a member nor invited). */
export async function signInCodeStatus(email: string): Promise<number> {
  const token = process.env.E2E_ADMIN_TOKEN;
  const res = await fetch(`${BASE}/api/admin/sign-in-code`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  return res.status;
}

export interface InviteLink {
  id: string;
  /** The full `/join/<token>` link. */
  url: string;
  expiresAt: number;
  maxUses: number;
}

/** Makes an invite link, as the operator does (an empty body: the server picks the limits). */
export async function createInviteLink(): Promise<InviteLink> {
  return await adminPost<InviteLink>("link/create", {});
}

export interface HouseholdSummary {
  id: string;
  name: string;
  memberCount: number;
}

export async function listHouseholds(): Promise<HouseholdSummary[]> {
  return (await adminPost<{ households: HouseholdSummary[] }>("households", {})).households;
}

/**
 * Makes a household of the given addresses unless one of that name exists (a retried test meets
 * the one its first attempt made). No email is sent: the run has EMAIL_SENDING=off.
 */
export async function ensureHousehold(name: string, emails: string[]): Promise<string> {
  const found = (await listHouseholds()).find((household) => household.name === name);
  if (found) return found.id;
  return (await adminPost<{ id: string }>("household/create", { name, emails })).id;
}

/** Ends every session of an address, as the deployer would. */
export async function endSessions(email: string): Promise<void> {
  await adminPost("sessions/end", { email });
}

/**
 * Makes the signed-in person's own connector key, through the member route their phone uses (the
 * operator has no way to make one). The phone signed in a moment ago, so its session is fresh. The
 * request rides the page's cookies and carries the app's own origin, as the app's fetch does.
 *
 * It uses one of the person's five key slots in any 24 hours, and the limit is the product's own,
 * never loosened for tests. A run starts from a fresh local database (`serve.ts` wipes
 * `.wrangler/e2e-state` first), so every run has all five slots. Only `E2E_KEEP_STATE=1` (an
 * upgrade rehearsal by hand, not a test run) keeps the database, and then repeated runs as the same
 * address can use the slots up: the error below says so instead of hiding it.
 */
export async function createConnectorKey(page: Page): Promise<string> {
  const res = await page.context().request.post(`${BASE}/api/household/connector-key`, {
    headers: { origin: BASE },
    data: {},
  });
  if (res.status() === 409) {
    throw new Error(
      "making a connector key answered the daily limit: the e2e database was kept from earlier " +
        "runs (E2E_KEEP_STATE=1). Run without it, or delete .wrangler/e2e-state, for a fresh one.",
    );
  }
  if (!res.ok()) throw new Error(`making a connector key answered ${res.status()}`);
  return ((await res.json()) as { key: string }).key;
}

/** Deletes the signed-in person's own connector key, through the member route. */
export async function revokeConnectorKey(page: Page): Promise<void> {
  const res = await page.context().request.post(`${BASE}/api/household/connector-key/revoke`, {
    headers: { origin: BASE },
    data: {},
  });
  if (!res.ok()) throw new Error(`revoking a connector key answered ${res.status()}`);
}

/** Calls one tool of the connector over HTTP, as Claude's servers do: a JSON-RPC call with the key. */
export async function callConnectorTool(
  key: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }> {
  const res = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`the connector answered ${res.status}`);
  const body = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
  };
  if (body.result === undefined) throw new Error("the connector answered with no result");
  return body.result;
}

// ---- item names ---------------------------------------------------------------------------------

/**
 * Every spec shares one household on one server, and a retried test meets what its first attempt
 * left behind. This gives each attempt names of its own: the name plus a separate trailing token
 * (repeat and retry numbers, such as "Tripfig one 00"). A trailing number is neither a quantity
 * (those are read from the front) nor a plural ending, so it survives the app's name matching and
 * two names that differ only by this token stay different items.
 */
export function attemptNames(testInfo: TestInfo): (name: string) => string {
  const token = `${testInfo.repeatEachIndex}${testInfo.retry}`;
  return (name) => `${name} ${token}`;
}

// ---- the guarded browser context ----------------------------------------------------------------

export interface Guard {
  /** Sign-in code requests this context saw, and how many our own routing answered. */
  sendRequests: number;
  sendIntercepted: number;
  /** Requests to anything but the app's own origin (all aborted). */
  external: string[];
}

/**
 * A context that can never send an email or reach another site: the send-code request is answered
 * here with `{ success: true }` (the code comes from the admin route instead), and any other origin
 * is refused. `assertGuard` fails the test if a send request was seen that this routing did not
 * answer.
 */
export async function guardedContext(browser: Browser): Promise<{
  context: BrowserContext;
  guard: Guard;
}> {
  const context = await browser.newContext(PHONE);
  const guard: Guard = { sendRequests: 0, sendIntercepted: 0, external: [] };
  context.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/auth/email-otp/send-verification-otp")
    ) {
      guard.sendRequests += 1;
    }
  });
  await context.route(SEND_CODE, async (route) => {
    guard.sendIntercepted += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true }),
    });
  });
  await context.route(
    (url) => url.origin !== BASE && url.protocol.startsWith("http"),
    async (route) => {
      guard.external.push(new URL(route.request().url()).origin);
      await route.abort();
    },
  );
  return { context, guard };
}

export function assertGuard(guard: Guard): void {
  expect(guard.sendRequests, "a send-code request reached the server un-intercepted").toBe(
    guard.sendIntercepted,
  );
  expect(guard.external, "requests to other origins").toEqual([]);
}

// ---- page objects -------------------------------------------------------------------------------

const exact = (name: string) => ({ name, exact: true });

export class ListPage {
  readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  heading = () => this.page.getByRole("heading", { name: "Provisions", level: 1 });
  // The bottom bar's link (an empty list shows a second one in the body).
  addLink = () => this.page.getByRole("contentinfo").getByRole("link", { name: "Add items" });
  checkedSection = () => this.page.getByRole("region", { name: "Checked" });
  /** The status chip text (offline, waiting, sign in), if any. */
  chip = (text: string | RegExp) => this.page.getByRole("status").filter({ hasText: text });

  openLine = (name: string): Locator => this.page.getByRole("button", exact(`${name}. Check off`));
  checkedLine = (name: string): Locator =>
    this.checkedSection().getByRole("button", exact(`${name}. Checked. Un-check`));

  private lastTap = 0;

  /**
   * The app ignores a second tap in the same place within 350 ms of one that moved the list (a
   * double tap would otherwise land on the row that slid under the finger). A person waits to see
   * the list settle; so does this.
   */
  private async likeAPerson(): Promise<void> {
    const wait = this.lastTap + 400 - Date.now();
    if (wait > 0) await this.page.waitForTimeout(wait);
  }

  async check(name: string): Promise<void> {
    await this.likeAPerson();
    await this.openLine(name).click();
    await expect(this.checkedLine(name)).toBeVisible();
    this.lastTap = Date.now();
  }

  async uncheck(name: string): Promise<void> {
    await this.likeAPerson();
    await this.checkedLine(name).click();
    await expect(this.openLine(name)).toBeVisible();
    this.lastTap = Date.now();
  }

  /** Sets a note through the line's edit sheet; the line then reads "Name, note. Check off". */
  async setNote(name: string, note: string): Promise<void> {
    await this.page.getByRole("button", exact(`Edit ${name}`)).click();
    await this.page.getByLabel("Note").fill(note);
    await this.page.getByRole("button", exact("Save")).click();
    await expect(this.noteLine(name, note)).toBeVisible();
  }

  noteLine = (name: string, note: string): Locator =>
    this.page.getByRole("button", exact(`${name}, ${note}. Check off`));

  async remove(name: string): Promise<void> {
    await this.page.getByRole("button", exact(`Edit ${name}`)).click();
    await this.page.getByRole("button", exact("Remove from list")).click();
    // Whatever its note says: "Name. Check off" or "Name, note. Check off".
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await expect(
      this.page.getByRole("button", { name: new RegExp(`^${escaped}[.,].*Check off$`) }),
    ).toHaveCount(0);
  }

  async openAdd(): Promise<AddPage> {
    await this.addLink().click();
    const add = new AddPage(this.page);
    // Not the "Add" heading: with a long status chip beside it the heading is squeezed to no width.
    await expect(add.search()).toBeVisible();
    return add;
  }
}

export class AddPage {
  readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  heading = () => this.page.getByRole("heading", { name: "Add", level: 1 });
  search = () => this.page.getByRole("searchbox", { name: "Search or add an item" });
  /** A tile of the grid of regulars (not its Details button). */
  tile = (name: string): Locator => this.page.getByRole("button", exact(name));

  /** Types a name and presses Enter: adds it (as a new item when nothing matches). */
  async add(name: string): Promise<void> {
    await this.search().fill(name);
    await this.search().press("Enter");
    await expect(this.page.getByText(`Added ${name}`)).toBeVisible();
  }

  async back(): Promise<ListPage> {
    await this.page.getByRole("button", { name: "Back to the list" }).click();
    const list = new ListPage(this.page);
    await expect(list.addLink()).toBeVisible();
    return list;
  }
}

// ---- a slow disk ---------------------------------------------------------------------------------

/**
 * Makes every IndexedDB write of the page's current load take `ms` to finish (until it is reloaded):
 * a disk that is slow, or a write queued behind one that is. A page torn down meanwhile loses
 * the writes that have not finished; this is how a test makes that window wide enough to hit.
 */
export async function slowCommits(page: Page, ms: number): Promise<void> {
  await page.evaluate((delay) => {
    const original = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase["transaction"]>
    ) {
      const tx = original.apply(this, args);
      if (args[1] === "readwrite") {
        const until = performance.now() + delay;
        const store = tx.objectStore(tx.objectStoreNames[0] as string);
        const keepOpen = () => {
          if (performance.now() < until) store.get("none").onsuccess = keepOpen;
        };
        keepOpen();
      }
      return tx;
    };
  }, ms);
}

// ---- a phone ------------------------------------------------------------------------------------

export interface Phone {
  email: string;
  context: BrowserContext;
  page: Page;
  list: ListPage;
  guard: Guard;
}

/** Drives the real sign-in screen on a page that shows it: address, (intercepted) send, code. */
export async function signIn(page: Page, email: string): Promise<void> {
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  // The screen has moved on to the code step: the request was answered by our routing.
  await expect(page.getByLabel("Code")).toBeVisible();
  await page.getByLabel("Code").fill(await signInCode(email));
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

// The sign-in route allows 10 requests a minute per client, so a run cannot sign every phone in
// through the screen. Session cookies are kept per address and reused by later phones. With
// `workers: 1` (playwright.config.ts) the specs run one after another in one worker process, which
// holds this cache. A retry in CI restarts the worker and empties it, which only costs sign-ins.
// Only cookies are reused: every context still starts with empty storage and must sync its list.
const sessionCookies = new Map<string, Cookie[]>();

/** Keeps a context's session as the one later phones of this address start from. */
export async function rememberSession(context: BrowserContext, email: string): Promise<void> {
  sessionCookies.set(email, await context.cookies());
}

export interface PhoneOptions {
  /** Sign in through the real screen even when a session is cached (and cache the new one). */
  fresh?: boolean;
  /** Do not take the cached session (another phone of this test already has it). */
  skipCache?: boolean;
}

/**
 * An isolated phone, signed in and on the list. It starts from the cached session of the address
 * when there is one; if that session is gone (another test ended it) it signs in through the real
 * screen, as it does when nothing is cached, and keeps the new session for later.
 */
export async function newPhone(
  browser: Browser,
  email: string,
  options: PhoneOptions = {},
): Promise<Phone> {
  const { context, guard } = await guardedContext(browser);
  const cached = options.fresh || options.skipCache ? undefined : sessionCookies.get(email);
  if (cached !== undefined) await context.addCookies(cached);
  const page = await context.newPage();
  await page.goto("/");
  const list = new ListPage(page);
  // Signed in shows the list's link; no (or an ended) session shows the sign-in screen.
  const emailField = page.getByLabel("Email address");
  await list.addLink().or(emailField).first().waitFor();
  if (await emailField.isVisible()) {
    await signIn(page, email);
    await expect(list.addLink()).toBeVisible();
    // Only the first phone of an address in a test keeps the session: two phones never share one.
    if (!options.skipCache) await rememberSession(context, email);
  }
  return { email, context, page, list, guard };
}

/**
 * `phone(email)` opens a signed-in phone; every phone is checked and closed after the test. Within
 * one test only the first phone of an address takes the cached session, so signing one out never
 * signs another out. `phone(email, { fresh: true })` always signs in through the screen.
 */
export const test = base.extend<{
  phone: (email: string, options?: { fresh?: boolean }) => Promise<Phone>;
}>({
  phone: async ({ browser }, use) => {
    const phones: Phone[] = [];
    await use(async (email, options = {}) => {
      const taken = phones.some((phone) => phone.email === email);
      const phone = await newPhone(browser, email, {
        ...(options.fresh ? { fresh: true } : {}),
        ...(taken ? { skipCache: true } : {}),
      });
      phones.push(phone);
      return phone;
    });
    try {
      for (const phone of phones) assertGuard(phone.guard);
    } finally {
      for (const phone of phones) await phone.context.close();
    }
  },
});

export { expect };
