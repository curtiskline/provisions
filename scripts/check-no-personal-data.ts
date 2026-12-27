// Fails when a tracked or staged file looks like personal data or a secret:
//  - by name and size: a CSV outside test/fixtures/, an oversized file, an environment file;
//  - by content (text files only): an email address that is not an example one, an absolute home
//    path, a private key, a long literal assigned to something called a secret, token, password, credential or API key, a
//    JSON Web Token,
//    and Cloudflare-style or Plunk-style keys.
// It reports the file, the line number and the KIND of match, never the matched text, so a real
// secret is not copied into a terminal log.
//
//   npm run check:data            checks every tracked file
//   npm run check:data -- --staged   checks only staged files (used by the pre-commit hook)
//
// A line that is a false positive can carry the marker `data-guard: ignore` in a comment. Files
// that exist to exercise this guard are listed in CONTENT_ALLOW_LIST.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type FileEntry = { path: string; size: number };

export const MAX_BYTES = 500 * 1024;

/** Files allowed to exceed MAX_BYTES (exact repo-relative paths). Keep this list tiny. */
export const SIZE_ALLOW_LIST: readonly string[] = ["package-lock.json"];

const ENV_FILE = /^\.env(\..+)?$/;
const DEV_VARS = /^\.dev\.vars(\..+)?$/;
const ENV_ALLOWED = new Set([".env.example", ".dev.vars.example"]);

/** The one CSV allowed outside test/fixtures/: the made-up import template (an exact path). */
export const CSV_ALLOWED: readonly string[] = ["docs/import-template.csv"];

export type Violation = { path: string; reason: string };

export function checkFiles(
  files: readonly FileEntry[],
  options: { maxBytes?: number; sizeAllowList?: readonly string[] } = {},
): Violation[] {
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const allow = options.sizeAllowList ?? SIZE_ALLOW_LIST;
  const violations: Violation[] = [];
  for (const { path, size } of files) {
    const normalized = path.replaceAll("\\", "/");
    const name = normalized.split("/").pop() ?? normalized;
    const lower = normalized.toLowerCase();
    if (
      lower.endsWith(".csv") &&
      !normalized.startsWith("test/fixtures/") &&
      !CSV_ALLOWED.includes(path)
    ) {
      violations.push({ path, reason: "CSV file outside test/fixtures/" });
    }
    const isEnv =
      (ENV_FILE.test(name) || DEV_VARS.test(name) || name === ".provisions.local.json") &&
      !ENV_ALLOWED.has(name);
    if (isEnv) violations.push({ path, reason: "environment or local configuration file" });
    if (size > maxBytes && !allow.includes(normalized)) {
      violations.push({ path, reason: `file is ${size} bytes, over the ${maxBytes} byte limit` });
    }
  }
  return violations;
}

// ---- content -----------------------------------------------------------------------------------

/** Skipped by the content scan: a lockfile is a long list of hashes and package names. */
export const CONTENT_SKIP: readonly string[] = ["package-lock.json"];

/** Files that hold fake personal data on purpose, to test this guard (exact repo-relative paths). */
export const CONTENT_ALLOW_LIST: readonly string[] = [
  "test/scripts/check-no-personal-data.test.ts",
];

/** Put this in a comment on a line to exempt that line. Use it rarely. */
export const IGNORE_MARKER = "data-guard: ignore";

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const BINARY_EXTENSION =
  /\.(png|jpe?g|gif|webp|ico|icns|pdf|woff2?|ttf|otf|eot|zip|gz|wasm|mp[34]|mov)$/i;

export type Finding = { path: string; line: number; kind: string };

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
const OK_EMAIL_DOMAINS = new Set(["example.com", "users.noreply.github.com"]);
/** Domains reserved for examples (RFC 2606), and their subdomains: no real mailbox or host. */
const RESERVED_DOMAIN = /(^|\.)example\.com$|\.(example|invalid|test|localhost)$/;
const OK_EMAILS = new Set(["noreply@anthropic.com"]);

const HOME_PATH = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([^/\\\s'"`:]+)/g;
/** Folder names after /Users/ or /home/ that name no person. */
const GENERIC_HOME = new Set([
  "name",
  "user",
  "username",
  "you",
  "me",
  "example",
  "runner",
  "shared",
]);

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
/**
 * The name may start only where a word starts. Without that, every position in a long run of
 * letters begins a new scan to the end of the run, which is quadratic on a minified line.
 */
const SECRET_NAMES =
  "BETTER_AUTH_SECRET|ADMIN_TOKEN|ALLOWED_EMAILS|PLUNK_API_KEY|EMAIL_FROM|[A-Za-z0-9_]*(?:token|secret|api[_-]?key|password|passwd|credential)[A-Za-z0-9_]*";
const SECRET_ASSIGNMENT = new RegExp(
  `(?<![A-Za-z0-9_])(?:${SECRET_NAMES})["']?\\s*[:=]\\s*["'\`]?([A-Za-z0-9_+/=-]{20,})(?![A-Za-z0-9_+/=.(-])`,
  "i",
);
/** A JSON Web Token: three dot-separated base64url parts, the first starting `eyJ` (`{"`). */
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/;
const CLOUDFLARE_KEY = /\bCF_[A-Z_]*|CLOUDFLARE_[A-Z_]*["']?\s*[:=]\s*["'`]?[A-Za-z0-9_-]{37,}/;
const PLUNK_KEY = /\b(?:sk|pk)_(?:live_|test_)?[A-Za-z0-9]{20,}\b/;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{30,}/;

/** A real-looking secret has digits and letters; a long identifier or a run of x's does not. */
const looksRandom = (value: string): boolean =>
  /\d/.test(value) && /[A-Za-z]/.test(value) && !PLACEHOLDER.test(value);
/** Values that say they are not real, as the tests' stand-in secrets do. */
const PLACEHOLDER = /not[-_]?real|fake|example|placeholder|dummy|changeme/i;

/** The kinds of problem on one line (no duplicates). */
function lineKinds(line: string): string[] {
  const kinds = new Set<string>();
  if (line.includes("@")) {
    for (const match of line.matchAll(EMAIL)) {
      const domain = (match[1] ?? "").toLowerCase();
      if (
        !OK_EMAIL_DOMAINS.has(domain) &&
        !RESERVED_DOMAIN.test(domain) &&
        !OK_EMAILS.has(match[0].toLowerCase())
      ) {
        kinds.add("email address");
      }
    }
  }
  if (line.includes("/Users/") || line.includes("/home/") || line.includes("\\Users\\")) {
    for (const match of line.matchAll(HOME_PATH)) {
      const name = (match[1] ?? "").toLowerCase();
      if (!/^[<{$%~]/.test(name) && !GENERIC_HOME.has(name)) kinds.add("absolute home path");
    }
  }
  if (PRIVATE_KEY.test(line)) kinds.add("private key");
  const assigned = SECRET_ASSIGNMENT.exec(line);
  if (assigned?.[1] !== undefined && looksRandom(assigned[1])) kinds.add("secret assignment");
  const cloudflare = CLOUDFLARE_KEY.exec(line);
  if (
    cloudflare !== null &&
    /[A-Za-z0-9_-]{37,}$/.test(cloudflare[0]) &&
    looksRandom(cloudflare[0])
  ) {
    kinds.add("Cloudflare key");
  }
  if (JWT.test(line)) kinds.add("JSON Web Token");
  if (PLUNK_KEY.test(line)) kinds.add("Plunk key");
  if (BEARER.test(line)) kinds.add("bearer token");
  return [...kinds];
}

/** Findings in one file's text. The text itself never leaves this function. */
export function scanContent(path: string, text: string): Finding[] {
  const normalized = path.replaceAll("\\", "/");
  if (CONTENT_SKIP.includes(normalized) || CONTENT_ALLOW_LIST.includes(normalized)) return [];
  if (BINARY_EXTENSION.test(normalized) || text.includes("\u0000")) return [];
  const findings: Finding[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string;
    if (line.includes(IGNORE_MARKER)) continue;
    for (const kind of lineKinds(line)) findings.push({ path, line: index + 1, kind });
  }
  return findings;
}

export function checkContents(files: readonly { path: string; text: string }[]): Finding[] {
  return files.flatMap((file) => scanContent(file.path, file.text));
}

function gitList(args: string[]): string[] {
  const out = execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\0").filter(Boolean);
}

function entriesFor(paths: string[]): FileEntry[] {
  const entries: FileEntry[] = [];
  for (const path of paths) {
    try {
      entries.push({ path, size: statSync(path).size });
    } catch {
      // Deleted or unreadable: nothing to disclose.
    }
  }
  return entries;
}

/** A file's text: what is staged for a commit, or what is on disk. Null for a file too big or gone. */
function textOf(path: string, staged: boolean): string | null {
  try {
    if (!staged) {
      if (statSync(path).size > MAX_TEXT_BYTES) return null;
      return readFileSync(path, "utf8");
    }
    const text = execFileSync("git", ["show", `:${path}`], {
      encoding: "utf8",
      maxBuffer: MAX_TEXT_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return text;
  } catch {
    return null;
  }
}

export function main(argv: string[]): number {
  const staged = argv.includes("--staged");
  const paths = staged
    ? gitList(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])
    : gitList(["ls-files", "-z"]);
  // A tracked-but-staged-deleted or untracked-new file is covered by --staged and ls-files.
  const violations = checkFiles(entriesFor(paths));
  const texts: { path: string; text: string }[] = [];
  for (const path of paths) {
    const text = textOf(path, staged);
    if (text !== null) texts.push({ path, text });
  }
  const findings = checkContents(texts);
  if (violations.length === 0 && findings.length === 0) return 0;
  console.error("Personal-data guard failed:");
  for (const v of violations) console.error(`  ${v.path}: ${v.reason}`);
  for (const f of findings) console.error(`  ${f.path}:${f.line}: ${f.kind}`);
  if (findings.length > 0) {
    console.error(`A false positive can carry the comment marker "${IGNORE_MARKER}" on its line.`);
  }
  console.error(
    "Do not commit these. If one was already pushed, treat it as disclosed: rewrite history and rotate any secret.",
  );
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
