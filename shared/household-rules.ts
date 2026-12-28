// The rules for households that need no database: limits, what a household name and an invited
// address may look like. Pure, so the Worker and its tests share them.

import { isValidId, replaceControlCharacters } from "./value-rules.ts";

export const MAX_MEMBERS_PER_HOUSEHOLD = 10;
export const MAX_PENDING_INVITES_PER_HOUSEHOLD = 10;
export const MAX_INVITES_PER_HOUSEHOLD_PER_DAY = 10;
export const MAX_INVITES_PER_DEPLOYMENT_PER_DAY = 100;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a used, cancelled or expired invitation row is kept (the limits only look back 24 hours). */
export const INVITE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_HOUSEHOLD_NAME_LENGTH = 40;
/** The id of the first household a deployment ever makes (the one the single-household Worker used). */
export const FIRST_HOUSEHOLD_ID = "household";

export type HouseholdRole = "owner" | "member";

/** Letters, digits, spaces, an apostrophe, a hyphen and an ampersand. Nothing that could be markup, a path, a link or an invisible control. */
const NAME_CHARACTERS = /^[\p{L}\p{Nd} '’&-]+$/u;

/**
 * A household name as typed, cleaned: control characters become spaces, runs of whitespace one space,
 * trimmed, NFC. Null when the result is not 1 to MAX_HOUSEHOLD_NAME_LENGTH characters of the allowed kinds.
 */
export function cleanHouseholdName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = replaceControlCharacters(raw).replace(/\s+/gu, " ").trim().normalize("NFC");
  const length = Array.from(name).length;
  if (length < 1 || length > MAX_HOUSEHOLD_NAME_LENGTH) return null;
  return NAME_CHARACTERS.test(name) ? name : null;
}

/**
 * Trim and lower-case: exactly what `normalizeEmail` in worker/allowlist.ts does for a string. Anything
 * that is not a string becomes "", which is not an invitable address, so a caller that passes
 * untrusted input gets a refusal and never an exception.
 */
export function normalizeAddress(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

const LOCAL_PART = /^[a-z0-9._+-]{1,64}$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TOP_LABEL = /^[a-z]{2,}$/;

/**
 * Whether an already normalised address is one we will send an invitation to: ASCII only, one `@`, a
 * plain local part, a host of two or more dotted labels ending in letters, at most 254 characters.
 */
export function isInvitableAddress(normalized: unknown): normalized is string {
  if (typeof normalized !== "string" || normalized.length > 254) return false;
  const parts = normalized.split("@");
  if (parts.length !== 2) return false;
  const [local, host] = parts as [string, string];
  if (!LOCAL_PART.test(local)) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((label) => HOST_LABEL.test(label))) return false;
  return TOP_LABEL.test(labels[labels.length - 1] as string);
}

/** A household id is the app's plain ID: letters, digits, underscore and hyphen, 1 to 64 characters. */
export const isHouseholdId = isValidId;
