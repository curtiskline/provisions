import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach } from "vitest";
import { PROTOCOL_VERSION, type SyncRequest } from "../../shared/protocol.ts";
import { CODE_LENGTH } from "../../worker/auth.ts";
import { HOUSEHOLD_NAME } from "../../worker/household.ts";
import { SCHEMA_VERSION } from "../../worker/household-schema.ts";
import app from "../../worker/index.ts";
import { authMembership } from "../../worker/membership.ts";

export const ORIGIN = "https://list.example.com";
export const LISTED = "test@example.com";

/** A sign-in code: exactly CODE_LENGTH digits. Every test pattern derives from the constant. */
export const CODE_PATTERN = new RegExp(`^\\d{${CODE_LENGTH}}$`);
/** A code that is certainly not `right`. */
export const wrongCode = (right: string) =>
  (right === "0".repeat(CODE_LENGTH) ? "1" : "0").repeat(CODE_LENGTH);

/** The real household rules for a direct `createAuth` / `issueSignInCode` call, as the Worker wires them. */
export const realMembership = (rawAllowList: string | undefined = env.ALLOWED_EMAILS) =>
  authMembership(env.DB, rawAllowList);

let ipCounter = 0;
/** A fresh documentation-range client IP, so Better Auth's per-IP limit never couples two requests. */
export const freshIp = () => `203.0.113.${(++ipCounter % 250) + 1}`;

type Env = typeof env;

export type CallOptions = {
  method?: string;
  body?: unknown;
  /** Raw body, sent as is (with the content type given in headers). */
  rawBody?: string;
  headers?: Record<string, string>;
  cookie?: string;
  /** Default: this app's own origin on POST. Pass null to send no Origin header. */
  origin?: string | null;
  /** The origin the request arrives on (scheme and host). Default: ORIGIN. */
  base?: string;
  /** Client IP in cf-connecting-ip. Default: a fresh one. Pass null to send no such header. */
  ip?: string | null;
  env?: Partial<Env>;
};

/** Calls the Worker the way the runtime does and waits for its background work (waitUntil). */
export async function call(path: string, opts: CallOptions = {}): Promise<Response> {
  const hasBody = opts.body !== undefined || opts.rawBody !== undefined;
  const method = opts.method ?? (hasBody ? "POST" : "GET");
  const base = opts.base ?? ORIGIN;
  const headers = new Headers(opts.headers);
  if (opts.ip !== null) headers.set("cf-connecting-ip", opts.ip ?? freshIp());
  if (opts.cookie) headers.set("cookie", opts.cookie);
  const origin = opts.origin === undefined ? (method === "GET" ? null : base) : opts.origin;
  if (origin !== null) headers.set("origin", origin);
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  } else if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  }
  const request = new Request(`${base}${path}`, { method, headers, body });
  const ctx = createExecutionContext();
  const res = await app.fetch(request, { ...env, ...opts.env } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export type PlunkCall = {
  url: string;
  authorization: string | null;
  payload: {
    to: string;
    from: { name: string; email: string };
    subject: string;
    body: string;
    subscribed: boolean;
  };
};

export type FakePlunk = {
  calls: PlunkCall[];
  /** What the stub answers: an HTTP status, or "throw" for a network failure. */
  mode: number | "throw" | "timeout";
  /** The abort signal the most recent request carried. */
  lastSignal: AbortSignal | null;
  /** The code in the most recent message. */
  lastCode(): string;
};

/** Replaces fetch (the Worker runs in the test's isolate) with a Plunk stub. Anything else is a 599. */
export function installFakePlunk(): FakePlunk {
  const original = globalThis.fetch;
  const plunk: FakePlunk = {
    calls: [],
    mode: 200,
    lastSignal: null,
    lastCode() {
      const last = plunk.calls.at(-1);
      const match = last?.payload.body.match(/<strong>(\d+)<\/strong>/);
      if (!match?.[1] || !CODE_PATTERN.test(match[1]))
        throw new Error("no code in the last message");
      return match[1];
    },
  };
  const stub = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.url.startsWith("https://next-api.useplunk.com/")) {
      return new Response("blocked in tests", { status: 599 });
    }
    plunk.lastSignal = request.signal;
    plunk.calls.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      payload: await request.json(),
    });
    if (plunk.mode === "throw") throw new TypeError("network down");
    if (plunk.mode === "timeout")
      throw new DOMException("The operation timed out.", "TimeoutError");
    return new Response(JSON.stringify({ success: true }), { status: plunk.mode });
  };
  beforeEach(() => {
    plunk.calls = [];
    plunk.mode = 200;
    globalThis.fetch = stub as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = original;
  });
  return plunk;
}

/** Empties every table so each test starts clean. */
export function resetDatabase() {
  beforeEach(async () => {
    await env.DB.batch(
      [
        "session",
        "account",
        "verification",
        "user",
        "rateLimit",
        "code_request",
        "connector_key",
        "connector_user_key",
        "connector_key_request",
        "household",
        "member",
        "invite",
        "invite_link",
        "deployment_state",
      ].map((t) => env.DB.prepare(`DELETE FROM "${t}"`)),
    );
  });
}

export const requestCode = (email: string, opts: CallOptions = {}) =>
  call("/api/auth/email-otp/send-verification-otp", {
    body: { email, type: "sign-in" },
    ...opts,
  });

export const submitCode = (email: string, otp: string, opts: CallOptions = {}) =>
  call("/api/auth/sign-in/email-otp", { body: { email, otp }, ...opts });

/** The `name=value` pairs of a response's cookies, ready for a Cookie header. */
export function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/** Requests a code for the address, signs in with it and returns the Cookie header. */
export async function signIn(
  plunk: FakePlunk,
  email = LISTED,
  opts: CallOptions = {},
): Promise<string> {
  await requestCode(email, opts);
  const res = await submitCode(email, plunk.lastCode(), opts);
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
  return cookieHeader(res);
}

// ---- The household object ----------------------------------------------------------------------

/** The deployment's one household object, the one the /api/sync route reaches. */
export const theHousehold = () => env.HOUSEHOLD.getByName(HOUSEHOLD_NAME);

let householdCounter = 0;
/** A brand-new household object (its own storage), for tests that call the object directly. */
export const freshHousehold = () => env.HOUSEHOLD.getByName(`test-household-${++householdCounter}`);

export type HouseholdStub = ReturnType<typeof freshHousehold>;

/** Begin and finish an import with nothing in it: the object is ready under a new epoch, which is returned. */
export async function makeReady(stub: HouseholdStub): Promise<string> {
  await stub.adminImportBegin(false);
  const done = await stub.adminImportFinish();
  if (!done.ok) throw new Error(`could not finish an empty import: ${done.error}`);
  return done.epoch;
}

/** A request with the usual defaults. */
export function syncRequest(epoch: string, rest: Partial<SyncRequest> = {}): SyncRequest {
  return {
    protocol: PROTOCOL_VERSION,
    epoch,
    deviceId: "device-a",
    householdId: HOUSEHOLD_NAME,
    operations: [],
    cursor: 0,
    ...rest,
  };
}

/** Puts the deployment's household object back to a brand-new, empty state (tests only). */
export function resetHousehold() {
  beforeEach(async () => {
    await runInDurableObject(theHousehold(), (_instance, state) => {
      for (const table of [
        "items",
        "item_keys",
        "pointers",
        "adds",
        "purchases",
        "stores",
        "op_log",
        "changes",
      ]) {
        state.storage.sql.exec(`DELETE FROM ${table}`);
      }
      state.storage.sql.exec(
        "UPDATE meta SET schema_version = ?, state = 'empty', epoch = '', sequence = 0, wiping = 0",
        SCHEMA_VERSION,
      );
    });
  });
}
