// Limits on what one sync request may carry, as constants and pure checks. The
// Worker refuses an oversize body before parsing it; the Durable Object applies
// the rest. The phone builds its requests inside the same limits.

import { MAX_IDS_PER_OP, type Op } from "./ops.ts";

export { MAX_IDS_PER_OP };

/** Stores a household may have at once (the built-in ones that are still live count). */
export const MAX_LIVE_STORES = 30;
/**
 * Stored rows of custom stores, removed ones included (they are never deleted). A built-in store's
 * row never counts and is never refused for this limit, so the table holds at most this many rows
 * plus one per built-in store.
 */
export const MAX_CUSTOM_STORE_ROWS = 500;
/** Bytes in one request body. */
export const MAX_REQUEST_BYTES = 256 * 1024;
/** Operations in one request. A longer queue goes in several requests, in order. */
export const MAX_OPERATIONS_PER_REQUEST = 100;
/** Bytes in one operation (as JSON). Real operations are well under 10 KB. */
export const MAX_OPERATION_BYTES = 16 * 1024;
/** Rows in a pull page when the client does not say, and the most a client may ask for. */
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 500;
/** The shortest admin token the Worker accepts and the admin tool will send. */
export const MIN_ADMIN_TOKEN_LENGTH = 32;
/** The server pulls a stamp's physical part back to now + this. */
export const MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000;
/** Room kept in a request body for everything except the operations. */
export const REQUEST_OVERHEAD_BYTES = 1024;

/** Length of `text` in UTF-8 bytes. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4; // a surrogate pair is one 4-byte character
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Size of a value as JSON, in bytes. Throws for a value JSON cannot carry. */
export function jsonBytes(value: unknown): number {
  return utf8Length(JSON.stringify(value));
}

/** Short reasons an operation is set aside before the reducer sees it. */
export type LimitProblem = "too-large" | "too-many-ids";

/**
 * Whether an operation breaks a limit. Cheap checks first: the ID counts read
 * only array lengths. `JSON.stringify` throws for a value JSON cannot carry;
 * the caller treats a throw as an invalid operation.
 */
export function operationLimitProblem(op: Op): LimitProblem | null {
  const ids = (op as { addIds?: unknown }).addIds;
  const targets = (op as { targets?: unknown }).targets;
  if (Array.isArray(ids) && ids.length > MAX_IDS_PER_OP) return "too-many-ids";
  if (Array.isArray(targets) && targets.length > MAX_IDS_PER_OP) return "too-many-ids";
  return jsonBytes(op) > MAX_OPERATION_BYTES ? "too-large" : null;
}

export type RequestRefusal =
  | { kind: "too-large"; maxBodyBytes: number }
  | { kind: "too-many-operations"; maxOperations: number };

/** Request-level limits. `bodyBytes` is the raw body length when the caller knows it. */
export function requestLimitRefusal(input: {
  bodyBytes?: number;
  operationCount: number;
}): RequestRefusal | null {
  if (input.bodyBytes !== undefined && input.bodyBytes > MAX_REQUEST_BYTES) {
    return { kind: "too-large", maxBodyBytes: MAX_REQUEST_BYTES };
  }
  if (input.operationCount > MAX_OPERATIONS_PER_REQUEST) {
    return { kind: "too-many-operations", maxOperations: MAX_OPERATIONS_PER_REQUEST };
  }
  return null;
}

/** The page size to use for a client's hint: the default, or the hint kept in range. */
export function pageSizeFor(hint: number | undefined): number {
  if (hint === undefined || !Number.isInteger(hint) || hint < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(hint, MAX_PAGE_SIZE);
}

// ---- the Claude connector (worker/connector*.ts, worker/household-connector.ts) ----------------

/** The most items one add_items call takes. More is refused before anything is applied. */
export const MAX_ITEMS_PER_ADD = 50;
/** The most names one find_items call takes. */
export const MAX_FIND_QUERIES = 25;
/** The most matches find_items returns for one name, and how many it returns when not told. */
export const MAX_FIND_PER_QUERY = 10;
export const DEFAULT_FIND_PER_QUERY = 5;
/** A hard ceiling on one name and one note in a call's input (a longer one makes the call an error). */
export const MAX_CONNECTOR_NAME_INPUT = 500;
export const MAX_CONNECTOR_NOTE_INPUT = 1000;
/**
 * A raw name longer than this is refused before any matching runs: the match-key rules are
 * quadratic on some long strings, and the app never reaches them with long text.
 */
export const MAX_RAW_NAME_LENGTH = 200;
/** The connector can add but not remove, so it stops adding when this many lines are open. */
export const MAX_OPEN_LINES_FOR_CONNECTOR = 500;
/** How much of a requested name is echoed back in a result. */
export const REQUESTED_SHOWN = 200;
/** A key's `last_used_at` is written at most this often (ms), to avoid a D1 write on every call. */
export const LAST_USED_INTERVAL_MS = 60 * 60 * 1000;

// ---- the admin web pages (worker/admin-pages.ts) ------------------------------------------------

/** The most bytes of a form post the admin pages read. More is refused before anything changes. */
export const MAX_ADMIN_FORM_BYTES = 16 * 1024;
/** The longest Access token (characters) the admin gate hands to the signature check; real ones are about 1 KiB. */
export const MAX_ACCESS_TOKEN_LENGTH = 8 * 1024;
/**
 * A ceiling on operator invitation requests in a day, enforced only by the admin web pages (the
 * command-line tool is not held to it) but counting every operator-made invitation row in the window,
 * void and cancelled ones included: it limits requests, not emails sent.
 */
export const MAX_PAGE_INVITES_PER_DAY = 30;
