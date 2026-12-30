// The deployer's admin tool. Plain Node 24 TypeScript, no dependencies:
//
//   node scripts/admin.ts init [--household <id>]
//   node scripts/admin.ts import <csv> [--timezone <zone>] [--dry-run] [--wipe] [--warm-up <trips>] [--report <file>] [--household <id>]
//   node scripts/admin.ts export [--out <file>] [--household <id>]
//   node scripts/admin.ts restore <export-file> [--household <id>]
//   node scripts/admin.ts check [--household <id>]
//   node scripts/admin.ts rekey [--household <id>]
//   node scripts/admin.ts households
//   node scripts/admin.ts members [--household <id>]
//   node scripts/admin.ts household create "<name>" <address> [<address>...]
//   node scripts/admin.ts household delete --household <id> [--yes]
//   node scripts/admin.ts household restore-to <time> | --bookmark <bookmark> [--household <id>] [--yes]
//   node scripts/admin.ts household new-epoch [--household <id>] [--yes]
//   node scripts/admin.ts invite <address> [--household <id>]
//   node scripts/admin.ts invite cancel <address> --yes [--household <id>]
//   node scripts/admin.ts member remove <address> --yes [--household <id>]
//   node scripts/admin.ts end-sessions <address>
//   node scripts/admin.ts sign-in-code <address>
//   node scripts/admin.ts link create
//   node scripts/admin.ts link list
//   node scripts/admin.ts link revoke <id> --yes
//   node scripts/admin.ts connector-key list [--household <id>]
//   node scripts/admin.ts connector-key revoke <address> [--household <id>]
//
// A deployment holds one or more households. A command that works on one household's data takes
// --household <id>; left out, it means the only household, and it is refused (listing the ids) when
// there are several. The household is chosen ONCE at the start of a command, and every request that
// command makes carries it, so one command can never mix households. end-sessions, sign-in-code,
// households, household create and the link commands are deployment-wide and refuse --household. connector-key list and
// revoke work on one household (a key is made by its member in the app; there is no create here).
// household delete REQUIRES --household, even when only one household exists.
//
// An invite link lasts 30 days and can start up to 10 households (the server fixes both). `link
// create` prints the link itself, the one command that ever does: the server keeps only a hash, so
// the link is shown once. `link list` shows ids, dates, uses and status, never a link. `link revoke`
// stops new uses (households already made stay) and needs --yes.
//
// Every command except `import --dry-run` talks to the deployment named by --url or PROVISIONS_URL
// (https only; plain http for localhost and 127.0.0.1) with the admin token from the owner-only
// token FILE ($XDG_CONFIG_HOME/provisions/admin-token, else ~/.config/provisions/admin-token),
// which is the recommended way, or from PROVISIONS_ADMIN_TOKEN. The token is never taken from a
// command-line argument, never printed, and scrubbed from every message this tool writes.
//
// Household data (the CSV, export files, the merge report) is never read from or written inside this
// repository. Files this tool writes go to a per-user data folder ($XDG_DATA_HOME/provisions, else
// ~/.local/share/provisions, mode 0700) with mode 0600, under a timestamped name, and never replace
// an existing file.
//
// Nothing the server or a file says is trusted: every answer is checked by shape before it is used
// or printed, every paging loop is bounded, and everything this tool prints passes through one
// output path that removes the token and replaces control characters (terminal escape sequences,
// clipboard writes, forged lines) with "?".
//
// A restore or import is validated in full, and every batch built, BEFORE the first request: a
// wipe never starts for a file the server would then refuse.
//
// Run it only yourself, against your own deployment; its output is not for pull requests or issues.
//
// The logic is in `main(argv, env, deps)`, which returns an exit code and writes through injected
// functions, so the tests drive it with a fake `fetch` and never touch a network.

import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  buildExportFile,
  CHECK_PAGE_ROWS,
  EXPORT_PAGE_ROWS,
  EXPORT_TABLES,
  type ExportFile,
  type ExportRows,
  ID_PATTERN,
  type ImportBatch,
  type ImportRows,
  MAX_FILE_ROWS,
  parseExportText,
  splitIntoBatches,
  validateRows,
} from "../shared/export-format.ts";
import { CHECK_PHASES } from "../shared/invariants.ts";
import { MIN_ADMIN_TOKEN_LENGTH } from "../shared/limits.ts";
import { DEFAULT_WARM_UP_TRIPS, formatReplay, replay } from "./import/replay.ts";
import { formatCounts, formatMergeReport, planImport } from "./import/tasks-csv.ts";

// ---- dependencies ------------------------------------------------------------------------------

export interface Deps {
  fetch: typeof fetch;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** The repository folder: nothing is read from or written inside it. */
  repoRoot: string;
  /** Writes ALL of `text` to an open file and forces it to disk before returning. */
  writeFd: (fd: number, text: string) => void;
}

const defaultDeps = (): Deps => ({
  fetch: (input, init) => fetch(input, init),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  now: () => new Date(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  repoRoot: resolve(import.meta.dirname, ".."),
  // writeFileSync on a descriptor loops until every byte is written (a plain writeSync may write
  // less than it was given); fsync makes the bytes durable before a wipe is allowed to start.
  writeFd: (fd, text) => {
    writeFileSync(fd, text);
    fsyncSync(fd);
  },
});

/** A failure whose message is safe to show (it never carries household content or the token). */
export class ToolError extends Error {}

type Env = Record<string, string | undefined>;

const USAGE = `Usage: node scripts/admin.ts <command> [options]

  init
  import <csv> [--timezone <zone>] [--dry-run] [--wipe] [--warm-up <trips>] [--report <file>]
  export [--out <file>]
  restore <export-file>
  check
  rekey
  households
  household create "<name>" <address> [<address>...]
  household delete --household <id> --yes
  household restore-to <time> --yes
  household restore-to --bookmark <bookmark> --yes
  household new-epoch --yes
  members
  invite <address>
  invite cancel <address> --yes
  member remove <address> --yes
  end-sessions <address>
  sign-in-code <address>
  link create
  link list
  link revoke <id> --yes
  connector-key list
  connector-key revoke <address>

Common: --url <deployment URL> (or PROVISIONS_URL).

Household: init, import, export, restore, check, rekey, members, invite, member remove,
connector-key list, connector-key revoke, household delete, household restore-to and household new-epoch work on one household. Pass
--household <id> (ids are listed by the households command) to choose it; left out, the
deployment's only household is used, and the command stops and lists the ids when there are
several. end-sessions, sign-in-code, households, household create and the link commands are
deployment-wide and refuse --household. import --dry-run sends nothing and ignores the choice.

invite records an invitation and emails it (when the server has APP_URL set and email is not
switched off); the person opens the site and signs in with that address. It works only for a
household with no members (to get its first person in, for example after the owner's invitation
expired): the members of a household invite from Settings in the app, and invite says so. It says
when the email did not go out, and then you tell the person yourself. household create makes a
household, readies its list and invites the addresses you give (the first becomes its owner); at
most 10 addresses.
member remove deletes the member's account, sessions and connector key, so it refuses to run without
--yes. invite cancel withdraws the address's pending invitations in that household (also with --yes).
An invited address (not yet a member) can be sent only 3 sign-in codes a day, which a stranger or
the invitee can use up; invite and household create give each address they invite a fresh allowance,
so "invite cancel <address> --yes" then "invite <address>" is the way out (the other is
ADMIN_SIGN_IN_CODES=on on the server, then sign-in-code).

household delete DELETES a household for good: its list, every member's account, sessions and
connector keys, and its invitations. EXPORT FIRST (export --household <id>), because nothing brings
it back. It needs --household <id> (never "the only household") and --yes; without --yes it only
shows what would be deleted. Running it again after a failure is safe.

household restore-to puts ONE household's list and history back to an earlier moment, using
Cloudflare's point-in-time recovery (the last 30 days). <time> is an ISO 8601 date and time WITH an
offset or Z, such as 2026-12-24T14:00:00-07:00 (a time without one is refused: this tool will not guess
your time zone). Everything that household changed since then is GONE from the server, so EXPORT
FIRST (export --household <id>). It restores ONE household's list and history and does not touch
accounts, members, invitations or connector keys, nor any other household. When the restore is done
the household gets a new epoch (phones then drop their copy and pull the restored list on their next
sync; changes a phone had not sent yet are kept and sent on top of it), the tool prints the exact
command that UNDOES it (keep that line; it carries --yes, so it runs at once when pasted), then runs
the check. It needs --yes (without it, it only
shows what would happen). --bookmark restores to a saved point: a bookmark belongs to the household
it was printed for, so use only one printed for this household. --household is optional when there
is only one household.

household new-epoch only gives a household a new epoch (needs --yes): use it when a restore went
through but its last step did not, so that phones fetch the list afresh. The list is not changed.

While ALLOWED_EMAILS is set it is a gate on top of membership: an address not on it is refused,
nothing is deleted. members marks the people and invitations it blocks; remove them (member remove,
invite cancel) before deleting the list.

link create makes an invite link: whoever opens it enters an address and a household name, signs
in with the usual emailed code and owns the new household. It lasts 30 days and can start up to
10 households (a household counts as used when it is made, even if the person never signs in). The
link is printed once, by link create only; the server keeps just a hash, so make another if it is
lost. It needs APP_URL set on the server. link list shows the newest links: id, when made, when it
expires, uses and status (active, expired, used-up or revoked), never a link. link revoke <id> --yes
stops new uses of a link (ids are in link list); households already made from it stay.

sign-in-code only works while the server's ADMIN_SIGN_IN_CODES setting is on.

Against a server older than this tool (before households), init, import, export, restore, check and
rekey still work, without a household; households, household, members, invite and member remove say
the server is too old.

The admin token: keep it in the token FILE ~/.config/provisions/admin-token (mode 600, in a folder
only you can write, one line). That is the recommended way. PROVISIONS_ADMIN_TOKEN also works, but
an environment variable is visible to every process you start. The token is never accepted on the
command line.

The address you give sign-in-code, end-sessions and connector-key revoke is part of the command
line, so it appears in your shell history. Connector keys are made by each member in the app
(Settings, Connect Claude); this tool lists and revokes them and never sees one.
`;

const CLOUD_REMINDER =
  "Reminder: keep this file out of cloud-synced folders (iCloud Drive, Dropbox, OneDrive, Google Drive).";

// ---- limits on what the server can make this tool do -------------------------------------------

/**
 * The most bytes read from one answer. A page of 200 rows is about 60 to 120 KB in practice (a row
 * is a few hundred bytes); even 200 rows of 80 KB each, far past anything a household produces,
 * fit. 16 MiB is therefore about a hundred times a normal page, and still small enough that a
 * hostile or broken server cannot make the tool buffer something huge.
 */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** The most pages one export or check may read (a page is 100 to 200 rows; the row cap is lower). */
export const MAX_PAGES = 10_000;
/** The most wipe calls in one run, and the most rows it may report deleted. */
export const MAX_WIPE_CALLS = 10_000;
export const MAX_WIPE_ROWS = 5_000_000;
/** The biggest input file (CSV or export) the tool will read. */
export const MAX_INPUT_BYTES = 256 * 1024 * 1024;

// ---- what may be printed -----------------------------------------------------------------------

/**
 * C0 and C1 controls except newline, DEL, the bidirectional and zero-width controls
 * (U+200B-U+200F, U+202A-U+202E, U+2066-U+2069) and the line and paragraph separators.
 */
const UNSAFE_TEXT =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Text safe to show or save as a report: unsafe characters become "?". */
export const printable = (text: string): string => text.replace(UNSAFE_TEXT, "?");

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** An ID from the server, for printing: only IDs in the app's alphabet are shown. */
const shownId = (value: unknown): string =>
  typeof value === "string" && ID_PATTERN.test(value) ? value : "<invalid id>";

const KIND = /^[a-z-]{1,40}$/;
const CODE = /^\d{4,10}$/;

// ---- paths -------------------------------------------------------------------------------------

const homeOf = (env: Env): string => env.HOME || homedir();

/**
 * True when `target` is the folder `root` or anywhere under it. Both must be real paths. A sibling
 * whose name merely starts with two dots ("..data") is NOT outside: only ".." itself is.
 */
export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return !outside;
}

/** Path segments that mean "synced to a cloud service". Cheap and exact; not exhaustive. */
const CLOUD_SEGMENTS = [
  ["Library", "Mobile Documents"],
  ["Library", "CloudStorage"],
];
const CLOUD_FOLDERS = /^(Dropbox|OneDrive.*|iCloud Drive.*|Google Drive.*|Box Sync|Box)$/;

function cloudSynced(real: string): boolean {
  const parts = real.split(sep);
  if (parts.some((part) => CLOUD_FOLDERS.test(part))) return true;
  return CLOUD_SEGMENTS.some((pair) =>
    parts.some((part, i) => part === pair[0] && parts[i + 1] === pair[1]),
  );
}

/**
 * The real path, with the case the disk stores: on a case-insensitive volume (the macOS default)
 * "/Repo/x" and "/repo/x" are one file, and only the native realpath says which spelling is real.
 */
const realPath = (path: string): string => realpathSync.native(path);

function realRoot(deps: Deps): string {
  return realPath(deps.repoRoot);
}

/** The real path of a file to READ. Refused when it is missing or inside the repository. */
function readablePath(file: string, deps: Deps): string {
  let real: string;
  try {
    real = realPath(resolve(file));
  } catch {
    throw new ToolError("that file does not exist or cannot be read");
  }
  if (isInside(realRoot(deps), real)) {
    throw new ToolError(
      "refusing to read household data from inside the repository; move the file outside it",
    );
  }
  const info = statSync(real);
  if (!info.isFile()) throw new ToolError("that path is not a file");
  if (info.size > MAX_INPUT_BYTES) throw new ToolError("that file is too large to read");
  return real;
}

/** Makes (if needed) and checks the default per-user data folder. */
function dataDir(env: Env, deps: Deps): string {
  const base =
    env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : join(homeOf(env), ".local", "share");
  const dir = join(base, "provisions");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = realPath(dir);
  if (isInside(realRoot(deps), real)) {
    throw new ToolError("the data folder is inside the repository; set XDG_DATA_HOME elsewhere");
  }
  const mode = statSync(real).mode;
  if ((mode & 0o077) !== 0) {
    throw new ToolError("the data folder is accessible to other users; run chmod 700 on it");
  }
  return real;
}

/**
 * Creates a NEW file (never replacing one) with mode 0600, writes ALL the text and forces it to
 * disk. `file` is an explicit path, or undefined for the default folder with a timestamped name.
 * Returns the path. A file that could not be written completely is removed and is an error, so a
 * caller never goes on (for instance to a wipe) believing a copy exists.
 */
function writeNewFile(
  file: string | undefined,
  stem: string,
  text: string,
  env: Env,
  deps: Deps,
): string {
  const stamp = deps
    .now()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const candidates: string[] = [];
  let directory: string;
  if (file === undefined) {
    directory = dataDir(env, deps);
    candidates.push(join(directory, `${stem}-${stamp}.json`));
    for (let n = 2; n <= 20; n++) candidates.push(join(directory, `${stem}-${stamp}-${n}.json`));
  } else {
    const absolute = resolve(file);
    try {
      directory = realPath(dirname(absolute));
    } catch {
      throw new ToolError("the folder for that output file does not exist");
    }
    candidates.push(join(directory, basename(absolute)));
  }
  const root = realRoot(deps);
  if (isInside(root, directory) || candidates.some((candidate) => isInside(root, candidate))) {
    throw new ToolError(
      "refusing to write household data inside the repository; choose a folder outside it",
    );
  }
  if (cloudSynced(directory)) {
    throw new ToolError("refusing to write household data into a cloud-synced folder");
  }
  for (const candidate of candidates) {
    let fd: number;
    try {
      // "wx": create only, and never follow a link at the final component. The mode is set at creation.
      fd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new ToolError("could not create the output file");
    }
    try {
      deps.writeFd(fd, text);
    } catch {
      closeSync(fd);
      try {
        unlinkSync(candidate);
      } catch {
        // nothing more can be done
      }
      throw new ToolError("could not write the output file completely");
    }
    closeSync(fd);
    return candidate;
  }
  throw new ToolError("refusing to overwrite an existing file");
}

// ---- token and target --------------------------------------------------------------------------

/** One trailing line break is trimmed; anything else that is whitespace is refused. */
function cleanToken(raw: string): string {
  const token = raw.replace(/\r?\n$/, "");
  if (/\s/.test(token)) {
    throw new ToolError(
      "the admin token contains a space or line break; it must be one line with nothing else on it",
    );
  }
  if (token.length < MIN_ADMIN_TOKEN_LENGTH) {
    throw new ToolError(`the admin token must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters`);
  }
  return token;
}

function readToken(env: Env): string {
  const fromEnv = env.PROVISIONS_ADMIN_TOKEN;
  if (fromEnv) return cleanToken(fromEnv);
  const base =
    env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : join(homeOf(env), ".config");
  const file = join(base, "provisions", "admin-token");
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(file);
  } catch {
    throw new ToolError(
      "no admin token: create ~/.config/provisions/admin-token (mode 600) or set PROVISIONS_ADMIN_TOKEN",
    );
  }
  if (!info.isFile()) throw new ToolError("the admin token path is not a file");
  if ((info.mode & 0o077) !== 0) {
    throw new ToolError("the admin token file is readable by others; run chmod 600 on it");
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new ToolError("the admin token file belongs to another user");
  }
  // Anyone who can write the folder can swap the file for another.
  if ((statSync(dirname(file)).mode & 0o022) !== 0) {
    throw new ToolError(
      "the folder holding the admin token file is writable by others; run chmod 700 on it",
    );
  }
  return cleanToken(readFileSync(file, "utf8"));
}

export function parseTarget(text: string | undefined): URL {
  if (!text) throw new ToolError("no deployment: pass --url or set PROVISIONS_URL");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ToolError("the deployment URL is not a valid URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ToolError("the deployment must be an https URL (http is allowed only for localhost)");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ToolError("the deployment URL must not contain credentials");
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    throw new ToolError("the deployment URL must be just the origin, such as https://example.com");
  }
  return url;
}

// ---- the HTTP client ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
interface Reply {
  status: number;
  body: Json;
  /** The household the request was scoped to, when it was (so a refusal can say which). */
  household?: string;
}

/** The body as text, never holding more than `max` bytes. */
async function readText(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel();
    throw new ToolError("the server's answer is larger than this tool will read");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new ToolError("the server's answer is larger than this tool will read");
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

class Client {
  private readonly base: URL;
  private readonly token: string;
  private readonly deps: Deps;
  private readonly household: string | undefined;
  /** The household was named by the operator (--household), not chosen as the only one. */
  private readonly named: boolean;
  constructor(base: URL, token: string, deps: Deps, household?: string, named = false) {
    this.base = base;
    this.token = token;
    this.deps = deps;
    this.household = household;
    this.named = named;
  }

  /** A client whose every request carries ?household=<id>: a command cannot send one without it. */
  forHousehold(id: string, named = false): Client {
    return new Client(this.base, this.token, this.deps, id, named);
  }

  /** The deployment's origin, such as https://list.example.com. */
  get origin(): string {
    return this.base.origin;
  }

  /** The household every request of this client is scoped to, if any. */
  get householdId(): string | undefined {
    return this.household;
  }

  /** POSTs JSON. Network failures and 5xx answers are retried (the calls are all safe to repeat). */
  async post(path: string, body: unknown, retries = 3): Promise<Reply> {
    const url = new URL(path, this.base);
    if (this.household !== undefined) url.searchParams.set("household", this.household);
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.deps.fetch(url, {
          method: "POST",
          redirect: "error", // never follow a redirect: the token must go to this host only
          headers: {
            authorization: `Bearer ${this.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        if (attempt < retries) {
          await this.deps.sleep(500 * 2 ** attempt);
          continue;
        }
        const name = error instanceof Error ? error.name : "error";
        throw new ToolError(`could not reach the server (${name})`);
      }
      let parsed: Json = {};
      try {
        const value: unknown = JSON.parse(await readText(response, MAX_RESPONSE_BYTES));
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          parsed = value as Json;
        }
      } catch (error) {
        if (error instanceof ToolError) throw error;
        // not JSON: treated as an empty body
      }
      if (response.status >= 500 && attempt < retries) {
        await this.deps.sleep(500 * 2 ** attempt);
        continue;
      }
      return {
        status: response.status,
        body: parsed,
        ...(this.household !== undefined && this.named ? { household: this.household } : {}),
      };
    }
  }

  /** Like `post` but a non-200 answer is an error naming the status and a short error code. */
  async call(path: string, body: unknown, retries = 3): Promise<Json> {
    const reply = await this.post(path, body, retries);
    if (reply.status === 200) return reply.body;
    throw new ToolError(failure(reply));
  }
}

const NO_SUCH_HOUSEHOLD =
  "There is no household with that id. Run the households command to see the ids.";
const SERVER_TOO_OLD_FOR_ID = (id: string | undefined): string =>
  id === undefined
    ? SERVER_TOO_OLD
    : "This server is older than this tool and has no households, so --household cannot apply; run the command again without --household. Nothing was changed.";
const SERVER_TOO_OLD =
  "This server is older than this tool and has no households yet; deploy the current version first. Nothing was changed.";
const SERVER_LACKS_COMMAND = (command: string): string =>
  `This server has households but does not know the ${command} command: it is older than this tool. Deploy the current version first. Nothing was changed.`;
const DELETE_GONE =
  "There is no household with that id: it was already deleted, or it never existed. Nothing was changed.";
const NO_HOUSEHOLD =
  'There is no household yet. Make one with: household create "<name>" <address> [<address>...], then run this again. (A deployment upgraded from one household makes its first from ALLOWED_EMAILS.)';

/** A message for a refused call: the status and the server's short code, nothing else it sent. */
function failure(reply: Reply): string {
  const code = typeof reply.body.error === "string" ? reply.body.error : "";
  const safe = /^[a-z_]{1,40}$/.test(code) ? ` (${code})` : "";
  if (reply.status === 401) return "the server refused the admin token (401)";
  if (reply.status === 404 && code === "no_household") {
    return reply.household === undefined ? NO_HOUSEHOLD : NO_SUCH_HOUSEHOLD;
  }
  if (reply.status === 404)
    return "the server has no admin routes here, or the admin token is not set there (404)";
  if (reply.status === 409 && code === "wipe_incomplete") {
    return "an earlier wipe did not finish; run the same command again with --wipe to finish it";
  }
  return `the server answered ${reply.status}${safe}`;
}

// ---- commands ----------------------------------------------------------------------------------

interface Context {
  client: () => Client;
  say: (...lines: string[]) => void;
  env: Env;
  deps: Deps;
}

const BATCH_REPORT_EVERY = 10;

const MAX_HOUSEHOLDS_READ = 10_000;
const MAX_MEMBERS_READ = 10_000;
const MAX_LINKS_READ = 1_000;

interface HouseholdRow {
  id: string;
  name: string;
  createdAt: number;
  memberCount: number;
}

/** The answer to the `households` route, checked by shape. */
function householdsOf(answer: Json): HouseholdRow[] {
  const bad = () => new ToolError("unexpected answer to a households request");
  const { households } = answer;
  if (!Array.isArray(households) || households.length > MAX_HOUSEHOLDS_READ) throw bad();
  return households.map((entry: unknown): HouseholdRow => {
    const row = (typeof entry === "object" && entry !== null ? entry : {}) as Json;
    const { id, name, createdAt, memberCount } = row;
    if (
      typeof id !== "string" ||
      !ID_PATTERN.test(id) ||
      typeof name !== "string" ||
      name.length > 200 ||
      shownDate(createdAt) === null ||
      !isCount(memberCount)
    ) {
      throw bad();
    }
    return { id, name, createdAt: createdAt as number, memberCount };
  });
}

/**
 * Chooses the household ONCE for a command and returns a context whose client sends
 * ?household=<id> on every request. The given id is used as is; otherwise the deployment's only
 * household is. Nothing is resolved again mid-command: a command that calls another (restore calls
 * check) passes this context along.
 */
async function scoped(ctx: Context, opts: Options, needsHouseholds = false): Promise<Context> {
  let id = opts.household;
  const reply = await ctx.client().post("/api/admin/households", {});
  // A server from before households has no such route and answers a plain 404 (not the JSON
  // `no_household`, and not a 401). With no --household the commands that exist on it go on without
  // one, so the operator can export and check just before deploying. With --household the operator
  // asked for a household that server cannot have, and it would ignore the id and act on its only
  // data (a wipe included), so nothing else is sent.
  if (reply.status === 404 && reply.body.error === "not_found") {
    if (needsHouseholds || id !== undefined) throw new ToolError(SERVER_TOO_OLD_FOR_ID(id));
    return ctx;
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  if (id === undefined) {
    const list = householdsOf(reply.body);
    if (list.length === 0) throw new ToolError(NO_HOUSEHOLD);
    if (list.length > 1) {
      throw new ToolError(
        [
          "There is more than one household; say which with --household <id>:",
          ...list.map((row) => `  ${shownId(row.id)}  ${row.name}`),
        ].join("\n"),
      );
    }
    id = (list[0] as HouseholdRow).id;
  }
  const chosen = id;
  let client: Client | undefined;
  return {
    ...ctx,
    client: () => {
      client ??= ctx.client().forHousehold(chosen, opts.household !== undefined);
      return client;
    },
  };
}

/** Cuts rows into batches (every one within the request limit) or says which row cannot be sent. */
function buildBatches(rows: Partial<ImportRows>): ImportBatch[] {
  const split = splitIntoBatches(rows);
  if (!split.ok) throw new ToolError(`${split.error}; nothing was sent`);
  return split.value;
}

async function sendBatches(ctx: Context, batches: ImportBatch[]): Promise<void> {
  let done = 0;
  for (const batch of batches) {
    const answer = await ctx.client().call("/api/admin/import/batch", batch);
    if (typeof answer.counts !== "object" || answer.counts === null) {
      throw new ToolError("unexpected answer to a batch");
    }
    done += 1;
    if (done % BATCH_REPORT_EVERY === 0 || done === batches.length) {
      ctx.say(`  sent ${done} of ${batches.length} batches`);
    }
  }
}

/** Begins an import, wiping first when asked (repeating the call until the wipe is done). */
async function begin(ctx: Context, wipe: boolean): Promise<void> {
  if (!wipe) {
    const reply = await ctx.client().post("/api/admin/import/begin", {});
    if (reply.status === 409 && reply.body.error === "has_data") {
      throw new ToolError(
        "the household already holds data; to replace it use --wipe (an export is taken first)",
      );
    }
    if (reply.status !== 200) throw new ToolError(failure(reply));
    return;
  }
  let removed = 0;
  for (let calls = 0; calls < MAX_WIPE_CALLS; calls++) {
    const answer = await ctx.client().call("/api/admin/import/begin", { wipe: true });
    const { deleted, more } = answer;
    if (!isCount(deleted) || typeof more !== "boolean") {
      throw new ToolError("unexpected answer to a wipe call");
    }
    removed += deleted;
    if (removed > MAX_WIPE_ROWS) throw new ToolError("the server reports deleting too many rows");
    if (!more) {
      ctx.say(`  wiped ${removed} rows`);
      return;
    }
    if (deleted === 0) {
      throw new ToolError("the server says rows remain but deleted none; stopping the wipe");
    }
  }
  throw new ToolError("the wipe did not finish");
}

async function finish(ctx: Context): Promise<void> {
  const answer = await ctx.client().call("/api/admin/import/finish", {});
  if (typeof answer.epoch !== "string") throw new ToolError("unexpected answer to finish");
}

const STATES = ["empty", "importing", "ready"] as const;
type State = (typeof STATES)[number];

async function status(ctx: Context): Promise<{ hasData: boolean; wiping: boolean }> {
  const answer = await ctx.client().call("/api/admin/status", {});
  if (!STATES.includes(answer.state as State) || typeof answer.hasData !== "boolean") {
    throw new ToolError("unexpected answer to a status request");
  }
  return { hasData: answer.hasData, wiping: answer.wiping === true };
}

/** An export page's header, checked by shape. */
function pageHeader(page: Json): { state: State; epoch: string; sequence: number } {
  const { state, epoch, sequence } = page;
  if (
    !STATES.includes(state as State) ||
    typeof epoch !== "string" ||
    epoch.length > 128 ||
    !isCount(sequence)
  ) {
    throw new ToolError("unexpected answer to an export page");
  }
  return { state: state as State, epoch, sequence };
}

/** A cursor the server handed back: a known table and a short string. */
function exportCursor(value: unknown): { table: (typeof EXPORT_TABLES)[number]; after: string } {
  const cursor = value as { table?: unknown; after?: unknown } | null;
  if (
    typeof cursor !== "object" ||
    cursor === null ||
    !EXPORT_TABLES.includes(cursor.table as (typeof EXPORT_TABLES)[number]) ||
    typeof cursor.after !== "string" ||
    cursor.after.length > 400
  ) {
    throw new ToolError("unexpected answer to an export page");
  }
  return cursor as { table: (typeof EXPORT_TABLES)[number]; after: string };
}

/** Reads every table, page by page, retrying while the data changes underneath. */
async function exportAll(ctx: Context): Promise<ExportFile> {
  const client = ctx.client();
  for (let attempt = 0; attempt < 4; attempt++) {
    // A server that predates stores has no stores page: the export then ends after purchases and
    // `stores` stays empty, which is true of that server.
    const rows: ExportRows = { items: [], pointers: [], adds: [], purchases: [], stores: [] };
    let first: { state: State; epoch: string; sequence: number } | null = null;
    let last = 0;
    let consistent = true;
    let total = 0;
    let cursor: { table: (typeof EXPORT_TABLES)[number]; after: string } = {
      table: "items",
      after: "",
    };
    const sent = new Set<string>();
    for (let pages = 0; ; pages++) {
      if (pages >= MAX_PAGES) throw new ToolError("the export has too many pages; stopping");
      sent.add(JSON.stringify(cursor));
      const page = await client.call("/api/admin/export", { cursor });
      const here = pageHeader(page);
      if (first === null) first = here;
      else if (
        here.state !== first.state ||
        here.epoch !== first.epoch ||
        here.sequence !== first.sequence
      ) {
        consistent = false;
        break;
      }
      last = here.sequence;
      if (
        page.table !== cursor.table ||
        !Array.isArray(page.rows) ||
        page.rows.length > EXPORT_PAGE_ROWS
      ) {
        throw new ToolError("unexpected answer to an export page");
      }
      total += page.rows.length;
      if (total > MAX_FILE_ROWS) throw new ToolError("the export has too many rows; stopping");
      (rows[cursor.table] as unknown[]).push(...page.rows);
      if (page.next === null) break;
      const next = exportCursor(page.next);
      if (
        sent.has(JSON.stringify(next)) ||
        EXPORT_TABLES.indexOf(next.table) < EXPORT_TABLES.indexOf(cursor.table)
      ) {
        throw new ToolError("the server's export cursor did not advance; stopping");
      }
      cursor = next;
    }
    if (consistent && first !== null) {
      return buildExportFile({
        exportedAt: ctx.deps.now().toISOString(),
        epoch: first.epoch,
        state: first.state,
        sequenceStart: first.sequence,
        sequenceEnd: last,
        rows,
      });
    }
    ctx.say("  the data changed while it was being read; reading again");
    await ctx.deps.sleep(1000);
  }
  throw new ToolError("the data kept changing while it was being read; try again later");
}

const countLine = (rows: ExportRows) =>
  `${rows.items.length} items, ${rows.pointers.length} pointers, ${rows.adds.length} adds, ${rows.purchases.length} purchases, ${rows.stores.length} stores`;

/** Whether text would pass a restore: the whole file validated, and every batch buildable. */
function restorable(text: string, now: number): boolean {
  const parsed = parseExportText(text, now);
  return parsed.ok && splitIntoBatches(parsed.value.rows).ok;
}

/** Exports to a file and reports whether the file would pass restore validation. */
async function exportToFile(
  ctx: Context,
  out: string | undefined,
): Promise<{ path: string; valid: boolean }> {
  const file = await exportAll(ctx);
  const text = `${JSON.stringify(file)}\n`;
  const valid = restorable(text, ctx.deps.now().getTime());
  const path = writeNewFile(out, "provisions-export", text, ctx.env, ctx.deps);
  ctx.say(`Exported ${countLine(file.rows)} to ${path}`);
  ctx.say(CLOUD_REMINDER);
  if (!valid) ctx.say("WARNING: this export would not pass restore validation.");
  return { path, valid };
}

/**
 * Before any wipe: when the rows to send include a store row, asks the server for its first stores
 * page. A server from before stores refuses that table (400); then nothing has been changed and the
 * run stops. Every path that wipes calls this first, and only this function asks.
 */
async function requireStoresSupport(ctx: Context, stores: readonly unknown[]): Promise<void> {
  if (stores.length === 0) return;
  const reply = await ctx.client().post("/api/admin/export", {
    cursor: { table: "stores", after: "" },
  });
  if (reply.status === 400) {
    throw new ToolError(
      "this file holds stores, but the server is older than this tool and cannot hold them; deploy the current version first, then run this again. Nothing was changed.",
    );
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  if (reply.body.table !== "stores" || !Array.isArray(reply.body.rows)) {
    throw new ToolError("unexpected answer to an export page");
  }
}

/** The safety export before a wipe. Refuses to go on when the export is not restorable. */
async function exportBeforeWipe(ctx: Context): Promise<void> {
  const { hasData, wiping } = await status(ctx);
  if (!hasData) return;
  if (wiping) {
    // What is left is the remainder of a household whose safety export was taken when this wipe began.
    ctx.say(
      "An earlier wipe did not finish; its safety export was taken then. Continuing the wipe.",
    );
    return;
  }
  ctx.say("The household holds data; exporting it before the wipe.");
  const { valid } = await exportToFile(ctx, undefined);
  if (!valid) throw new ToolError("stopping: the safety export is not restorable");
}

async function cmdImport(base: Context, args: string[], opts: Options): Promise<number> {
  let ctx = base;
  const [csv] = args;
  if (csv === undefined || args.length !== 1) throw new UsageError("import takes one CSV file");
  const warmUp = opts["warm-up"] === undefined ? DEFAULT_WARM_UP_TRIPS : Number(opts["warm-up"]);
  if (!Number.isInteger(warmUp) || warmUp < 0)
    throw new UsageError("--warm-up must be a whole number");

  const text = readFileSync(readablePath(csv, ctx.deps), "utf8");
  const planned = await planImport(text, {
    ...(opts.timezone === undefined ? {} : { timeZone: opts.timezone }),
    now: ctx.deps.now().getTime(),
  });
  if (!planned.ok) throw new ToolError(planned.error);
  const plan = planned.value;
  if (plan.report.layout === "simple" && opts.timezone !== undefined) {
    ctx.say("--timezone has no effect on a simple file: its dates are used as written.");
  }
  const merge = formatMergeReport(plan.report);
  const trips = formatReplay(replay(plan, { warmUpTrips: warmUp }));

  // Everything the server will check, over the whole plan, before the first request.
  const rows: ImportRows = {
    items: plan.items,
    pointers: [],
    adds: [],
    purchases: plan.purchases,
    stores: [],
    ops: plan.ops,
  };
  const checked = validateRows(
    rows as unknown as Record<string, unknown>,
    "plan",
    ctx.deps.now().getTime(),
  );
  const split = checked.ok ? splitIntoBatches(checked.value) : checked;
  const problem = split.ok ? null : split.error;
  // Rows were read but none became an item: everything was skipped. (A header-only file is left alone.)
  const nothing = plan.report.rowsRead > 0 && plan.items.length === 0;

  if (opts.report !== undefined) {
    const path = writeNewFile(
      opts.report,
      "provisions-report",
      `${printable(merge.join("\n"))}\n`,
      ctx.env,
      ctx.deps,
    );
    ctx.say(`Merge report written to ${path}`);
  }
  if (opts["dry-run"]) {
    // A dry run sends nothing at all: no token is read and no network call is made.
    for (const line of [...merge, "", ...trips]) ctx.say(line);
    if (problem !== null) {
      ctx.say("", `WARNING: the server would refuse this import (${problem}).`);
    }
    if (nothing) ctx.say("", "nothing in this file can be imported");
    ctx.say("", "Dry run: nothing was sent.");
    return problem === null && !nothing ? 0 : 1;
  }
  if (!split.ok) {
    throw new ToolError(
      `the import would be refused by the server (${split.error}); nothing was sent`,
    );
  }

  for (const line of formatCounts(plan.report)) ctx.say(line);
  if (nothing) throw new ToolError("nothing in this file can be imported");
  ctx = await scoped(base, opts);
  if (opts.wipe) {
    await requireStoresSupport(ctx, rows.stores);
    await exportBeforeWipe(ctx);
  }
  await begin(ctx, opts.wipe === true);
  await sendBatches(ctx, split.value);
  await finish(ctx);
  ctx.say("Import finished. Run the check command to verify the data.");
  return 0;
}

/** Makes a fresh deployment ready with an empty list; running it again changes nothing. */
async function cmdInit(base: Context, args: string[], opts: Options): Promise<number> {
  if (args.length > 0) throw new UsageError("init takes no arguments");
  const ctx = await scoped(base, opts);
  const reply = await ctx.client().post("/api/admin/init", {});
  if (reply.status === 200) {
    if (typeof reply.body.created !== "boolean") throw new ToolError("unexpected answer to init");
    ctx.say(reply.body.created ? "Set up: the list is ready and empty." : "Already set up.");
    return 0;
  }
  const { error } = reply.body;
  if (reply.status === 409 && error === "importing") {
    throw new ToolError(
      "an import is under way, so the list cannot be set up empty; finish it by running the import command again, or start over with import --wipe",
    );
  }
  if (reply.status === 409 && error === "has_data") {
    throw new ToolError(
      "the server is not set up but already holds rows; to replace them run import with --wipe",
    );
  }
  throw new ToolError(failure(reply));
}

async function cmdRestore(base: Context, args: string[], opts: Options): Promise<number> {
  const [file] = args;
  if (file === undefined || args.length !== 1)
    throw new UsageError("restore takes one export file");
  const text = readFileSync(readablePath(file, base.deps), "utf8");
  // Everything is validated, and every batch built, before the first network call.
  const parsed = parseExportText(text, base.deps.now().getTime());
  if (!parsed.ok) throw new ToolError(`the export file is not valid (${parsed.error})`);
  const { rows } = parsed.value;
  const batches = buildBatches(rows);
  base.say(`Restoring ${countLine(rows)}.`);
  if (parsed.value.rekeyed > 0) {
    base.say(
      `The file was written under older matching rules; ${parsed.value.rekeyed} items were re-keyed.`,
    );
  }
  const ctx = await scoped(base, opts);
  await requireStoresSupport(ctx, rows.stores);
  await exportBeforeWipe(ctx);
  await begin(ctx, true);
  await sendBatches(ctx, batches);
  await finish(ctx);
  ctx.say("Restore finished; checking the data.");
  return cmdCheck(ctx);
}

async function cmdExport(base: Context, opts: Options): Promise<number> {
  const ctx = await scoped(base, opts);
  const { valid } = await exportToFile(ctx, opts.out);
  return valid ? 0 : 1;
}

/** One check page, by shape: the counts and IDs are the only things that go on to be printed. */
function checkPageOf(page: Json): {
  phase: string;
  checked: number;
  counts: [string, number][];
  ids: Map<string, string[]>;
  next: { phase: string; after: string } | null;
} {
  const { phase, checked, counts, ids, next } = page;
  const bad = () => new ToolError("unexpected answer to a check page");
  if (
    !CHECK_PHASES.includes(phase as (typeof CHECK_PHASES)[number]) ||
    !isCount(checked) ||
    checked > CHECK_PAGE_ROWS ||
    typeof counts !== "object" ||
    counts === null ||
    Array.isArray(counts) ||
    typeof ids !== "object" ||
    ids === null ||
    Array.isArray(ids)
  ) {
    throw bad();
  }
  const countList = Object.entries(counts as Json).map(([kind, n]): [string, number] => {
    if (!KIND.test(kind) || !isCount(n)) throw bad();
    return [kind, n];
  });
  const idMap = new Map<string, string[]>();
  for (const [kind, list] of Object.entries(ids as Json)) {
    if (!KIND.test(kind) || !Array.isArray(list) || list.length > 20) throw bad();
    idMap.set(kind, list.map(shownId));
  }
  let nextCursor: { phase: string; after: string } | null = null;
  if (next !== null) {
    const cursor = next as { phase?: unknown; after?: unknown } | undefined;
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      !CHECK_PHASES.includes(cursor.phase as (typeof CHECK_PHASES)[number]) ||
      typeof cursor.after !== "string" ||
      cursor.after.length > 400
    ) {
      throw bad();
    }
    nextCursor = { phase: cursor.phase as string, after: cursor.after };
  }
  return { phase: phase as string, checked, counts: countList, ids: idMap, next: nextCursor };
}

/** The check command: chooses the household, then reads every page of it. */
async function cmdCheckCommand(base: Context, opts: Options): Promise<number> {
  return cmdCheck(await scoped(base, opts));
}

/** Reads every check page through `ctx`, which is already tied to one household. */
async function cmdCheck(ctx: Context): Promise<number> {
  const totals = new Map<string, number>();
  const ids = new Map<string, string[]>();
  let checked = 0;
  let cursor: { phase: string; after: string } = { phase: "items", after: "" };
  const sent = new Set<string>();
  for (let pages = 0; ; pages++) {
    if (pages >= MAX_PAGES) throw new ToolError("the check has too many pages; stopping");
    sent.add(JSON.stringify(cursor));
    const page = checkPageOf(await ctx.client().call("/api/admin/check", { cursor }));
    checked += page.checked;
    if (checked > MAX_FILE_ROWS * 2) throw new ToolError("the check reports too many rows");
    for (const [kind, n] of page.counts) totals.set(kind, (totals.get(kind) ?? 0) + n);
    for (const [kind, list] of page.ids) {
      ids.set(kind, [...(ids.get(kind) ?? []), ...list].slice(0, 20));
    }
    if (page.next === null) break;
    if (
      sent.has(JSON.stringify(page.next)) ||
      CHECK_PHASES.indexOf(page.next.phase as (typeof CHECK_PHASES)[number]) <
        CHECK_PHASES.indexOf(cursor.phase as (typeof CHECK_PHASES)[number])
    ) {
      throw new ToolError("the server's check cursor did not advance; stopping");
    }
    cursor = page.next;
  }
  const violations = [...totals.values()].reduce((a, b) => a + b, 0);
  ctx.say(
    `Checked ${checked} rows: ${violations === 0 ? "no violations" : `${violations} violations`}.`,
  );
  for (const [kind, n] of totals)
    ctx.say(`  ${kind}: ${n} (ids: ${(ids.get(kind) ?? []).join(", ")})`);
  if (totals.has("item-key-not-from-name")) {
    ctx.say("Some item keys are out of date with the matching rules; run the rekey command.");
  }
  return violations === 0 ? 0 : 1;
}

/** The most item IDs `rekey` prints for a refusal. */
const REKEY_IDS_SHOWN = 50;

async function cmdRekey(base: Context, args: string[], opts: Options): Promise<number> {
  if (args.length > 0) throw new UsageError("rekey takes no arguments");
  const ctx = await scoped(base, opts);
  const reply = await ctx.client().post("/api/admin/rekey", {});
  if (reply.status === 200) {
    const { checked, changed } = reply.body;
    if (!isCount(checked) || !isCount(changed)) throw new ToolError("unexpected answer to rekey");
    ctx.say(`Checked ${checked} items: ${changed} re-keyed.`);
    return 0;
  }
  const { error, items } = reply.body;
  if (reply.status === 409 && (error === "collision" || error === "empty_key")) {
    if (!Array.isArray(items) || items.length > MAX_FILE_ROWS) {
      throw new ToolError("unexpected answer to rekey");
    }
    const shown = items.slice(0, REKEY_IDS_SHOWN).map(shownId);
    const more = items.length > shown.length ? ` and ${items.length - shown.length} more` : "";
    if (error === "collision") {
      ctx.say(
        `${items.length} items would share a match key under the current rules, so nothing was changed.`,
        `Items involved: ${shown.join(", ")}${more}`,
        "Combine them in the app, then run rekey again.",
      );
    } else {
      ctx.say(
        `${items.length} items have a name that gives no match key, so nothing was changed.`,
        `Items involved: ${shown.join(", ")}${more}`,
        "Rename them in the app, then run rekey again.",
      );
    }
    return 1;
  }
  if (reply.status === 409 && error === "not_ready") {
    throw new ToolError("the household is not ready (it is empty or an import is under way)");
  }
  throw new ToolError(failure(reply));
}

function addressArg(args: string[]): string {
  const [address] = args;
  if (address === undefined || args.length !== 1 || !address.includes("@")) {
    throw new UsageError("this command takes one email address");
  }
  return address;
}

async function cmdEndSessions(ctx: Context, args: string[]): Promise<number> {
  const email = addressArg(args);
  await ctx.client().call("/api/admin/sessions/end", { email }, 0);
  ctx.say("Sessions ended.");
  return 0;
}

async function cmdSignInCode(ctx: Context, args: string[]): Promise<number> {
  const email = addressArg(args);
  const reply = await ctx.client().post("/api/admin/sign-in-code", { email }, 0);
  if (reply.status === 404 && reply.body.error === "not_found") {
    // A route that is switched off answers exactly as one that does not exist.
    ctx.say(
      "Sign-in codes from this tool are switched off on this deployment. Set ADMIN_SIGN_IN_CODES to on there to allow them (the person can still sign in with a code sent by email); no code was made.",
    );
    return 1;
  }
  if (reply.status === 403) {
    ctx.say(
      "That address is not a member of a household, or has no invitation (and is not on the allow-list when one is set); no code was made.",
    );
    return 1;
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  const { code, expiresInSeconds } = reply.body;
  if (typeof code !== "string" || !CODE.test(code) || !isCount(expiresInSeconds)) {
    throw new ToolError("unexpected answer to a sign-in code request");
  }
  ctx.say(`${code} (valid for ${Math.round(expiresInSeconds / 60)} minutes)`);
  return 0;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A date for printing from a server-supplied millisecond count; null when it is not one. */
function shownDate(ms: unknown): string | null {
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const day = date.toISOString().slice(0, 10);
  return DAY.test(day) ? day : null;
}

async function cmdConnectorKey(base: Context, args: string[], opts: Options): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "create") {
    // There is no operator route for it: a key belongs to the member who makes it, so the operator
    // can never obtain a working key for someone else's list. Nothing is sent.
    throw new UsageError(
      "connector-key create is gone: each member makes their own key in the app (Settings, Connect Claude). You can list and revoke keys here.",
    );
  }
  if (sub === "list") {
    if (rest.length > 0) throw new UsageError("connector-key list takes no arguments");
    const ctx = await scoped(base, opts, true);
    const { keys } = await ctx.client().call("/api/admin/connector-key/list", {});
    if (!Array.isArray(keys)) throw new ToolError("unexpected answer to a connector key list");
    if (keys.length === 0) {
      ctx.say("No connector keys.");
      return 0;
    }
    for (const entry of keys as unknown[]) {
      const row = (typeof entry === "object" && entry !== null ? entry : {}) as Json;
      const created = shownDate(row.createdAt);
      const used = row.lastUsedAt === null ? "never" : shownDate(row.lastUsedAt);
      if (typeof row.email !== "string" || created === null || used === null) {
        throw new ToolError("unexpected answer to a connector key list");
      }
      ctx.say(`${row.email}  created ${created}  last used ${used}`);
    }
    return 0;
  }
  if (sub === "revoke") {
    const email = addressArg(rest);
    const ctx = await scoped(base, opts, true);
    const { revoked } = await ctx.client().call("/api/admin/connector-key/revoke", { email });
    if (typeof revoked !== "boolean")
      throw new ToolError("unexpected answer to a connector key revoke");
    ctx.say(revoked ? "Key revoked." : "That address has no key in that household.");
    return 0;
  }
  throw new UsageError("connector-key takes list or revoke <address>");
}

const LINK_STATUSES = new Set(["active", "expired", "used-up", "revoked"]);

/** A link address from the server, for printing: an http(s) address with a /join/ path, or null. */
function shownLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const ok = url.protocol === "https:" || url.protocol === "http:";
  return ok && url.pathname.startsWith("/join/") ? value : null;
}

const NO_SITE_ADDRESS =
  'The app\'s address (APP_URL) is not set on the server, so there is no address to put in a link. Nothing was made. Set it (docs/self-hosting.md shows how: echo "https://<your-address>" | npx wrangler secret put APP_URL --name <worker-name>), then run link create again.';

async function cmdLink(ctx: Context, args: string[], opts: Options): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "create") {
    if (rest.length > 0) throw new UsageError("link create takes no arguments");
    // Not retried: a repeated request would make a second link.
    const reply = await ctx.client().post("/api/admin/link/create", {}, 0);
    if (reply.status === 409 && reply.body.error === "no_site_address") {
      throw new ToolError(NO_SITE_ADDRESS);
    }
    if (reply.status !== 200) throw new ToolError(failure(reply));
    const { url, expiresAt, maxUses } = reply.body;
    const link = shownLink(url);
    const expires = shownDate(expiresAt);
    if (link === null || expires === null || !isCount(maxUses)) {
      throw new ToolError("unexpected answer to a link create request");
    }
    ctx.say(
      `Invite link: ${link}`,
      `It stops working on ${expires} and can start up to ${maxUses} households.`,
      "This is the only time the link is shown: it cannot be shown again, so copy it now (make another if it is lost).",
    );
    return 0;
  }
  if (sub === "list") {
    if (rest.length > 0) throw new UsageError("link list takes no arguments");
    const reply = await ctx.client().post("/api/admin/links", {});
    if (reply.status !== 200) throw new ToolError(failure(reply));
    const { links } = reply.body;
    const bad = () => new ToolError("unexpected answer to a link list request");
    if (!Array.isArray(links) || links.length > MAX_LINKS_READ) throw bad();
    if (links.length === 0) {
      ctx.say("No invite links.");
      return 0;
    }
    const lines = ["id  made  expires  used  status"];
    for (const entry of links as unknown[]) {
      const row = (typeof entry === "object" && entry !== null ? entry : {}) as Json;
      const made = shownDate(row.createdAt);
      const expires = shownDate(row.expiresAt);
      if (
        typeof row.id !== "string" ||
        !ID_PATTERN.test(row.id) ||
        made === null ||
        expires === null ||
        !isCount(row.uses) ||
        !isCount(row.maxUses) ||
        typeof row.status !== "string" ||
        !LINK_STATUSES.has(row.status)
      ) {
        throw bad();
      }
      lines.push(`${row.id}  ${made}  ${expires}  ${row.uses} of ${row.maxUses}  ${row.status}`);
    }
    ctx.say(...lines);
    return 0;
  }
  if (sub === "revoke") {
    const [id, ...extra] = rest;
    if (id === undefined || extra.length > 0 || !ID_PATTERN.test(id)) {
      throw new UsageError(
        "link revoke takes one link id, as listed by link list: link revoke <id> --yes",
      );
    }
    if (opts.yes !== true) {
      throw new UsageError(
        "link revoke stops anyone new from using that link; households already made from it stay. Nothing was sent. Run it again with --yes to go ahead.",
      );
    }
    const reply = await ctx.client().post("/api/admin/link/revoke", { id }, 0);
    if (reply.status === 404 && reply.body.error === "not_found") {
      ctx.say(
        "There is no invite link with that id (run link list to see the ids), or this server is older than this tool and has no invite links. Nothing was changed.",
      );
      return 1;
    }
    if (reply.status !== 200) throw new ToolError(failure(reply));
    if (typeof reply.body.revoked !== "boolean") {
      throw new ToolError("unexpected answer to a link revoke request");
    }
    ctx.say(
      reply.body.revoked
        ? "Link revoked. Nobody new can use it; households already made from it stay."
        : "That link was already revoked. Nothing was changed.",
    );
    return 0;
  }
  throw new UsageError("link takes create, list or revoke <id> --yes");
}

async function cmdHouseholds(ctx: Context, args: string[]): Promise<number> {
  if (args.length > 0) throw new UsageError("households takes no arguments");
  const reply = await ctx.client().post("/api/admin/households", {});
  if (reply.status === 404 && reply.body.error === "not_found") throw new ToolError(SERVER_TOO_OLD);
  if (reply.status !== 200) throw new ToolError(failure(reply));
  const list = householdsOf(reply.body);
  if (list.length === 0) {
    ctx.say("No households.");
    return 0;
  }
  for (const row of list) {
    ctx.say(
      `${row.id}  ${row.name}  created ${shownDate(row.createdAt)}  ${row.memberCount} members`,
    );
  }
  return 0;
}

/** A time that may be "never" (null) or a millisecond count; undefined when it is neither. */
function shownExpiry(value: unknown): string | null {
  return value === null ? "never" : shownDate(value);
}

const NOT_LISTED = "  NOT ON ALLOWED_EMAILS";

async function cmdMembers(base: Context, args: string[], opts: Options): Promise<number> {
  if (args.length > 0) throw new UsageError("members takes no arguments");
  const ctx = await scoped(base, opts, true);
  const answer = await ctx.client().call("/api/admin/members", {});
  const bad = () => new ToolError("unexpected answer to a members request");
  const { members, invitations } = answer;
  if (
    !Array.isArray(members) ||
    !Array.isArray(invitations) ||
    members.length > MAX_MEMBERS_READ ||
    invitations.length > MAX_MEMBERS_READ
  ) {
    throw bad();
  }
  let blocked = 0;
  const rowOf = (entry: unknown): Json =>
    (typeof entry === "object" && entry !== null ? entry : {}) as Json;
  const memberLines = (members as unknown[]).map((entry) => {
    const { email, role, joinedAt, listed } = rowOf(entry);
    const joined = shownDate(joinedAt);
    if (
      typeof email !== "string" ||
      (role !== "owner" && role !== "member") ||
      joined === null ||
      (listed !== undefined && typeof listed !== "boolean")
    ) {
      throw bad();
    }
    if (listed === false) blocked += 1;
    return `${email}  ${role}  joined ${joined}${listed === false ? NOT_LISTED : ""}`;
  });
  const inviteLines = (invitations as unknown[]).map((entry) => {
    const { email, createdAt, expiresAt, listed } = rowOf(entry);
    const created = shownDate(createdAt);
    const expires = shownExpiry(expiresAt);
    if (
      typeof email !== "string" ||
      created === null ||
      expires === null ||
      (listed !== undefined && typeof listed !== "boolean")
    ) {
      throw bad();
    }
    if (listed === false) blocked += 1;
    return `${email}  invited ${created}  expires ${expires}${listed === false ? NOT_LISTED : ""}`;
  });
  ctx.say("Members:");
  if (memberLines.length === 0) ctx.say("  No members.");
  for (const line of memberLines) ctx.say(`  ${line}`);
  ctx.say("", "Pending invitations:");
  if (inviteLines.length === 0) ctx.say("  No pending invitations.");
  for (const line of inviteLines) ctx.say(`  ${line}`);
  if (blocked > 0) {
    ctx.say(
      "",
      `WARNING: ${blocked} of these are not on ALLOWED_EMAILS. They are blocked only while that list is set: remove them (member remove) or cancel them (invite cancel) before you delete the list, or they will be able to sign in.`,
    );
  }
  return 0;
}

async function cmdInvite(base: Context, args: string[], opts: Options): Promise<number> {
  if (args[0] === "cancel") return cmdInviteCancel(base, args.slice(1), opts);
  const email = addressArg(args);
  const ctx = await scoped(base, opts, true);
  // Not retried: a repeat could count twice against the daily limit.
  const reply = await ctx.client().post("/api/admin/invite", { email }, 0);
  if (reply.status === 409 && reply.body.error === "limit") {
    throw new ToolError("the daily limit of invitations has been reached; try again tomorrow");
  }
  if (reply.status === 409 && reply.body.error === "has_members") {
    throw new ToolError(
      "this household already has members: they invite people from Settings in the app. invite is only for a household with no members yet. Nothing was changed.",
    );
  }
  if (reply.status === 400 && reply.body.error === "bad_request") {
    throw new ToolError("that is not an address that can be invited");
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  const { usable, listed, expiresAt, emailed, reason } = reply.body;
  const expires = shownExpiry(expiresAt);
  if (
    typeof usable !== "boolean" ||
    typeof listed !== "boolean" ||
    expires === null ||
    (emailed !== undefined && typeof emailed !== "boolean")
  ) {
    throw new ToolError("unexpected answer to an invite request");
  }
  if (!usable) {
    // Not an error: the address already had a way in.
    ctx.say(
      "This invitation is void and cannot be used, which happens when the address is a member of, or invited to, another household, or already holds your invitation. No email was sent. Nothing else was changed.",
    );
  } else if (emailed === undefined) {
    // A server from before invitation emails.
    ctx.say(
      "No email is sent by this server version. Tell the person yourself: they sign in with a code as usual.",
      `The invitation is usable (expires ${expires}).`,
    );
  } else {
    ctx.say(`The invitation is usable (expires ${expires}).`);
    if (emailed) ctx.say("The invitation email was sent.");
    else {
      const flag = opts.household === undefined ? "" : ` --household ${opts.household}`;
      ctx.say(
        `The invitation email was NOT sent: ${reasonText(reason)}.`,
        `Tell the person yourself: they open ${ctx.client().origin} and sign in with that address.`,
        `Or cancel and invite again to send a new one: invite cancel ${email} --yes${flag}, then invite ${email}${flag}.`,
      );
    }
  }
  if (!listed) {
    ctx.say(
      "WARNING: that address is not on ALLOWED_EMAILS, so the person cannot sign in until you add it there or delete the list.",
    );
  }
  return 0;
}

/** Why an invitation email did not go out, in words for the operator (the server's short code, checked). */
function reasonText(reason: unknown): string {
  switch (reason) {
    case "no-site-address":
      return "the server has no APP_URL setting (or it is not a plain https address)";
    case "sending-off":
      return "email sending is switched off on the server (EMAIL_SENDING=off)";
    case "failed":
      return "the email service did not accept it";
    case "refused-name":
      return "the household name or an address cannot be put in an email";
    case "not-listed":
      return "that address is not on ALLOWED_EMAILS, so it could not sign in";
    case "void":
      return "the invitation is void";
    default:
      return "the server gave no reason";
  }
}

async function cmdInviteCancel(base: Context, args: string[], opts: Options): Promise<number> {
  const email = addressArg(args);
  if (opts.yes !== true) {
    throw new UsageError(
      "invite cancel withdraws every pending invitation for that address in the household; nothing was sent. Run it again with --yes to go ahead.",
    );
  }
  const ctx = await scoped(base, opts, true);
  const reply = await ctx.client().post("/api/admin/invite/cancel", { email }, 0);
  if (reply.status === 404 && reply.body.error === "not_invited") {
    ctx.say("That address has no pending invitation in that household.");
    return 1;
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  if (!isCount(reply.body.cancelled)) throw new ToolError("unexpected answer to an invite cancel");
  ctx.say(`Cancelled ${reply.body.cancelled} pending invitation(s).`);
  return 0;
}

async function cmdMember(base: Context, args: string[], opts: Options): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== "remove") throw new UsageError("member takes remove <address> --yes");
  const email = addressArg(rest);
  if (opts.yes !== true) {
    throw new UsageError(
      "member remove deletes the member's account, sessions and connector key; nothing was sent. Run it again with --yes to go ahead.",
    );
  }
  const ctx = await scoped(base, opts, true);
  const reply = await ctx.client().post("/api/admin/member/remove", { email }, 0);
  if (reply.status === 404 && reply.body.error === "not_a_member") {
    ctx.say("That address is not a member of that household.");
    return 1;
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  if (reply.body.removed !== true) throw new ToolError("unexpected answer to a member removal");
  ctx.say("Member removed: their account, sessions and connector key are deleted.");
  return 0;
}

/** The most addresses `household create` takes (the server refuses more). */
const MAX_CREATE_ADDRESSES = 10;

const CREATE_REFUSALS: Record<string, string> = {
  invalid_name:
    "that is not a household name: 1 to 40 letters, digits, spaces, apostrophes, hyphens or ampersands",
  invalid_address: "one of the addresses cannot be invited",
  no_addresses: "give at least one address: the first becomes the household's owner",
  too_many_addresses: `at most ${MAX_CREATE_ADDRESSES} addresses`,
};

async function cmdHousehold(base: Context, args: string[], opts: Options): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "create") return cmdHouseholdCreate(base, rest, opts);
  if (sub === "delete") return cmdHouseholdDelete(base, rest, opts);
  if (sub === "restore-to") return cmdHouseholdRestoreTo(base, rest, opts);
  if (sub === "new-epoch") return cmdHouseholdNewEpoch(base, rest, opts);
  throw new UsageError(
    'household takes create "<name>" <address>..., delete --household <id> --yes, restore-to <time> --yes or new-epoch --yes',
  );
}

async function cmdHouseholdCreate(ctx: Context, args: string[], opts: Options): Promise<number> {
  if (opts.household !== undefined) {
    throw new UsageError("household create makes a new household and takes no --household");
  }
  const [name, ...addresses] = args;
  if (name === undefined || name.trim() === "" || addresses.length === 0) {
    throw new UsageError(
      'household create takes a name and at least one address: household create "<name>" <address> [<address>...]',
    );
  }
  if (addresses.length > MAX_CREATE_ADDRESSES) {
    throw new UsageError(`household create takes at most ${MAX_CREATE_ADDRESSES} addresses`);
  }
  if (addresses.some((address) => !address.includes("@"))) {
    throw new UsageError("every address must be an email address");
  }
  // Not retried: a repeat after a lost answer would make a second household.
  const reply = await ctx
    .client()
    .post("/api/admin/household/create", { name, emails: addresses }, 0);
  if (reply.status === 404 && reply.body.error === "not_found") {
    // An old server has no households at all; a newer one that lacks only this route does.
    const probe = await ctx.client().post("/api/admin/households", {});
    throw new ToolError(
      probe.status === 200 ? SERVER_LACKS_COMMAND("household create") : SERVER_TOO_OLD,
    );
  }
  if (reply.status === 409 && reply.body.error === "holds_earlier_list") {
    throw new ToolError(
      "this deployment already holds a list from before households, so a new household would open it; nothing was made. To keep that list, set ALLOWED_EMAILS to its members' addresses and run `node scripts/admin.ts households` (that request is the upgrade step, which makes its household), then use household create for others. WARNING: the upgrade step DELETES the accounts, sessions and sign-in codes of every address NOT on ALLOWED_EMAILS, so the list must name every current member.",
    );
  }
  if (reply.status === 500 && reply.body.error === "rollback_failed") {
    throw new ToolError(
      "the household could not be finished AND the attempt could not be undone: a half-made household may be listed, with invitations that can be used. Run `households`, then `household delete --household <id> --yes` for it.",
    );
  }
  if (reply.status === 409 && reply.body.error === "owner_unusable") {
    throw new ToolError(
      "the first address cannot be the owner of a new household (it already belongs to a household or has an invitation); put an address that is new to this deployment first. Nothing was made.",
    );
  }
  const refusal =
    typeof reply.body.error === "string" ? CREATE_REFUSALS[reply.body.error] : undefined;
  if (reply.status === 400 && refusal !== undefined)
    throw new ToolError(`${refusal}; nothing was made`);
  if (reply.status === 500) {
    throw new ToolError(
      "the household could not be made ready, so nothing was created and nothing was sent; try again",
    );
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  const bad = () => new ToolError("unexpected answer to a household create request");
  const { id, name: madeName, invitations } = reply.body;
  if (
    typeof id !== "string" ||
    !ID_PATTERN.test(id) ||
    typeof madeName !== "string" ||
    madeName.length > 200 ||
    !Array.isArray(invitations) ||
    invitations.length > MAX_CREATE_ADDRESSES
  ) {
    throw bad();
  }
  const lines: string[] = [];
  let notEmailed = 0;
  for (const entry of invitations as unknown[]) {
    const row = (typeof entry === "object" && entry !== null ? entry : {}) as Json;
    const { email, outcome, reason } = row;
    if (typeof email !== "string" || email.length > 254) throw bad();
    if (outcome === "emailed") lines.push(`  ${email}  invited, email sent`);
    else if (outcome === "not-emailed") {
      notEmailed += 1;
      lines.push(`  ${email}  invited, NOT emailed (${reasonText(reason)})`);
      if (reason === "not-listed") {
        lines.push(
          "    WARNING: that address is not on ALLOWED_EMAILS, so the person cannot sign in until you add it there or delete the list.",
        );
      }
    } else if (outcome === "void") {
      lines.push(`  ${email}  void: already a member or already invited, nothing was sent`);
    } else throw bad();
  }
  ctx.say(`Household created: ${id}  ${madeName}`, ...lines);
  if (notEmailed > 0) {
    ctx.say(
      "",
      `Tell the people marked NOT emailed yourself: they open ${ctx.client().origin} and sign in with that address.`,
    );
  }
  return 0;
}

async function cmdHouseholdDelete(base: Context, args: string[], opts: Options): Promise<number> {
  if (args.length > 0)
    throw new UsageError("household delete takes no arguments, only --household <id> and --yes");
  const id = opts.household;
  if (id === undefined) {
    throw new UsageError(
      "household delete needs --household <id>, even when there is only one household (the ids are listed by the households command)",
    );
  }
  const listed = await base.client().post("/api/admin/households", {});
  if (listed.status === 404 && listed.body.error === "not_found")
    throw new ToolError(SERVER_TOO_OLD);
  if (listed.status !== 200) throw new ToolError(failure(listed));
  const row = householdsOf(listed.body).find((entry) => entry.id === id);
  if (row === undefined) throw new ToolError(DELETE_GONE);
  if (opts.yes !== true) {
    base.say(
      `household delete would delete the household ${row.name} (${shownId(row.id)}) for good: its list, its ${row.memberCount} member account(s) with their sessions and connector keys, and its invitations. Nothing was deleted.`,
      `Export it first: node scripts/admin.ts export --household ${shownId(row.id)}`,
      "Then run the same command again with --yes to go ahead.",
    );
    return 2;
  }
  const client = base.client().forHousehold(id, true);
  const reply = await client.post("/api/admin/household/delete", { confirm: id }, 0);
  if (reply.status === 404 && reply.body.error === "no_household") throw new ToolError(DELETE_GONE);
  if (reply.status === 404 && reply.body.error === "not_found") {
    throw new ToolError(SERVER_LACKS_COMMAND("household delete"));
  }
  if (reply.status === 500) {
    throw new ToolError(
      "the delete did not finish; nothing more can be lost by running the same command again",
    );
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  if (reply.body.deleted !== true || !isCount(reply.body.members)) {
    throw new ToolError("unexpected answer to a household delete");
  }
  base.say(
    `Deleted the household ${row.name} (${shownId(row.id)}): its list, ${reply.body.members} member account(s) and its invitations.`,
  );
  return 0;
}

// ---- household restore-to ----------------------------------------------------------------------
// (The same rules as the server's household/restore-to route; the server checks them again.)

/** Cloudflare keeps 30 days of point-in-time recovery. */
const RESTORE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** How far ahead of this computer's clock a time may be before it counts as the future. */
const RESTORE_CLOCK_SLACK_MS = 60_000;

const RESTORE_BOOKMARK = /^[0-9a-f]+(?:-[0-9a-f]+){1,7}$/i;
const isRestoreBookmark = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 16 &&
  value.length <= 128 &&
  RESTORE_BOOKMARK.test(value);

const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2}))$/i;
const ISO_WITHOUT_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/** An ISO 8601 date and time with an offset or Z, as milliseconds; null when it is not one. */
function parseTimeWithOffset(text: string): number | null {
  const m = ISO_WITH_OFFSET.exec(text);
  if (m === null) return null;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(
    Number,
  ) as [number, number, number, number, number, number];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    Number(m[8] ?? 0) > 23 ||
    Number(m[9] ?? 0) > 59
  ) {
    return null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A time in UTC without the milliseconds: 2026-12-24T14:00:00Z. */
const utcText = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** "3 hours 12 minutes", "2 days 1 hour", "less than a minute": the two largest units that are not zero. */
function howLongAgo(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  const units: [number, string][] = [
    [Math.floor(minutes / 1440), "day"],
    [Math.floor((minutes % 1440) / 60), "hour"],
    [minutes % 60, "minute"],
  ];
  const shown = units
    .filter(([n]) => n > 0)
    .slice(0, 2)
    .map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`);
  return shown.length === 0 ? "less than a minute" : shown.join(" ");
}

const RESTORE_REFUSALS: Record<string, string> = {
  confirm_mismatch: "the server did not accept the confirmation",
  target_required: "give either a time or a bookmark, not both and not neither",
  invalid_time: "the server did not accept the time",
  time_in_future: "the time is in the future",
  time_too_old: "the time is more than 30 days back",
  invalid_bookmark: "the server did not accept the bookmark",
  bad_request: "the server did not accept the request",
};

/** A bookmark the server sent that is safe to print inside single quotes: printable ASCII, no space or quote. */
const undoOf = (value: unknown): string | null =>
  typeof value === "string" && /^[\x21-\x26\x28-\x7e]{1,200}$/.test(value) ? value : null;

/**
 * ` --url '<value>'` for a command this tool prints, or null when the value holds a single quote
 * (it cannot be put inside single quotes). A single quote can only be in the host of an address that
 * is otherwise accepted (https://it's.example.com), so this is reached.
 */
function urlFlag(opts: Options): string | null {
  if (opts.url === undefined) return "";
  return opts.url.includes("'") ? null : ` --url '${opts.url}'`;
}

/** The undo command, set apart so it cannot be missed. */
function sayUndo(base: Context, opts: Options, id: string, undo: string): void {
  const usual = isRestoreBookmark(undo);
  const flag = urlFlag(opts);
  base.say(
    "",
    "==================================================================",
    usual
      ? "UNDO: to put back what this restore removed, run exactly this:"
      : "UNDO: this is the command that would put back what this restore removed (see the note below):",
    `  node scripts/admin.ts household restore-to --bookmark ${usual ? undo : `'${undo}'`} --household ${id} --yes${flag ?? ""}`,
    ...(flag === null
      ? ["  (and add --url followed by your deployment's address, or set PROVISIONS_URL)"]
      : []),
    ...(usual
      ? ["It carries --yes, so it runs at once when pasted."]
      : [
          "  Note: this bookmark is not in the usual shape, and this tool will refuse that command as written. The bookmark is recorded here as the server sent it, for use from Cloudflare's dashboard or API.",
        ]),
    "Keep this line. Cloudflare can undo it for 30 days.",
    "==================================================================",
  );
}

const UNKNOWN_OUTCOME = (id: string): string =>
  `The restore may or may not have happened. Do NOT run it again until you have looked: run check --household ${shownId(id)} and look at the list in the app. If a restore was scheduled, the Worker's logs hold a "household-restore-to" line with outcome "scheduled" and the two bookmarks (target and undo).`;

/** What to say when the server named a step that failed after the restore was scheduled. */
function sayIncomplete(
  base: Context,
  opts: Options,
  row: HouseholdRow,
  failed: string,
  undo: string,
): void {
  const id = shownId(row.id);
  const flag = urlFlag(opts) ?? "";
  base.say(
    `The restore of ${row.name} (${id}) was STARTED but did not finish: the step "${failed}" failed. Phones have NOT been told yet: they still hold the old list and the old epoch.`,
  );
  if (failed === "epoch") {
    base.say("The list itself was restored.");
  } else {
    base.say(
      failed === "restart"
        ? "The household's object was not seen restarting, so the restore may still be WAITING for its next start and may happen at any moment; until then the list is as it was."
        : "The household's object did not answer after the restart, so the list may or may not be restored yet.",
    );
  }
  base.say(
    `Next: run  node scripts/admin.ts check --household ${id}${flag}  and look at the list in the app. Once the list is the restored one, run  node scripts/admin.ts household new-epoch --household ${id} --yes${flag}  so phones fetch it afresh.`,
  );
  if (failed === "restart") {
    base.say(
      "Running the UNDO command below is expected to replace the waiting restore (this has not been confirmed on a real deployment: look at the list afterwards).",
    );
  }
  sayUndo(base, opts, id, undo);
}

async function cmdHouseholdRestoreTo(
  base: Context,
  args: string[],
  opts: Options,
): Promise<number> {
  const hasBookmark = opts.bookmark !== undefined;
  if (hasBookmark ? args.length > 0 : args.length !== 1) {
    throw new UsageError(
      "household restore-to takes one time (such as 2026-12-24T14:00:00-07:00) or --bookmark <bookmark>, not both",
    );
  }
  // Everything that can be refused is refused here, before a single request.
  const now = base.deps.now().getTime();
  let targetMs: number | null = null;
  if (hasBookmark) {
    if (!isRestoreBookmark(opts.bookmark)) {
      throw new UsageError("--bookmark is not a bookmark: it is made of hex digits and dashes");
    }
  } else {
    const text = args[0] as string;
    if (ISO_WITHOUT_OFFSET.test(text)) {
      throw new UsageError(
        `the time ${printable(text)} has no offset. Give an offset or Z, such as 2026-12-24T14:00:00-07:00 or 2026-12-24T21:00:00Z: this tool will not guess a time zone. Nothing was sent.`,
      );
    }
    targetMs = parseTimeWithOffset(text);
    if (targetMs === null) {
      throw new UsageError(
        "the time must be an ISO 8601 date and time with an offset or Z, such as 2026-12-24T14:00:00-07:00. Nothing was sent.",
      );
    }
    if (targetMs > now + RESTORE_CLOCK_SLACK_MS) {
      throw new ToolError("that time is in the future; nothing was sent");
    }
    if (targetMs < now - RESTORE_WINDOW_MS) {
      throw new ToolError(
        "that time is more than 30 days back, beyond what Cloudflare keeps; nothing was sent",
      );
    }
  }

  // The household is chosen once (and a server from before households is refused here).
  const ctx = await scoped(base, opts, true);
  const id = ctx.client().householdId as string;
  const row = await householdRow(base, id);
  const when =
    targetMs === null
      ? `the saved point ${opts.bookmark}`
      : `${utcText(targetMs)} UTC (${howLongAgo(now - targetMs)} ago)`;

  if (opts.yes !== true) {
    base.say(
      `household restore-to would put the household ${row.name} (${shownId(row.id)}) back to ${when}. Nothing was changed.`,
      "Everything that household changed since then will be GONE from the server: items added, ticks, removals and history. Accounts, members, invitations and connector keys are not touched, and nor is any other household.",
      ...(targetMs === null
        ? [
            "A bookmark belongs to the household it was printed for: use only one that was printed for this household.",
          ]
        : []),
      `Export it first: node scripts/admin.ts export --household ${shownId(row.id)}`,
      "When it is done the tool prints the command that undoes it. Run the same command again with --yes to go ahead.",
    );
    return 2;
  }

  // Never retried, and a lost answer is not guessed at: a repeat would make the undo point wrong.
  let reply: Reply;
  try {
    reply = await ctx
      .client()
      .post(
        "/api/admin/household/restore-to",
        targetMs === null
          ? { bookmark: opts.bookmark, confirm: id }
          : { time: new Date(targetMs).toISOString(), confirm: id },
        0,
      );
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    throw new ToolError(`${error.message}. ${UNKNOWN_OUTCOME(id)}`);
  }
  const { body } = reply;
  if (reply.status === 404 && body.error === "not_found") {
    throw new ToolError(
      "This server is older than this tool and has no household restore-to; deploy the current version first. Nothing was changed.",
    );
  }
  if (reply.status === 404 && body.error === "no_household") throw new ToolError(NO_SUCH_HOUSEHOLD);
  if (reply.status === 501 && body.error === "point_in_time_recovery_unavailable") {
    throw new ToolError(
      "This server cannot restore to an earlier time: point-in-time recovery is not available on its runtime (it works on a deployed Cloudflare Worker, not in local development). Nothing was changed.",
    );
  }
  if (reply.status === 400 && typeof body.error === "string" && body.error in RESTORE_REFUSALS) {
    throw new ToolError(`${RESTORE_REFUSALS[body.error]}; nothing was changed`);
  }
  if (reply.status === 500 && body.error === "not_scheduled") {
    throw new ToolError(
      "the household's object answered that it did not schedule the restore, so nothing was changed; try again, or look at the server's logs",
    );
  }
  // Cloudflare's own refusals, answered by a newer server. Nothing was scheduled; not retried. (A
  // server older than this tool answers these two cases as not_scheduled or schedule_unknown, which
  // are handled above and below as before; a tool older than the server reaches the generic 409
  // line "the server answered 409 (before_history)", which is true and says no more.)
  if (reply.status === 409 && body.error === "before_history") {
    throw new ToolError(
      "that time is before this household's restore history starts. A new household's history can start a few minutes after it is made, so try a later time. Nothing was changed.",
    );
  }
  if (reply.status === 409 && body.error === "bookmark_not_valid") {
    throw new ToolError(
      "Cloudflare refused that bookmark because it does not belong to this household (a bookmark only works for the household it was printed for). Nothing was changed.",
    );
  }
  if (reply.status === 500 && body.error === "schedule_unknown") {
    throw new ToolError(
      `The call that schedules the restore failed and its answer was lost: a restore may be WAITING for this household and would take effect the next time its object starts. No undo bookmark is known. ${UNKNOWN_OUTCOME(id)}`,
    );
  }
  if (reply.status === 500 && body.error === "restore_incomplete") {
    const undo = undoOf(body.undo);
    const failed =
      typeof body.failed === "string" && /^[a-z]{1,20}$/.test(body.failed) ? body.failed : null;
    if (undo !== null && failed !== null) {
      sayIncomplete(base, opts, row, failed, undo);
      return 1;
    }
    // A usable undo with a step the tool does not know: the restore was scheduled, so print the undo first.
    if (undo !== null) sayUndo(base, opts, shownId(id), undo);
  }
  if (reply.status !== 200) {
    // Any other 5xx (a foreign body, not JSON, 502, 504, 524) says nothing about what happened.
    if (reply.status >= 500) {
      throw new ToolError(`the server answered ${reply.status}. ${UNKNOWN_OUTCOME(id)}`);
    }
    throw new ToolError(failure(reply));
  }
  const undo = undoOf(body.undo);
  if (undo === null || typeof body.epoch !== "string" || !isRestoreBookmark(body.target)) {
    if (undo !== null) sayUndo(base, opts, id, undo);
    throw new ToolError(`unexpected answer to a household restore-to. ${UNKNOWN_OUTCOME(id)}`);
  }
  // The undo comes first, before anything that could fail or take long.
  base.say(
    `Restored the household ${row.name} (${shownId(row.id)}) to ${when}.`,
    "Phones have been told the list is a new history: on its next sync each one drops its copy and pulls the restored list. Changes a phone made after that moment and had already sent are gone; changes it had not sent yet are kept and sent on top of the restored list.",
  );
  sayUndo(base, opts, id, undo);
  base.say("", "Checking the restored list:");
  try {
    const code = await cmdCheck(ctx);
    if (code !== 0) base.say("The restore happened, but the check found problems.");
    return code;
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    base.say(
      `The check could not be completed (${error.message}). The restore itself is done. Run  node scripts/admin.ts check --household ${shownId(id)}  again.`,
    );
    return 1;
  }
}

/** The household's row from the households route (name and id for what is printed). */
async function householdRow(base: Context, id: string): Promise<HouseholdRow> {
  const listed = await base.client().post("/api/admin/households", {});
  if (listed.status !== 200) throw new ToolError(failure(listed));
  const row = householdsOf(listed.body).find((entry) => entry.id === id);
  if (row === undefined) throw new ToolError(NO_SUCH_HOUSEHOLD);
  return row;
}

async function cmdHouseholdNewEpoch(base: Context, args: string[], opts: Options): Promise<number> {
  if (args.length > 0) {
    throw new UsageError("household new-epoch takes no words, only --household <id> and --yes");
  }
  const ctx = await scoped(base, opts, true);
  const id = ctx.client().householdId as string;
  const row = await householdRow(base, id);
  if (opts.yes !== true) {
    base.say(
      `household new-epoch would give the household ${row.name} (${shownId(row.id)}) a new epoch: on its next sync every phone of that household drops its copy of the list and fetches it afresh, keeping the changes it had not sent yet. The list itself is not changed. Nothing was changed.`,
      "Run the same command again with --yes to go ahead.",
    );
    return 2;
  }
  const reply = await ctx.client().post("/api/admin/household/new-epoch", { confirm: id }, 0);
  if (reply.status === 404 && reply.body.error === "not_found") {
    throw new ToolError(
      "This server is older than this tool and has no household new-epoch; deploy the current version first. Nothing was changed.",
    );
  }
  if (reply.status === 409) {
    throw new ToolError(
      reply.body.error === "wipe_incomplete"
        ? "an earlier wipe did not finish, so no epoch was given; nothing was changed"
        : "the household is not ready (it is empty or an import is under way), so no epoch was given; nothing was changed",
    );
  }
  if (reply.status !== 200) throw new ToolError(failure(reply));
  if (typeof reply.body.epoch !== "string") {
    throw new ToolError("unexpected answer to a household new-epoch");
  }
  base.say(
    `The household ${row.name} (${shownId(row.id)}) has a new epoch: on its next sync every phone drops its copy and fetches the list afresh, keeping the changes it had not sent yet.`,
  );
  return 0;
}

// ---- main --------------------------------------------------------------------------------------

class UsageError extends Error {}

interface Options {
  url?: string;
  timezone?: string;
  "dry-run"?: boolean;
  wipe?: boolean;
  out?: string;
  report?: string;
  "warm-up"?: string;
  household?: string;
  bookmark?: string;
  yes?: boolean;
  help?: boolean;
}

/** The commands that work on one household's data, and so take --household. */
const HOUSEHOLD_COMMANDS = new Set([
  "init",
  "import",
  "export",
  "restore",
  "check",
  "rekey",
  "members",
  "invite",
  "member",
  "connector-key",
  "household",
]);

/** Runs the tool. Returns the exit code: 0 done, 1 failed, 2 wrong usage. */
export async function main(
  argv: string[],
  env: Env,
  overrides: Partial<Deps> = {},
): Promise<number> {
  const deps: Deps = { ...defaultDeps(), ...overrides };
  const secrets: string[] = [];
  const scrub = (text: string): string => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join("[token]");
    return out.replace(/Bearer\s+\S+/gi, "Bearer [token]");
  };
  // The ONE output path: the token is removed, then control characters are replaced, so nothing a
  // server or a file says can move the cursor, set the clipboard or forge a line.
  const out = (text: string) => deps.stdout(printable(scrub(text)));
  const err = (text: string) => deps.stderr(printable(scrub(text)));
  const say = (...lines: string[]) => {
    for (const line of lines) out(`${line}\n`);
  };

  // The token is never taken from an argument, in any spelling.
  // Words after a bare `--` are data (a household name may be `-t`), so the scan stops there.
  const optionWords = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  if (optionWords.some((arg) => /^-{1,2}t(oken)?(=|$)/i.test(arg) || /^--token/i.test(arg))) {
    err(
      "The token is never accepted on the command line. Use the token file or PROVISIONS_ADMIN_TOKEN.\n",
    );
    return 2;
  }

  let parsed: { values: Options; positionals: string[] };
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        url: { type: "string" },
        timezone: { type: "string" },
        "dry-run": { type: "boolean" },
        wipe: { type: "boolean" },
        out: { type: "string" },
        report: { type: "string" },
        "warm-up": { type: "string" },
        household: { type: "string" },
        bookmark: { type: "string" },
        yes: { type: "boolean" },
        help: { type: "boolean" },
      },
    }) as { values: Options; positionals: string[] };
  } catch {
    err(`Unrecognised option or missing value.\n${USAGE}`);
    return 2;
  }
  const { values: opts, positionals } = parsed;
  const [command, ...args] = positionals;
  if (opts.help || command === undefined) {
    out(USAGE);
    return command === undefined && !opts.help ? 2 : 0;
  }

  // Refused before anything is sent: --household only means something to a household command.
  if (opts.household !== undefined) {
    if (!HOUSEHOLD_COMMANDS.has(command)) {
      err(`--household is not used by ${printable(command)}.\n${USAGE}`);
      return 2;
    }
    if (!ID_PATTERN.test(opts.household)) {
      err(`--household must be a household id, as listed by the households command.\n${USAGE}`);
      return 2;
    }
  }

  // Refused before anything is sent: --bookmark only means something to household restore-to.
  if (opts.bookmark !== undefined && !(command === "household" && args[0] === "restore-to")) {
    err(`--bookmark is only used by household restore-to.\n${USAGE}`);
    return 2;
  }

  let client: Client | undefined;
  const ctx: Context = {
    env,
    deps,
    say,
    client: () => {
      if (client === undefined) {
        // Checked in this order so a bad target is refused before the token file is even read.
        const target = parseTarget(opts.url ?? env.PROVISIONS_URL);
        const token = readToken(env);
        secrets.push(token);
        client = new Client(target, token, deps);
      }
      return client;
    },
  };

  try {
    switch (command) {
      case "init":
        return await cmdInit(ctx, args, opts);
      case "import":
        return await cmdImport(ctx, args, opts);
      case "export":
        if (args.length > 0) throw new UsageError("export takes no arguments");
        return await cmdExport(ctx, opts);
      case "restore":
        return await cmdRestore(ctx, args, opts);
      case "check":
        return await cmdCheckCommand(ctx, opts);
      case "rekey":
        return await cmdRekey(ctx, args, opts);
      case "households":
        return await cmdHouseholds(ctx, args);
      case "household":
        return await cmdHousehold(ctx, args, opts);
      case "members":
        return await cmdMembers(ctx, args, opts);
      case "invite":
        return await cmdInvite(ctx, args, opts);
      case "member":
        return await cmdMember(ctx, args, opts);
      case "end-sessions":
        return await cmdEndSessions(ctx, args);
      case "sign-in-code":
        return await cmdSignInCode(ctx, args);
      case "link":
        return await cmdLink(ctx, args, opts);
      case "connector-key":
        return await cmdConnectorKey(ctx, args, opts);
      default:
        throw new UsageError("unknown command");
    }
  } catch (error) {
    if (error instanceof UsageError) {
      err(`${error.message}\n${USAGE}`);
      return 2;
    }
    if (error instanceof ToolError) {
      err(`${error.message}\n`);
      return 1;
    }
    // Anything else: the error's name and message, scrubbed of the token.
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : "";
    err(`unexpected ${name}${message ? `: ${message}` : ""}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
