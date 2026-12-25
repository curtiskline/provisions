/**
 * The allow-list is the Worker secret ALLOWED_EMAILS: addresses separated by commas.
 * An address matches after trimming and lowercasing, nothing more: no plus-suffix or dot
 * normalisation, so "a+b@example.com" is a different address from "a@example.com".
 * An empty or missing list admits nobody.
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
