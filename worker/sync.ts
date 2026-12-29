// POST /api/sync. Mounted after requireHousehold, so the caller is a signed-in member of a household
// (c.var.household) and the Origin and content type were already checked. This reads the body under a hard byte cap,
// checks its envelope and hands it to the household object, which applies it.
//
// Every protocol-level answer (ok, epoch-changed, wrong-household, update-required, server-problem, too-large,
// too-many-operations) is HTTP 200 JSON, so a phone can tell them from infrastructure failures
// (401, 5xx, no answer). A malformed body is 400. An error from the object is the app's 500.

import type { Context } from "hono";
import { MAX_REQUEST_BYTES } from "../shared/limits.ts";
import {
  MIN_SUPPORTED_PROTOCOL,
  parseSyncRequest,
  type TooLarge,
  type UpdateRequired,
  type WrongHousehold,
} from "../shared/protocol.ts";
import { householdStub } from "./household-ref.ts";
import type { AppEnv } from "./session.ts";

type Body = { kind: "bytes"; bytes: Uint8Array } | { kind: "too-large" };

/** Content-Length as a number, or null when absent or not a plain non-negative integer. */
function declaredLength(request: Request): number | null {
  const header = request.headers.get("content-length");
  if (header === null || !/^\d{1,15}$/.test(header.trim())) return null;
  return Number(header);
}

/**
 * Read the body without ever holding more than `max` bytes. A Content-Length over the cap is refused
 * before reading; the bytes actually received are counted too, since the header can lie.
 */
export async function readCapped(request: Request, max: number): Promise<Body> {
  const declared = declaredLength(request);
  if (declared !== null && declared > max) {
    await request.body?.cancel();
    return { kind: "too-large" };
  }
  if (request.body === null) return { kind: "bytes", bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return { kind: "too-large" };
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return { kind: "bytes", bytes };
}

const badRequest = (c: Context<AppEnv>) => c.json({ error: "bad_request" }, 400);

export async function handleSync(c: Context<AppEnv>): Promise<Response> {
  const body = await readCapped(c.req.raw, MAX_REQUEST_BYTES);
  if (body.kind === "too-large") {
    const answer: TooLarge = { kind: "too-large", maxBodyBytes: MAX_REQUEST_BYTES };
    return c.json(answer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
  } catch {
    return badRequest(c);
  }
  // A phone that is too old must be told to update even if a newer server has changed the shape
  // of the request: this check comes before the shape check, and does not need the object.
  const claimed = (parsed as { protocol?: unknown } | null)?.protocol;
  if (
    typeof parsed === "object" &&
    Number.isInteger(claimed) &&
    (claimed as number) < MIN_SUPPORTED_PROTOCOL
  ) {
    const answer: UpdateRequired = { kind: "update-required", minProtocol: MIN_SUPPORTED_PROTOCOL };
    return c.json(answer);
  }
  const request = parseSyncRequest(parsed);
  if (request === null) return badRequest(c);

  // The phone says which household its data belongs to; the caller's own is decided by the session
  // alone. A mismatch (an empty id included) is answered here, before any object is reached, so
  // nothing a phone queued for one household can be applied to another.
  if (request.householdId !== c.var.household) {
    const answer: WrongHousehold = { kind: "wrong-household", householdId: c.var.household };
    // The caller's own household and the outcome only: never the id the request carried.
    console.log(
      JSON.stringify({ event: "sync", kind: "wrong-household", household: c.var.household }),
    );
    return c.json(answer);
  }

  const household = householdStub(c.env, c.var.household);
  const response = await household.sync(request, Date.now(), body.bytes.byteLength);
  return c.json(response);
}
