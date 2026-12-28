/**
 * The allow-list is the Worker secret ALLOWED_EMAILS: addresses separated by commas.
 * An address matches after trimming and lowercasing, nothing more: no plus-suffix or dot
 * normalisation, so "a+b@example.com" is a different address from "a@example.com".
 * The list is a SECONDARY gate: membership of a household decides who is in. See `listPermits`.
 */

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function parseAllowList(raw: string | undefined | null): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const email = normalizeEmail(part);
    if (email !== "") out.add(email);
  }
  return out;
}

export function isAllowed(raw: string | undefined | null, email: unknown): boolean {
  if (typeof email !== "string") return false;
  const normalized = normalizeEmail(email);
  return normalized !== "" && parseAllowList(raw).has(normalized);
}

/**
 * Whether the allow-list lets this address through. An EMPTY or unset list permits everyone: the
 * deployment has moved on to households and membership alone decides (a later release stops reading
 * the list, and deployments will delete the setting, so an empty list must never lock out or remove
 * anyone). A non-empty list permits exactly the addresses it names, as `isAllowed` does. This is
 * never enough on its own: every caller also tests the member row or a usable invitation.
 */
export function listPermits(raw: string | undefined | null, email: unknown): boolean {
  if (typeof email !== "string") return false;
  return parseAllowList(raw).size === 0 || isAllowed(raw, email);
}
