// Sets up a new deployment from a fresh checkout, doing what docs/self-hosting.md describes by hand:
//
//   npm run setup [-- --dry-run] [-- --set-secrets]
//
// It asks for a few answers (or reads them from flags and the environment), checks all of them, and
// only then creates anything. Every step reports "done", "skipped" (already there) or, with
// --dry-run, "would do". It is safe to run again: a failure names the step, and a second run goes
// on from there. Nothing is ever deleted, and the admin token file is never overwritten.
//
// Flags (all optional; a missing answer is asked for unless --non-interactive):
//   --worker-name <name>     environment: PROVISIONS_WORKER_NAME
//   --app-name <name>        environment: PROVISIONS_APP_NAME
//   --domain <host|none>     environment: PROVISIONS_DOMAIN (a custom domain; "none" uses workers.dev)
//   --emails <a,b>           environment: PROVISIONS_ALLOWED_EMAILS (the first household: the first
//                            address is its owner; each is invited by email)
//   --household-name <name>  environment: PROVISIONS_HOUSEHOLD_NAME (default "Home")
//   --email-from <address>   environment: PROVISIONS_EMAIL_FROM (the sender of sign-in codes)
//   --set-secrets            on a Worker that already exists, set the secrets again
//   --adopt-existing         deploy over a Worker of that name that this folder has no record of
//                            (otherwise setup stops, or asks you to type the name to confirm)
//   --dry-run                list every step and change nothing
//   --non-interactive        never prompt; a missing answer is an error
// The Plunk API key is read from the PLUNK_API_KEY environment variable or asked for without echo.
// No secret is ever accepted as a flag.
//
// The last step makes the first household (only when the deployment has none): the addresses above
// are invited and emailed. The Worker is also told its own address (APP_URL, a Worker secret like
// EMAIL_FROM) so the invitation can link to it. ALLOWED_EMAILS is no longer set.
//
// Secrets reach Wrangler only in a file in a private folder outside the repository, which is
// deleted afterwards (first deploy), or on standard input (`--set-secrets`). They are never in an
// argument, in the generated configuration, or in anything this script prints.
//
// All outside effects go through `SetupDeps`, so the tests drive `main` with fakes.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  cleanHouseholdName,
  isInvitableAddress,
  normalizeAddress,
} from "../shared/household-rules.ts";
import { MIN_ADMIN_TOKEN_LENGTH } from "../shared/limits.ts";
import { type LocalConfig, parseJsonc, validateLocal } from "./config-to-wrangler.ts";

// ---- dependencies ------------------------------------------------------------------------------

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Written to the command's standard input, then closed. */
  input?: string;
  /** Replaces the environment the command inherits. */
  env?: Record<string, string | undefined>;
}

export interface SetupDeps {
  /** The repository folder. */
  repoRoot: string;
  /** The environment variables the script may read (HOME, XDG_CONFIG_HOME, PLUNK_API_KEY, ...). */
  env: Record<string, string | undefined>;
  /** Runs a program and waits. Never throws for a non-zero exit. */
  run: (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;
  ask: (question: string, options?: { secret?: boolean }) => Promise<string>;
  /** The file's text, or null when it does not exist. */
  readText: (path: string) => string | null;
  writeText: (path: string, text: string) => void;
  /** Creates the file with mode 0600 only if it does not exist. Returns false when it does. */
  createPrivateFile: (path: string, text: string) => boolean;
  /** Creates the folder (and parents) with mode 0700 when missing. */
  makePrivateDir: (path: string) => void;
  /** A new private (0700) folder outside the repository. */
  makeTempDir: () => string;
  /** Removes a folder and everything in it. */
  removeDir: (path: string) => void;
  /**
   * Runs `cleanup` if the process is told to stop (Ctrl-C or SIGTERM), then exits. Returns the
   * function that stops listening. Used while the temporary secrets folder exists.
   */
  onTerminate: (cleanup: () => void) => () => void;
  /** Writes a file with mode 0600 (used for the temporary secrets file). */
  writePrivateText: (path: string, text: string) => void;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  randomHex: (bytes: number) => string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

// ---- answers and their rules -------------------------------------------------------------------

/**
 * The Worker's secrets by name. None may leak into a child process's environment. ALLOWED_EMAILS is
 * no longer set by setup but stays here, so one in the environment can never reach Wrangler.
 */
export const SECRET_NAMES = [
  "BETTER_AUTH_SECRET",
  "ADMIN_TOKEN",
  "ALLOWED_EMAILS",
  "PLUNK_API_KEY",
  "EMAIL_FROM",
  "APP_URL",
] as const;

export const DEFAULT_WORKER_NAME = "provisions";
export const DEFAULT_APP_NAME = "Provisions";
/** The most addresses the first household can be made with (what `household create` accepts). */
export const MAX_FIRST_HOUSEHOLD_ADDRESSES = 10;
export const DEFAULT_HOUSEHOLD_NAME = "Home";
/** Health checks after a deploy: this many tries, this far apart (a new custom domain needs time). */
export const HEALTH_TRIES = 36;
export const HEALTH_WAIT_MS = 5000;

const WORKER_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@,<>"']+@[^\s@,<>"']+\.[^\s@,<>"']+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A problem with an answer or the environment, in words that are safe to print. */
export class SetupError extends Error {}

export interface Answers {
  workerName: string;
  appName: string;
  customDomain: string | undefined;
  /**
   * Settings setup never asks about but must not lose when it rewrites .provisions.local.json:
   * dropping keepWorkersDev would switch the workers.dev address off on the next deploy.
   */
  contactEmail?: string;
  keepWorkersDev?: boolean;
  /** Kept like keepWorkersDev: dropping it would take the admin pages' host off on the next deploy. */
  adminDomain?: string;
}

export interface SecretAnswers {
  emailFrom: string;
  plunkKey: string;
}

/** The household set-up makes when the deployment has none. */
export interface FirstHousehold {
  name: string;
  emails: string[];
}

export function validateWorkerName(value: string): string {
  const name = value.trim();
  if (!WORKER_NAME.test(name)) {
    throw new SetupError(
      "the Worker name must be 1 to 63 lowercase letters, digits or hyphens, not starting or ending with a hyphen",
    );
  }
  return name;
}

export function validateAppName(value: string): string {
  const name = value.trim();
  const control = [...name].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
  if (name === "" || name.length > 40 || control || /[<>&"']/.test(name)) {
    throw new SetupError(
      "the app name must be 1 to 40 characters without control characters, quotes, < > or &",
    );
  }
  return name;
}

export function validateDomain(value: string): string | undefined {
  const text = value.trim().toLowerCase();
  if (text === "" || text === "none") return undefined;
  if (!HOSTNAME.test(text)) {
    throw new SetupError(
      "the custom domain must be a host name such as list.example.com (no https://, no path)",
    );
  }
  return text;
}

/** The first household's addresses as the Worker will read them (trimmed, lowercased, de-duplicated, each invitable). */
export function validateEmails(value: string): string[] {
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) throw new SetupError("give at least one address for the first household");
  parts.forEach((part, index) => {
    if (!EMAIL.test(part) || !isInvitableAddress(normalizeAddress(part))) {
      throw new SetupError(`address number ${index + 1} in the list is not a valid email address`);
    }
  });
  const list = [...new Set(parts.map(normalizeAddress))];
  if (list.length > MAX_FIRST_HOUSEHOLD_ADDRESSES) {
    throw new SetupError(
      `the first household can start with at most ${MAX_FIRST_HOUSEHOLD_ADDRESSES} addresses; invite the others later`,
    );
  }
  return list;
}

/** The household's name, by the same rule the Worker applies. */
export function validateHouseholdName(value: string): string {
  const name = cleanHouseholdName(value);
  if (name === null) {
    throw new SetupError(
      "the household name must be 1 to 40 letters, digits, spaces, apostrophes, hyphens or ampersands",
    );
  }
  return name;
}

export function validateSender(value: string): string {
  const address = value.trim();
  if (!EMAIL.test(address)) {
    throw new SetupError("the sender must be one email address on a domain you can send from");
  }
  return address;
}

export function validatePlunkKey(value: string): string {
  const key = value.trim();
  const control = [...key].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
  if (key === "" || key.length > 200 || /[\s"'\\]/.test(key) || control) {
    throw new SetupError("the Plunk API key is empty or has spaces or quotes in it");
  }
  return key;
}

// ---- paths -------------------------------------------------------------------------------------

/** The admin token file, exactly where scripts/admin.ts looks for it. */
export function tokenFilePath(env: Record<string, string | undefined>): string {
  const home = env.HOME || homedir();
  const base =
    env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : join(home, ".config");
  return join(base, "provisions", "admin-token");
}

const LOCAL_FILE = ".provisions.local.json";

// ---- the run -----------------------------------------------------------------------------------

type StepState = "done" | "skipped" | "would";

interface Options {
  dryRun: boolean;
  setSecrets: boolean;
  adoptExisting: boolean;
  interactive: boolean;
  flags: {
    workerName?: string;
    appName?: string;
    domain?: string;
    emails?: string;
    emailFrom?: string;
    householdName?: string;
  };
}

const STEP_TITLES = [
  "Check the Cloudflare login",
  "Find or create the D1 database",
  "Write .provisions.local.json and the Wrangler configuration",
  "Apply the D1 migrations",
  "Find or create the admin token file",
  "Build the app",
  "Deploy the Worker",
  "Wait for the deployment",
  "Make the first household",
] as const;

const TOTAL = STEP_TITLES.length;

class Run {
  private readonly hidden = new Set<string>();

  readonly deps: SetupDeps;
  readonly opts: Options;

  constructor(deps: SetupDeps, opts: Options) {
    this.deps = deps;
    this.opts = opts;
  }

  /** Makes a value invisible in everything printed from now on. */
  hide(value: string | undefined): void {
    if (value !== undefined && value.length >= 4) this.hidden.add(value);
  }

  /** Text with every known secret value replaced. */
  clean(text: string): string {
    let out = text;
    for (const value of this.hidden) out = out.split(value).join("<hidden>");
    return out;
  }

  say(text: string): void {
    this.deps.stdout(`${this.clean(text)}\n`);
  }

  /** The program's environment: the script's own, without the Worker secrets' names. */
  childEnv(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...this.deps.env };
    // Wrangler lets the process environment override a secrets file, so none may leak in.
    for (const name of SECRET_NAMES) delete env[name];
    return env;
  }

  /** Runs a program; a non-zero exit is a SetupError that shows the tail of its output, cleaned. */
  async must(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    const result = await this.deps.run(command, args, { env: this.childEnv(), ...options });
    notFoundCheck(command, result);
    if (result.status !== 0) {
      const tail = this.clean(`${result.stderr}\n${result.stdout}`)
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line !== "")
        .slice(-8)
        .join("\n");
      throw new SetupError(
        `${command} ${args.slice(0, 3).join(" ")} failed (exit ${result.status})\n${tail}`,
      );
    }
    return result;
  }

  /** Like deps.run with the cleaned environment, but a non-zero exit is returned, not thrown. */
  async try(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    const result = await this.deps.run(command, args, { env: this.childEnv(), ...options });
    notFoundCheck(command, result);
    return result;
  }
}

/** A program that could not be started is not a failed login or a failed deploy. */
function notFoundCheck(command: string, result: RunResult): void {
  if (result.status !== 127) return;
  throw new SetupError(
    `${command} was not found: install Node.js 24 or later (it includes npx) and run setup again. On Windows, run setup inside WSL (Windows Subsystem for Linux)`,
  );
}

interface Plan {
  answers: Answers;
  secrets: SecretAnswers | null;
  /** The household to make when there is none; null when no addresses were given (an existing deployment). */
  household: FirstHousehold | null;
  workerExists: boolean;
  databaseName: string;
  /** The real database ID in .provisions.local.json, or null when there is none. */
  savedDatabaseId: string | null;
}

function readExistingLocal(deps: SetupDeps): LocalConfig {
  const text = deps.readText(join(deps.repoRoot, LOCAL_FILE));
  if (text === null) return {};
  try {
    return validateLocal(parseJsonc(text));
  } catch (error) {
    throw new SetupError(
      `${LOCAL_FILE} cannot be read (${error instanceof Error ? error.message : "invalid"}); fix or remove it, then run setup again`,
    );
  }
}

async function answer(
  run: Run,
  flag: string | undefined,
  question: string,
  fallback: string | undefined,
  missing: string,
  secret = false,
): Promise<string> {
  if (flag !== undefined) return flag;
  if (!run.opts.interactive) {
    if (fallback !== undefined) return fallback;
    throw new SetupError(missing);
  }
  const suffix = fallback === undefined || secret ? "" : ` [${fallback}]`;
  const reply = (await run.deps.ask(`${question}${suffix}: `, { secret })).trim();
  return reply === "" ? (fallback ?? "") : reply;
}

/** Checks that the Cloudflare login works. Returns false (after saying why) when it does not. */
async function loggedIn(run: Run): Promise<boolean> {
  const result = await run.try("npx", ["wrangler", "whoami", "--json"]);
  return result.status === 0;
}

/**
 * Whether the Worker exists: true, false, or an error when Cloudflare could not say. Guessing
 * "absent" would deploy with a fresh sign-in secret and sign everyone out.
 */
async function workerExists(run: Run, workerName: string): Promise<boolean> {
  const result = await run.try("npx", [
    "wrangler",
    "deployments",
    "list",
    "--name",
    workerName,
    "--json",
  ]);
  if (result.status === 0) return true;
  // Only Cloudflare's own "no such Worker" code counts as absent; any other failure is unknown.
  if (/\bcode: 10007\b/.test(`${result.stderr}\n${result.stdout}`)) return false;
  throw new SetupError(
    "could not tell whether the Worker already exists; check the connection and run setup again",
  );
}

/**
 * A Worker of this name exists and this folder has no record of it. Deploying would replace
 * whatever it runs, so the person must say so: by typing the name again, or with --adopt-existing.
 */
async function confirmAdoption(run: Run, workerName: string): Promise<void> {
  const notRecorded = `a Worker named ${workerName} already exists on this Cloudflare account, and ${LOCAL_FILE} in this folder does not record it. Setup will deploy over it and replace what it runs. If this is not your Provisions deployment, choose another Worker name`;
  if (run.opts.dryRun) {
    run.say(
      `Note: ${notRecorded}. A real run would stop here unless you pass --adopt-existing or type the name to confirm.`,
    );
    return;
  }
  if (run.opts.adoptExisting) return;
  if (!run.opts.interactive) {
    throw new SetupError(
      `${notRecorded}. To deploy over it anyway, run again with --adopt-existing. Nothing was changed`,
    );
  }
  run.say(`Warning: ${notRecorded}.`);
  const reply = (
    await run.deps.ask(`Type the Worker name (${workerName}) again to deploy over it: `)
  ).trim();
  if (reply !== workerName) {
    throw new SetupError("the name was not typed again, so nothing was changed");
  }
}

async function gatherPlan(run: Run): Promise<Plan> {
  const { deps, opts } = run;
  const existing = readExistingLocal(deps);
  const env = deps.env;
  const flags = opts.flags;

  const workerName = validateWorkerName(
    await answer(
      run,
      flags.workerName ?? env.PROVISIONS_WORKER_NAME,
      "Worker name",
      existing.workerName ?? DEFAULT_WORKER_NAME,
      "no Worker name: pass --worker-name",
    ),
  );
  const appName = validateAppName(
    await answer(
      run,
      flags.appName ?? env.PROVISIONS_APP_NAME,
      "App name (shown on the phone)",
      existing.appName ?? DEFAULT_APP_NAME,
      "no app name: pass --app-name",
    ),
  );
  const domainText = await answer(
    run,
    flags.domain ?? env.PROVISIONS_DOMAIN,
    'Custom domain, or "none" to use a workers.dev address',
    existing.customDomain ?? "none",
    "no domain: pass --domain <host> or --domain none",
  );
  const customDomain = validateDomain(domainText);
  const answers: Answers = {
    workerName,
    appName,
    customDomain,
    ...(existing.contactEmail !== undefined ? { contactEmail: existing.contactEmail } : {}),
    // Only with a custom domain: the file is refused otherwise (validateLocal).
    ...(existing.keepWorkersDev === true && customDomain !== undefined
      ? { keepWorkersDev: true }
      : {}),
    // Needs a custom domain too (validateLocal), and must still differ from it.
    ...(existing.adminDomain !== undefined &&
    customDomain !== undefined &&
    existing.adminDomain !== customDomain
      ? { adminDomain: existing.adminDomain }
      : {}),
  };

  const saved = existing.d1DatabaseId;
  const savedDatabaseId =
    saved !== undefined && UUID.test(saved) && !/^[0-]+$/.test(saved.replaceAll("-", ""))
      ? saved
      : null;
  // The Worker this folder records. A file that holds a real database ID and no name was made for
  // the default name: that is what the generated Wrangler configuration uses for it.
  const savedWorkerName =
    existing.workerName ?? (savedDatabaseId !== null ? DEFAULT_WORKER_NAME : undefined);
  // The saved database belongs to the saved Worker. Pointing another Worker at it would let two
  // deployments share one list.
  if (savedDatabaseId !== null && savedWorkerName !== undefined && savedWorkerName !== workerName) {
    throw new SetupError(
      `this folder is set up for Worker ${savedWorkerName}; to make a second deployment use a separate clone of the repository (or remove ${LOCAL_FILE} if the old deployment is gone)`,
    );
  }

  // The read-only lookup that decides whether secrets are needed at all.
  const exists = await workerExists(run, workerName);
  if (exists && savedWorkerName !== workerName) await confirmAdoption(run, workerName);
  const needSecrets = !exists || opts.setSecrets;
  let secrets: SecretAnswers | null = null;
  const emailsGiven = flags.emails ?? env.PROVISIONS_ALLOWED_EMAILS;
  const fromGiven = flags.emailFrom ?? env.PROVISIONS_EMAIL_FROM;
  const keyGiven = env.PLUNK_API_KEY;
  const nameGiven = flags.householdName ?? env.PROVISIONS_HOUSEHOLD_NAME;
  const householdName = validateHouseholdName(nameGiven ?? DEFAULT_HOUSEHOLD_NAME);
  // A new Worker needs the first household's addresses. An existing one needs them only if they are
  // given (the last step then makes a household only when the deployment has none).
  let emails: string[] | null = null;
  if (!exists) {
    emails = validateEmails(
      await answer(
        run,
        emailsGiven,
        "Email addresses of the first household (comma separated; the first is its owner)",
        undefined,
        "no addresses: pass --emails",
      ),
    );
  } else if (emailsGiven !== undefined) {
    emails = validateEmails(emailsGiven);
    if (opts.setSecrets) {
      run.say(
        "Note: --emails does not change the allow-list: set-up never touches ALLOWED_EMAILS. An older deployment that still has it changes it by hand: `npx wrangler secret put ALLOWED_EMAILS`.",
      );
    }
  }
  if (emails !== null) for (const address of emails) run.hide(address);
  if (needSecrets) {
    const emailFrom = validateSender(
      await answer(
        run,
        fromGiven,
        "Sender address for sign-in codes (on your Plunk domain)",
        undefined,
        "no sender: pass --email-from",
      ),
    );
    // A dry run changes nothing and needs no key, so it never asks for one.
    let plunkKey = "";
    if (!opts.dryRun) {
      plunkKey = validatePlunkKey(
        await answer(
          run,
          keyGiven,
          "Plunk secret API key (not shown)",
          undefined,
          "no Plunk API key: set the PLUNK_API_KEY environment variable",
          true,
        ),
      );
      run.hide(plunkKey);
    }
    secrets = { emailFrom, plunkKey };
    run.hide(emailFrom);
  } else if (fromGiven !== undefined) {
    // Given but unused: still checked, so a typo is caught now rather than at the next secret change.
    validateSender(fromGiven);
  }
  return {
    answers,
    secrets,
    household: emails === null ? null : { name: householdName, emails },
    workerExists: exists,
    databaseName: `${workerName}-db`,
    savedDatabaseId,
  };
}

// ---- the steps ---------------------------------------------------------------------------------

function parseDatabases(text: string): { name: string; id: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SetupError("could not read the list of D1 databases from Wrangler");
  }
  if (!Array.isArray(parsed))
    throw new SetupError("could not read the list of D1 databases from Wrangler");
  const out: { name: string; id: string }[] = [];
  for (const entry of parsed) {
    const record = entry as Record<string, unknown> | null;
    const id = record?.uuid ?? record?.database_id;
    if (typeof record?.name === "string" && typeof id === "string" && UUID.test(id)) {
      out.push({ name: record.name, id });
    }
  }
  return out;
}

async function findDatabase(run: Run, name: string): Promise<string | null> {
  const listed = await run.must("npx", ["wrangler", "d1", "list", "--json"]);
  return parseDatabases(listed.stdout).find((database) => database.name === name)?.id ?? null;
}

function localConfigText(answers: Answers, databaseId: string): string {
  const config: LocalConfig = {
    workerName: answers.workerName,
    appName: answers.appName,
    ...(answers.customDomain ? { customDomain: answers.customDomain } : {}),
    ...(answers.contactEmail !== undefined ? { contactEmail: answers.contactEmail } : {}),
    ...(answers.keepWorkersDev === true ? { keepWorkersDev: true } : {}),
    ...(answers.adminDomain !== undefined ? { adminDomain: answers.adminDomain } : {}),
    d1DatabaseId: databaseId,
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Reads the token file's one line, or null when there is none. Never prints it. */
function readToken(run: Run): string | null {
  const text = run.deps.readText(tokenFilePath(run.deps.env));
  if (text === null) return null;
  const token = text.replace(/\r?\n$/, "");
  if (/\s/.test(token) || token.length < MIN_ADMIN_TOKEN_LENGTH) {
    throw new SetupError(
      `the admin token file must be one line of at least ${MIN_ADMIN_TOKEN_LENGTH} characters with no spaces; fix or remove it (it holds the current token), then run setup again`,
    );
  }
  run.hide(token);
  return token;
}

const WORKERS_DEV = /https:\/\/[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.workers\.dev/;

class Setup {
  databaseId: string | null = null;
  deployedUrl: string | null = null;
  /** Whether the first household was made by this run, and whether any invitation was not emailed. */
  householdMade = false;
  notEmailed = false;
  /** Set when APP_URL could not be set or checked this run (invitation emails then cannot be sent). */
  appUrlMissing = false;

  readonly run: Run;
  readonly plan: Plan;

  constructor(run: Run, plan: Plan) {
    this.run = run;
    this.plan = plan;
  }

  private get deps(): SetupDeps {
    return this.run.deps;
  }
  private get dry(): boolean {
    return this.run.opts.dryRun;
  }

  async findOrCreateDatabase(): Promise<StepState> {
    const { databaseName, savedDatabaseId, workerExists } = this.plan;
    // A database named in the local configuration is the deployment's own. Using any other, or
    // making a new one, would point the Worker at an empty database and end every session.
    if (savedDatabaseId !== null) {
      const listed = await this.run.must("npx", ["wrangler", "d1", "list", "--json"]);
      if (!parseDatabases(listed.stdout).some((database) => database.id === savedDatabaseId)) {
        throw new SetupError(
          `the database named in ${LOCAL_FILE} is not in the Cloudflare account Wrangler is logged in to (wrong account, or the file belongs to another deployment); fix the login or remove the file, then run setup again`,
        );
      }
      this.databaseId = savedDatabaseId;
      return "skipped";
    }
    const found = await findDatabase(this.run, databaseName);
    if (found !== null) {
      this.databaseId = found;
      return "skipped";
    }
    if (workerExists) {
      throw new SetupError(
        `the Worker already exists but there is no database named ${databaseName} and ${LOCAL_FILE} has no database ID; find the ID with \`npx wrangler d1 list\`, put it in ${LOCAL_FILE} as d1DatabaseId, and run setup again`,
      );
    }
    if (this.dry) return "would";
    await this.run.must("npx", ["wrangler", "d1", "create", databaseName]);
    const created = await findDatabase(this.run, databaseName);
    if (created === null)
      throw new SetupError("the database was created but is not in the list yet");
    this.databaseId = created;
    return "done";
  }

  async writeConfig(): Promise<StepState> {
    if (this.databaseId === null) return "would"; // a dry run that would have created the database
    const path = join(this.deps.repoRoot, LOCAL_FILE);
    const text = localConfigText(this.plan.answers, this.databaseId);
    const same = this.deps.readText(path) === text;
    if (this.dry) return same ? "skipped" : "would";
    if (!same) this.deps.writeText(path, text);
    await this.run.must("node", ["scripts/config-to-wrangler.ts"]);
    return same ? "skipped" : "done";
  }

  async migrate(): Promise<StepState> {
    if (this.dry) return "would";
    const result = await this.run.must("npx", [
      "wrangler",
      "d1",
      "migrations",
      "apply",
      "DB",
      "--remote",
      "--config",
      "wrangler.jsonc",
    ]);
    return /no migrations to apply/i.test(`${result.stdout}\n${result.stderr}`)
      ? "skipped"
      : "done";
  }

  async adminToken(): Promise<StepState> {
    const path = tokenFilePath(this.deps.env);
    const existing = readToken(this.run);
    if (existing !== null) return "skipped";
    if (this.dry) return "would";
    this.deps.makePrivateDir(dirname(path));
    const token = this.deps.randomHex(32);
    this.run.hide(token);
    if (!this.deps.createPrivateFile(path, `${token}\n`)) {
      // Someone made it between the check and now: it is theirs, so it is kept.
      readToken(this.run);
      return "skipped";
    }
    return "done";
  }

  async build(): Promise<StepState> {
    if (this.dry) return "would";
    await this.run.must("npm", ["run", "build"]);
    return "done";
  }

  async deploy(): Promise<StepState> {
    if (this.dry) return "would";
    const { answers, secrets, workerExists: exists } = this.plan;
    await this.run.must("node", ["scripts/check-deploy-target.ts"]);

    if (!exists) {
      if (secrets === null) throw new SetupError("internal error: the secrets were not collected");
      const token = readToken(this.run);
      if (token === null) throw new SetupError("the admin token file is missing; run setup again");
      const authSecret = this.deps.randomHex(32);
      this.run.hide(authSecret);
      const folder = this.deps.makeTempDir();
      // Ctrl-C or a kill must not leave the secrets file behind.
      const forget = this.deps.onTerminate(() => {
        try {
          this.deps.removeDir(folder);
        } catch {
          // Nothing more can be done while the process is stopping.
        }
      });
      try {
        const inside = relative(resolve(this.deps.repoRoot), resolve(folder));
        if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
          throw new SetupError(
            "the temporary folder for the secrets is inside the repository, so nothing was deployed; set TMPDIR to a folder outside it",
          );
        }
        const file = join(folder, "secrets.json");
        // JSON, because Wrangler expands $ in values of a .env style file.
        this.deps.writePrivateText(
          file,
          JSON.stringify({
            BETTER_AUTH_SECRET: authSecret,
            ADMIN_TOKEN: token,
            PLUNK_API_KEY: secrets.plunkKey,
            EMAIL_FROM: secrets.emailFrom,
          }),
        );
        const result = await this.run.must("npx", ["wrangler", "deploy", "--secrets-file", file]);
        this.deployedUrl = WORKERS_DEV.exec(result.stdout)?.[0] ?? null;
      } finally {
        forget();
        try {
          this.deps.removeDir(folder);
        } catch {
          // The deploy's own result matters more; but the folder holds the secrets.
          this.deps.stderr(
            `Warning: could not remove the temporary folder ${folder}, which holds the Worker secrets. Delete it yourself.\n`,
          );
        }
      }
      await this.putAppUrl();
      return "done";
    }

    if (this.run.opts.setSecrets) {
      if (secrets === null) throw new SetupError("internal error: the secrets were not collected");
      const token = readToken(this.run);
      if (token === null) throw new SetupError("the admin token file is missing");
      const values: [string, string][] = [
        ["ADMIN_TOKEN", token],
        ["PLUNK_API_KEY", secrets.plunkKey],
        ["EMAIL_FROM", secrets.emailFrom],
      ];
      for (const [name, value] of values) {
        await this.run.must(
          "npx",
          ["wrangler", "secret", "put", name, "--name", answers.workerName],
          {
            input: value,
          },
        );
      }
    }
    const result = await this.run.must("npx", ["wrangler", "deploy"]);
    this.deployedUrl = WORKERS_DEV.exec(result.stdout)?.[0] ?? null;
    if (this.run.opts.setSecrets) await this.putAppUrl();
    else await this.putAppUrlIfAbsent();
    return "done";
  }

  /**
   * A re-run on a Worker that exists: sets APP_URL only when the Worker has no such secret (an
   * earlier run may have stopped before setting it), by looking at the secret NAMES. An APP_URL that
   * is already there is never overwritten without --set-secrets: a deployment on its own domain keeps
   * its value. When the names cannot be read, nothing is set and the run says so.
   */
  private async putAppUrlIfAbsent(): Promise<void> {
    const listed = await this.deps.run(
      "npx",
      ["wrangler", "secret", "list", "--name", this.plan.answers.workerName, "--format", "json"],
      { env: this.run.childEnv() },
    );
    let names: string[] | null = null;
    if (listed.status === 0) {
      try {
        const parsed: unknown = JSON.parse(listed.stdout);
        if (Array.isArray(parsed)) {
          names = parsed.map((entry) => String((entry as { name?: unknown })?.name ?? ""));
        }
      } catch {
        names = null;
      }
    }
    if (names === null) {
      this.appUrlMissing = true;
      this.run.say(
        "Note: could not read the Worker's secret names, so APP_URL was not checked or set. Invitation emails need it: run `npx wrangler secret put APP_URL`.",
      );
      return;
    }
    if (!names.includes("APP_URL")) await this.putAppUrl();
  }

  /**
   * Tells the Worker its own address (the Worker secret APP_URL, set the way EMAIL_FROM is), which
   * the invitation email links to. After the deploy, because a workers.dev address is only known
   * from the deploy's output. When the address cannot be told, nothing is set and the invitation
   * email says so (the operator then tells people themselves).
   */
  private async putAppUrl(): Promise<void> {
    const url = this.address();
    if (url === null) {
      this.appUrlMissing = true;
      this.run.say(
        "Note: the deploy output did not show the workers.dev address, so APP_URL was not set and invitation emails will not be sent. Set it with `npx wrangler secret put APP_URL`.",
      );
      return;
    }
    await this.run.must(
      "npx",
      ["wrangler", "secret", "put", "APP_URL", "--name", this.plan.answers.workerName],
      { input: url },
    );
  }

  address(): string | null {
    const domain = this.plan.answers.customDomain;
    return domain ? `https://${domain}` : this.deployedUrl;
  }

  async waitForDeployment(): Promise<StepState> {
    if (this.dry) return "would";
    const url = this.address();
    if (url === null) {
      throw new SetupError(
        'the deploy output did not show the workers.dev address; once it is live, run `npm run admin -- households --url <your-address>` and, if there is none, `npm run admin -- household create "Home" <address> --url <your-address>`',
      );
    }
    let healthy = false;
    for (let attempt = 0; attempt < HEALTH_TRIES && !healthy; attempt++) {
      if (attempt > 0) await this.deps.sleep(HEALTH_WAIT_MS);
      try {
        const response = await this.deps.fetch(`${url}/api/health`);
        healthy = response.ok;
      } catch {
        healthy = false;
      }
    }
    if (!healthy) {
      throw new SetupError(
        `${url} did not answer /api/health in time; a new custom domain can take a few minutes`,
      );
    }
    return "done";
  }

  /**
   * The last step: looks at the deployment's households through the admin tool, and only when there
   * are none makes the first one from the given addresses (the tool readies its list and the Worker
   * emails each person). A deployment that has a household is left exactly as it is.
   */
  async firstHousehold(): Promise<StepState> {
    if (this.dry) return "would";
    const url = this.address();
    if (url === null) throw new SetupError("the deployment's address is not known");
    const listed = await this.run.must("node", ["scripts/admin.ts", "households", "--url", url]);
    if (!/^No households\.$/m.test(listed.stdout)) return "skipped";
    const { household } = this.plan;
    if (household === null) {
      this.run.say(
        '    There is no household yet. Make one with: npm run admin -- household create "<name>" <address>',
      );
      return "skipped";
    }
    const result = await this.run.must("node", [
      "scripts/admin.ts",
      "household",
      "create",
      "--url",
      url,
      // After `--` every word is data, so a name that starts with a hyphen is not read as an option.
      "--",
      household.name,
      ...household.emails,
    ]);
    this.householdMade = true;
    // The result lines name each address; show them as "address 1", "address 2" (in the order
    // given) so the outcome is readable without printing more than set-up otherwise prints.
    let shown = result.stdout;
    household.emails.forEach((address, index) => {
      shown = shown
        .split("\n")
        .map((line) =>
          line.startsWith(`  ${address} `)
            ? `  address ${index + 1} ${line.slice(address.length + 4)}`
            : line,
        )
        .join("\n");
    });
    this.notEmailed = /NOT emailed/.test(shown);
    const said = this.run.clean(shown).trim();
    if (said !== "") this.run.say(`    ${said.split("\n").join("\n    ")}`);
    return "done";
  }
}

function describe(state: StepState): string {
  return state === "would" ? "would do" : state;
}

function nextSteps(run: Run, setup: Setup): void {
  const url = setup.address() ?? "<your-address>";
  const token = tokenFilePath(run.deps.env);
  run.say("");
  if (setup.notEmailed || (setup.householdMade && setup.appUrlMissing)) {
    run.say(
      "Setup is done, but NOT every invitation email was sent (see above). Tell those people yourself, or fix the cause and send again:",
    );
    run.say(
      "  make sure APP_URL is set (`npx wrangler secret put APP_URL`), then `npm run admin -- invite cancel <address> --yes` and `npm run admin -- invite <address>`.",
    );
    run.say("Next:");
  } else {
    run.say("Setup is finished. Next:");
  }
  run.say(
    setup.householdMade
      ? `  1. Open ${url} on a phone and sign in with an address you gave for the first household (the code comes by email).`
      : `  1. Open ${url} on a phone and sign in with an address that has been invited (the code comes by email).`,
  );
  run.say(
    "  2. Add the app to the home screen (Share, then Add to Home Screen on iPhone; the install prompt or menu on Android).",
  );
  run.say(
    "  3. To bring over a history (a simple CSV or a Todoist export), follow docs/import.md.",
  );
  run.say(
    `  4. The admin token is in ${token}. Keep it private; the admin tool reads it from there.`,
  );
  run.say("  5. The address is effectively permanent: phones keep their data per address.");
}

/** The whole run. Returns the exit code. */
export async function main(argv: string[], deps: SetupDeps): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "dry-run": { type: "boolean" },
        "set-secrets": { type: "boolean" },
        "adopt-existing": { type: "boolean" },
        "non-interactive": { type: "boolean" },
        "worker-name": { type: "string" },
        "app-name": { type: "string" },
        domain: { type: "string" },
        emails: { type: "string" },
        "email-from": { type: "string" },
        "household-name": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    deps.stderr(`${error instanceof Error ? error.message : "bad arguments"}\n`);
    return 2;
  }
  if (values.help) {
    deps.stdout(
      "Usage: npm run setup -- [--dry-run] [--set-secrets] [--adopt-existing] [--non-interactive]\n" +
        "         [--worker-name <name>]\n" +
        "         [--app-name <name>] [--domain <host|none>] [--emails <a,b>] [--email-from <address>]\n" +
        "         [--household-name <name>]\n" +
        "--emails: the first household's addresses (the first is its owner); each is invited by email.\n" +
        "--adopt-existing: deploy over a Worker of that name that this folder has no record of.\n" +
        "The Plunk API key is read from PLUNK_API_KEY or asked for without echo.\n",
    );
    return 0;
  }
  const str = (key: string) =>
    typeof values[key] === "string" ? (values[key] as string) : undefined;
  const flags: Options["flags"] = {};
  const set = <K extends keyof Options["flags"]>(key: K, value: string | undefined) => {
    if (value !== undefined) flags[key] = value;
  };
  set("workerName", str("worker-name"));
  set("appName", str("app-name"));
  set("domain", str("domain"));
  set("emails", str("emails"));
  set("emailFrom", str("email-from"));
  set("householdName", str("household-name"));
  const opts: Options = {
    dryRun: values["dry-run"] === true,
    setSecrets: values["set-secrets"] === true,
    adoptExisting: values["adopt-existing"] === true,
    interactive: values["non-interactive"] !== true,
    flags,
  };
  const run = new Run(deps, opts);
  run.hide(deps.env.PLUNK_API_KEY);

  let step = 0;
  try {
    if (opts.dryRun) run.say("Dry run: nothing will be created, written or deployed.");
    step = 1;
    if (!(await loggedIn(run))) {
      throw new SetupError(
        "not logged in to Cloudflare: run `npx wrangler login`, then run setup again",
      );
    }
    // Everything is asked for and checked before the first thing is created.
    step = 0;
    const plan = await gatherPlan(run);
    const setup = new Setup(run, plan);
    // An existing token file that cannot be used is found now, not after a database exists.
    readToken(run);
    run.say(`[1/${TOTAL}] ${STEP_TITLES[0]}: done`);
    const steps: (() => Promise<StepState>)[] = [
      () => setup.findOrCreateDatabase(),
      () => setup.writeConfig(),
      () => setup.migrate(),
      () => setup.adminToken(),
      () => setup.build(),
      () => setup.deploy(),
      () => setup.waitForDeployment(),
      () => setup.firstHousehold(),
    ];
    for (const [offset, runStep] of steps.entries()) {
      step = offset + 2;
      const state = await runStep();
      run.say(`[${step}/${TOTAL}] ${STEP_TITLES[step - 1]}: ${describe(state)}`);
    }
    nextSteps(run, setup);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected error";
    const title = step > 0 ? STEP_TITLES[step - 1] : "";
    deps.stderr(
      `${run.clean(step > 0 ? `Step ${step} (${title}) failed: ${message}` : message)}\n`,
    );
    if (step >= 2) {
      deps.stderr(
        "Everything before this step is saved. Run `npm run setup` again to continue from here.\n",
      );
    }
    return 1;
  }
}

// ---- the real dependencies ---------------------------------------------------------------------

function realRun(root: string): SetupDeps["run"] {
  return (command, args, options) =>
    new Promise((done) => {
      const child = spawn(command, args, {
        cwd: root,
        env: (options?.env ?? process.env) as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", (error) =>
        // 127 means "the program could not be found" (ENOENT), as in a shell.
        done({
          status: (error as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1,
          stdout,
          stderr: `${stderr}${error.message}`,
        }),
      );
      child.on("close", (code) => done({ status: code ?? 1, stdout, stderr }));
      child.stdin.on("error", () => {
        // The program may exit before reading its input; its exit code says what happened.
      });
      child.stdin.end(options?.input ?? "");
    });
}

async function realAsk(question: string, options?: { secret?: boolean }): Promise<string> {
  const muted = new Writable({
    write(chunk, _encoding, callback) {
      if (!options?.secret) process.stdout.write(chunk);
      callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    if (options?.secret) process.stdout.write(question);
    const reply = await rl.question(options?.secret ? "" : question);
    if (options?.secret) process.stdout.write("\n");
    return reply;
  } finally {
    rl.close();
  }
}

export function defaultDeps(repoRoot: string): SetupDeps {
  return {
    repoRoot,
    env: process.env,
    run: realRun(repoRoot),
    ask: realAsk,
    readText: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
    writeText: (path, text) => writeFileSync(path, text),
    createPrivateFile: (path, text) => {
      try {
        const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
          writeFileSync(fd, text);
        } finally {
          closeSync(fd);
        }
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    },
    makePrivateDir: (path) => {
      if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
    },
    makeTempDir: () => {
      const folder = mkdtempSync(join(tmpdir(), "provisions-setup-"));
      chmodSync(folder, 0o700);
      return folder;
    },
    removeDir: (path) => rmSync(path, { recursive: true, force: true }),
    onTerminate: (cleanup) => {
      const handlers = (["SIGINT", "SIGTERM"] as const).map((signal) => {
        const handler = () => {
          cleanup();
          process.exit(signal === "SIGINT" ? 130 : 143);
        };
        process.on(signal, handler);
        return [signal, handler] as const;
      });
      return () => {
        for (const [signal, handler] of handlers) process.off(signal, handler);
      };
    },
    writePrivateText: (path, text) => writeFileSync(path, text, { mode: 0o600 }),
    fetch: (input, init) => fetch(input, { signal: AbortSignal.timeout(10_000), ...init }),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = resolve(import.meta.dirname, "..");
  const deps = defaultDeps(root);
  const args = process.argv.slice(2);
  // Without a terminal there is nobody to ask.
  if (!process.stdin.isTTY && !args.includes("--non-interactive")) args.push("--non-interactive");
  process.exit(await main(args, deps));
}
