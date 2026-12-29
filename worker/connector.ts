// POST /api/mcp: the Claude connector, a stateless remote MCP server over Streamable HTTP.
//
// Mounted before requireHousehold and exempt from csrfGuard, as /api/admin is: it takes an API key
// (worker/connector-keys.ts), never a cookie, so there is no ambient credential a cross-site page
// could ride on. Like the admin routes it decides by the RAW path.
//
//   any method but POST             405 { error: "method_not_allowed" }, Allow: POST (no stream, no session)
//   no / malformed / unknown / revoked key, an address the allow-list no longer permits, or an
//   address with no account that is a member of a household
//                                   401 { error: "unauthorized" }, WWW-Authenticate: Bearer, the same
//                                   answer for every reason
//   body over MAX_REQUEST_BYTES     413 { error: "too_large" }
//   a JSON-RPC batch                400 { error: "batch_not_supported" }
//   a method that opens a stream    400 { error: "method_not_supported" }
//   anything else                   the MCP library answers, as plain JSON
//
// Authentication happens BEFORE the MCP library sees the request, and the body is read under the
// same byte cap as sync before the library gets it. The reply is never a stream: the methods that
// would open one are refused before the library, and whatever the library answers is checked once
// more on the way out (anything but JSON, or an empty acknowledgement, is turned into a 400).
// The library's modules are evaluated on the first connector request, not at Worker start-up (the
// code is still part of the bundle).
//
// Logging: see connector-server.ts. Never an item, a note, an address or a key.

import type { Context } from "hono";
import { MCP_PATH } from "../shared/connector-key.ts";
import { MAX_REQUEST_BYTES } from "../shared/limits.ts";
import { authenticateKey } from "./connector-keys.ts";
import { householdStub } from "./household-ref.ts";
import { type AppEnv, rawPathname } from "./session.ts";
import { readCapped } from "./sync.ts";

/** The ID the connector's operations carry: stable per key, and it says nothing about the address. */
export const deviceIdFor = (keyHash: string): string => `claude-${keyHash.slice(0, 24)}`;

/** JSON-RPC methods whose answer is a long-lived stream. The connector offers none of them. */
const STREAM_METHODS = new Set(["subscriptions/listen", "events/stream"]);

/** The method a JSON-RPC body names, or null when it is not a single JSON-RPC object. */
function methodOf(bytes: Uint8Array): string | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const method = (value as { method?: unknown } | null)?.method;
    return typeof method === "string" ? method : null;
  } catch {
    return null;
  }
}

/** True when the first byte that is not JSON whitespace is `[`: a batch of calls. */
function isBatch(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
    return byte === 0x5b;
  }
  return false;
}

/** The last wall: a reply that is not JSON (or an empty acknowledgement) is cancelled and refused. */
export async function onlyJson(res: Response): Promise<Response> {
  const type = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (res.body === null || type === "application/json") return res;
  await res.body.cancel().catch(() => {});
  return Response.json({ error: "stream_not_supported" }, { status: 400 });
}

export async function handleConnector(c: Context<AppEnv>): Promise<Response> {
  // Only the literal path is the connector. An escaped spelling is just an unknown path.
  if (rawPathname(c.req.url) !== MCP_PATH) return c.json({ error: "not_found" }, 404);

  if (c.req.method !== "POST") {
    return c.json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  }

  const holder = await authenticateKey(
    c.env.DB,
    c.env.ALLOWED_EMAILS,
    c.req.raw.headers,
    Date.now(),
  );
  if (holder === null) {
    return c.json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  }

  const body = await readCapped(c.req.raw, MAX_REQUEST_BYTES);
  if (body.kind === "too-large") return c.json({ error: "too_large" }, 413);
  // One request is one call: a batch could carry many tool calls.
  if (isBatch(body.bytes)) return c.json({ error: "batch_not_supported" }, 400);
  const method = methodOf(body.bytes);
  if (method !== null && STREAM_METHODS.has(method)) {
    return c.json({ error: "method_not_supported" }, 400);
  }
  const request = new Request(c.req.url, {
    method: "POST",
    headers: c.req.raw.headers,
    body: body.bytes,
  });

  const lib = await import("@modelcontextprotocol/server");
  const { buildServer } = await import("./connector-server.ts");
  const household = householdStub(c.env, holder.household);
  const deviceId = deviceIdFor(holder.hash);
  // A fresh server for every request: nothing is kept between calls.
  const factory = () =>
    buildServer({ appName: c.env.APP_NAME, household, deviceId, now: Date.now });

  // Claude's clients speak either the 2025 protocol (an initialize handshake, no sessions here) or
  // the 2026-07-28 one (every request stands alone). The library's own default for the 2025 kind
  // answers with a one-event stream; this answers it as plain JSON, like the newer kind.
  if (await lib.isLegacyRequest(request)) {
    const server = factory();
    const transport = new lib.WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await onlyJson(await transport.handleRequest(request));
    } finally {
      await server.close().catch(() => {});
    }
  }
  // `logger: {}` keeps the library from printing its note about JSON mode on every request.
  const modern = lib.createMcpHandler(factory, {
    legacy: "reject",
    responseMode: "json",
    logger: {},
  });
  return onlyJson(await modern.fetch(request));
}
