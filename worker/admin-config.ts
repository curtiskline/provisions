// The settings the admin web pages need, read in one place. Each is optional and the pages exist only
// when ALL of them are valid: a deployment that sets none (or gets one wrong) has no admin pages and
// behaves exactly as before. A bad value never means "open": it means "not configured".
import { isPlausibleHostname } from "../shared/hostname.ts";
import { isInvitableAddress } from "../shared/household-rules.ts";
import { parseAllowList } from "./allowlist.ts";
import type { Env } from "./env.ts";

export type AdminPagesConfig = {
  /** Lower-case host name the pages are served on. */
  host: string;
  /** `https://<team>.cloudflareaccess.com`, no trailing slash: the exact issuer of a valid token. */
  teamDomain: string;
  /** The audience tag of this Access application. */
  audience: string;
  /** Operator addresses, trimmed and lower-case. At least one. */
  emails: ReadonlySet<string>;
};

const MAX_AUDIENCE_LENGTH = 256;

/** `https://host` with no path, query, fragment, credentials or port; the trailing slash is dropped. */
export function parseTeamDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const bare =
    url.protocol === "https:" &&
    url.hostname !== "" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  // The team's own name under cloudflareaccess.com: another host (or the bare suffix) is not a team.
  const suffix = ".cloudflareaccess.com";
  const named = url.hostname.endsWith(suffix) && url.hostname.length > suffix.length;
  return bare && named ? `https://${url.hostname}` : null;
}

/** The valid operator addresses of a comma- or newline-separated list. Empty when none is valid. */
export function parseAdminEmails(raw: unknown): Set<string> {
  // parseAllowList trims, lower-cases and drops empty entries; it splits on commas only.
  const listed = typeof raw === "string" ? parseAllowList(raw.replace(/[\r\n]+/g, ",")) : new Set();
  const out = new Set<string>();
  for (const address of listed) if (isInvitableAddress(address)) out.add(address);
  return out;
}

/** The parsed settings, or null when the admin pages are not (fully and validly) configured. */
export function adminPagesConfig(
  env: Pick<Env, "ADMIN_HOST" | "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD" | "ADMIN_EMAILS">,
): AdminPagesConfig | null {
  const host = env.ADMIN_HOST;
  if (!isPlausibleHostname(host)) return null;
  const teamDomain = parseTeamDomain(env.ACCESS_TEAM_DOMAIN);
  if (teamDomain === null) return null;
  const audience = typeof env.ACCESS_AUD === "string" ? env.ACCESS_AUD.trim() : "";
  if (audience === "" || audience.length > MAX_AUDIENCE_LENGTH) return null;
  const emails = parseAdminEmails(env.ADMIN_EMAILS);
  if (emails.size === 0) return null;
  return { host, teamDomain, audience, emails };
}
