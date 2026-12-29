import { describe, expect, test } from "vitest";
import {
  HEALTH_TRIES,
  main,
  type RunOptions,
  type RunResult,
  SECRET_NAMES,
  type SetupDeps,
  tokenFilePath,
  validateAppName,
  validateDomain,
  validateEmails,
  validatePlunkKey,
  validateSender,
  validateWorkerName,
} from "../../scripts/setup.ts";

// Everything outside the process is faked: the files, the Wrangler commands, the network and the
// random bytes. The secret values are random per run, so a test that finds one in output found a
// real leak and not a coincidence.
const ROOT = "/fake-repo";
const CONFIG_HOME = "/fake-config";
const TOKEN_FILE = `${CONFIG_HOME}/provisions/admin-token`;
const LOCAL_FILE = `${ROOT}/.provisions.local.json`;
const DB_ID = "11111111-2222-4333-8444-555555555555";

const rand = () => crypto.randomUUID().replaceAll("-", "");
const PLUNK_KEY = `sk_${rand()}`;
const EMAILS = "one@example.com,Two@Example.com";
const FROM = "sender@example.com";

interface Call {
  command: string;
  args: string[];
  input?: string;
  env: Record<string, string | undefined>;
}

interface World {
  files: Map<string, string>;
  calls: Call[];
  out: string;
  err: string;
  asked: string[];
  databases: { name: string; uuid: string }[];
  workerExists: boolean;
  loggedIn: boolean;
  migrationsApplied: boolean;
  /** Where each secrets file was when `deploy` ran, and what it held then. */
  secretsFiles: { path: string; text: string }[];
  removed: string[];
  writes: string[];
  deployFails: string | null;
  deployFailsOnce: boolean;
  workerLookupFails: boolean;
  /** What a failing Worker lookup says; the default is a network error. */
  lookupError: string;
  /** Every program is reported as not found (status 127). */
  notFound: boolean;
  tempDir: string;
  removeFails: boolean;
  /** The clean-up functions registered for a Ctrl-C, and how many were taken back. */
  terminators: (() => void)[];
  unregistered: number;
  healthy: boolean;
  /** The deployment already has a household (what `admin households` lists). */
  householdsExist: boolean;
  /** The names `wrangler secret list` shows; a `secret put` adds one. */
  secretNames: Set<string>;
  secretListFails: boolean;
  /** What `household create` reports for each address ("emailed" or "not-emailed"). */
  inviteOutcome: "emailed" | "not-emailed";
  /** What `secret put` does: fail the named secret. */
  putFails: string | null;
  fetched: string[];
  sleeps: number;
  answers: string[];
  randomCalls: number;
}

function world(overrides: Partial<World> = {}): World {
  return {
    files: new Map(),
    calls: [],
    out: "",
    err: "",
    asked: [],
    databases: [],
    workerExists: false,
    loggedIn: true,
    migrationsApplied: false,
    secretsFiles: [],
    removed: [],
    writes: [],
    deployFails: null,
    deployFailsOnce: false,
    workerLookupFails: false,
    lookupError: "network unreachable",
    notFound: false,
    tempDir: "/fake-tmp/setup-1",
    removeFails: false,
    terminators: [],
    unregistered: 0,
    healthy: true,
    householdsExist: false,
    secretNames: new Set(),
    secretListFails: false,
    inviteOutcome: "emailed",
    putFails: null,
    fetched: [],
    sleeps: 0,
    answers: [],
    randomCalls: 0,
    ...overrides,
  };
}

const ok = (stdout = "", stderr = ""): RunResult => ({ status: 0, stdout, stderr });

function makeDeps(w: World, env: Record<string, string | undefined> = {}): SetupDeps {
  const fullEnv = { HOME: "/fake-home", XDG_CONFIG_HOME: CONFIG_HOME, ...env };
  return {
    repoRoot: ROOT,
    env: fullEnv,
    run: async (command: string, args: string[], options?: RunOptions) => {
      w.calls.push({ command, args, input: options?.input, env: options?.env ?? {} });
      const joined = `${command} ${args.join(" ")}`;
      if (w.notFound) return { status: 127, stdout: "", stderr: "spawn npx ENOENT" };
      if (joined.startsWith("npx wrangler whoami")) {
        return w.loggedIn ? ok("{}") : { status: 1, stdout: "", stderr: "not authenticated" };
      }
      if (joined.startsWith("npx wrangler d1 list")) return ok(JSON.stringify(w.databases));
      if (joined.startsWith("npx wrangler d1 create")) {
        w.databases.push({ name: args[3] as string, uuid: DB_ID });
        return ok("created");
      }
      if (joined.startsWith("npx wrangler deployments list")) {
        if (w.workerLookupFails) return { status: 1, stdout: "", stderr: w.lookupError };
        return w.workerExists
          ? ok("[]")
          : {
              status: 1,
              stdout: "",
              stderr: "This Worker does not exist on your account. [code: 10007]",
            };
      }
      if (joined.startsWith("npx wrangler d1 migrations apply")) {
        const result = ok(w.migrationsApplied ? "No migrations to apply!" : "applied 1 migration");
        w.migrationsApplied = true;
        return result;
      }
      if (joined.startsWith("npx wrangler deploy")) {
        const flag = args.indexOf("--secrets-file");
        if (flag >= 0) {
          const path = args[flag + 1] as string;
          w.secretsFiles.push({ path, text: w.files.get(path) ?? "<missing>" });
        }
        if (w.deployFails !== null) {
          if (w.deployFailsOnce) {
            const message = w.deployFails;
            w.deployFails = null;
            return { status: 1, stdout: "", stderr: message };
          }
          return { status: 1, stdout: "", stderr: w.deployFails };
        }
        w.workerExists = true;
        if (flag >= 0) {
          for (const name of ["BETTER_AUTH_SECRET", "ADMIN_TOKEN", "PLUNK_API_KEY", "EMAIL_FROM"])
            w.secretNames.add(name);
        }
        return ok("Deployed https://list.fake-account.workers.dev\n");
      }
      if (joined.startsWith("npx wrangler secret list")) {
        if (w.secretListFails) return { status: 1, stdout: "", stderr: "boom" };
        return ok(
          JSON.stringify([...w.secretNames].map((name) => ({ name, type: "secret_text" }))),
        );
      }
      if (joined.startsWith("npx wrangler secret put")) {
        if (w.putFails === args[3]) return { status: 1, stdout: "", stderr: "put failed" };
        w.secretNames.add(args[3] as string);
        return ok("Success");
      }
      if (joined.startsWith("node scripts/admin.ts init")) {
        return ok("Set up: the list is ready and empty.\n");
      }
      if (joined.startsWith("node scripts/admin.ts households")) {
        return ok(
          w.householdsExist
            ? "household  Home  created 2026-12-28  1 members\n"
            : "No households.\n",
        );
      }
      if (joined.startsWith("node scripts/admin.ts household create")) {
        w.householdsExist = true;
        const line =
          w.inviteOutcome === "emailed"
            ? "invited, email sent"
            : "invited, NOT emailed (the server has no APP_URL setting (or it is not a plain https address))";
        return ok(
          `Household created: household  Home\n  one@example.com  ${line}\n  two@example.com  ${line}\n`,
        );
      }
      // config generation, build and the target check
      return ok();
    },
    ask: async (question, options) => {
      w.asked.push(`${options?.secret ? "(secret) " : ""}${question}`);
      return w.answers.shift() ?? "";
    },
    readText: (path) => w.files.get(path) ?? null,
    writeText: (path, text) => {
      w.writes.push(path);
      w.files.set(path, text);
    },
    createPrivateFile: (path, text) => {
      if (w.files.has(path)) return false;
      w.writes.push(path);
      w.files.set(path, text);
      return true;
    },
    makePrivateDir: (path) => {
      w.writes.push(path);
    },
    makeTempDir: () => w.tempDir,
    onTerminate: (cleanup) => {
      w.terminators.push(cleanup);
      return () => {
        w.unregistered += 1;
      };
    },
    removeDir: (path) => {
      w.removed.push(path);
      if (w.removeFails) throw new Error("EBUSY");
      for (const key of [...w.files.keys()]) if (key.startsWith(path)) w.files.delete(key);
    },
    writePrivateText: (path, text) => {
      w.writes.push(path);
      w.files.set(path, text);
    },
    fetch: (async (input: string | URL | Request) => {
      w.fetched.push(String(input));
      return new Response("{}", { status: w.healthy ? 200 : 503 });
    }) as typeof fetch,
    sleep: async () => {
      w.sleeps += 1;
    },
    randomHex: (bytes) => {
      w.randomCalls += 1;
      return rand()
        .padEnd(bytes * 2, "a")
        .slice(0, bytes * 2);
    },
    stdout: (text) => {
      w.out += text;
    },
    stderr: (text) => {
      w.err += text;
    },
  };
}

const ANSWER_FLAGS = [
  "--non-interactive",
  "--worker-name",
  "my-list",
  "--app-name",
  "Our List",
  "--domain",
  "list.example.com",
  "--emails",
  EMAILS,
  "--email-from",
  FROM,
];

/** The `wrangler deploy` calls only (not `deployments list`). */
const deployCalls = (w: World) =>
  w.calls.filter((call) => call.args[0] === "wrangler" && call.args[1] === "deploy");

const called = (w: World, text: string) =>
  w.calls.filter((call) => `${call.command} ${call.args.join(" ")}`.includes(text));

/** Commands that only read: the ones a dry run may run. */
const READ_ONLY = ["wrangler whoami", "wrangler d1 list", "wrangler deployments list"];

async function runSetup(w: World, argv: string[], env: Record<string, string | undefined> = {}) {
  const code = await main(argv, makeDeps(w, env));
  return code;
}

const everythingPrinted = (w: World) => `${w.out}\n${w.err}`;

describe("setup: a dry run", () => {
  test("lists every step and changes nothing", async () => {
    const w = world();
    const code = await runSetup(w, [...ANSWER_FLAGS, "--dry-run"]);
    expect(code).toBe(0);
    for (let step = 1; step <= 9; step++) expect(w.out).toContain(`[${step}/9]`);
    expect(w.out).toContain("would do");
    expect(w.writes).toEqual([]);
    expect(w.files.size).toBe(0);
    expect(w.databases).toEqual([]);
    for (const call of w.calls) {
      const text = `${call.command} ${call.args.join(" ")}`;
      expect(
        READ_ONLY.some((allowed) => text.includes(allowed)),
        text,
      ).toBe(true);
    }
    expect(w.randomCalls).toBe(0);
  });

  test("shows making the first household as the last step, and sets no allow-list", async () => {
    const w = world();
    await runSetup(w, [...ANSWER_FLAGS, "--dry-run"]);
    const steps = w.out.split("\n").filter((line) => /^\[\d\/9\]/.test(line));
    expect(steps).toHaveLength(9);
    expect(steps.at(-1)).toBe("[9/9] Make the first household: would do");
    expect(w.out).not.toContain("ALLOWED_EMAILS");
    // A dry run never even reads the deployment's households.
    expect(called(w, "admin.ts")).toHaveLength(0);
  });

  test("does not ask for the Plunk key", async () => {
    const w = world();
    await runSetup(w, [...ANSWER_FLAGS, "--dry-run"]);
    expect(w.asked).toEqual([]);
  });
});

describe("setup: a first run", () => {
  test("creates everything in order and deploys with a secrets file", async () => {
    const w = world();
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.err).toBe("");
    expect(code).toBe(0);
    for (let step = 1; step <= 9; step++)
      expect(w.out).toMatch(new RegExp(`\\[${step}/9\\].*: done`));
    expect(w.databases).toEqual([{ name: "my-list-db", uuid: DB_ID }]);

    expect(JSON.parse(w.files.get(LOCAL_FILE) as string)).toEqual({
      workerName: "my-list",
      appName: "Our List",
      customDomain: "list.example.com",
      d1DatabaseId: DB_ID,
    });
    const order = w.calls.map((call) => `${call.command} ${call.args.slice(0, 4).join(" ")}`);
    const at = (text: string) => order.findIndex((line) => line.includes(text));
    expect(at("wrangler d1 create")).toBeLessThan(at("config-to-wrangler"));
    expect(at("config-to-wrangler")).toBeLessThan(at("migrations apply"));
    expect(at("migrations apply")).toBeLessThan(at("run build"));
    expect(at("run build")).toBeLessThan(at("check-deploy-target"));
    expect(at("check-deploy-target")).toBeLessThan(at("wrangler deploy --secrets-file"));
    expect(at("wrangler deploy --secrets-file")).toBeLessThan(at("secret put APP_URL"));
    expect(at("secret put APP_URL")).toBeLessThan(at("admin.ts households"));
    expect(at("admin.ts households")).toBeLessThan(at("admin.ts household create"));
    // The household is the LAST thing set-up does.
    expect(order.at(-1)).toContain("admin.ts household create");
    expect(w.fetched).toEqual(["https://list.example.com/api/health"]);
  });

  test("makes the first household from the addresses, named Home, with the tool", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(called(w, "admin.ts households")[0]?.args).toEqual([
      "scripts/admin.ts",
      "households",
      "--url",
      "https://list.example.com",
    ]);
    // After `--` every word is data, so no name can be read as an option.
    expect(called(w, "admin.ts household create")[0]?.args).toEqual([
      "scripts/admin.ts",
      "household",
      "create",
      "--url",
      "https://list.example.com",
      "--",
      "Home",
      "one@example.com",
      "two@example.com",
    ]);
    expect(called(w, "admin.ts init")).toHaveLength(0);
    // The addresses are hidden in what set-up prints, as before.
    expect(everythingPrinted(w)).not.toContain("one@example.com");
  });

  test("--household-name (or its environment variable) names it", async () => {
    const w = world();
    await runSetup(w, [...ANSWER_FLAGS, "--household-name", "Alder Family"], {
      PLUNK_API_KEY: PLUNK_KEY,
    });
    expect(called(w, "admin.ts household create")[0]?.args).toContain("Alder Family");
    const e = world();
    await runSetup(e, ANSWER_FLAGS, {
      PLUNK_API_KEY: PLUNK_KEY,
      PROVISIONS_HOUSEHOLD_NAME: "Birch & Co",
    });
    expect(called(e, "admin.ts household create")[0]?.args).toContain("Birch & Co");
  });

  test("a household name the Worker would refuse stops the run before anything is created", async () => {
    for (const name of ["<b>x</b>", "", "A".repeat(41), "https://x.example"]) {
      const w = world();
      const code = await runSetup(w, [...ANSWER_FLAGS, "--household-name", name], {
        PLUNK_API_KEY: PLUNK_KEY,
      });
      expect(code, name).toBe(1);
      expect(w.err).toContain("household name");
      expect(w.databases).toEqual([]);
      expect(w.writes).toEqual([]);
    }
  });

  test("a deployment that already has a household is left alone: no second one is made", async () => {
    const w = world({ householdsExist: true });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(0);
    expect(called(w, "admin.ts households")).toHaveLength(1);
    expect(called(w, "admin.ts household create")).toHaveLength(0);
    expect(w.out).toMatch(/\[9\/9\].*: skipped/);
  });

  test("running set-up again after it made the household does not make another", async () => {
    const w = world();
    expect(await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(0);
    expect(called(w, "admin.ts household create")).toHaveLength(1);
    expect(await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(0);
    expect(called(w, "admin.ts household create")).toHaveLength(1);
  });

  test("tells the Worker its own address, as a secret on standard input, and never sets ADMIN_SIGN_IN_CODES or EMAIL_SENDING", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    const puts = called(w, "secret put");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.args).toEqual(["wrangler", "secret", "put", "APP_URL", "--name", "my-list"]);
    expect(puts[0]?.input).toBe("https://list.example.com");
    const everything = JSON.stringify([w.calls, [...w.files.values()], w.secretsFiles]);
    expect(everything).not.toContain("ADMIN_SIGN_IN_CODES");
    expect(everything).not.toContain("EMAIL_SENDING");
    expect(everything).not.toContain("ALLOWED_EMAILS");
  });

  test("without a custom domain the address is the workers.dev one from the deploy output", async () => {
    const w = world();
    const argv = ANSWER_FLAGS.map((arg) => (arg === "list.example.com" ? "none" : arg));
    await runSetup(w, argv, { PLUNK_API_KEY: PLUNK_KEY });
    expect(called(w, "secret put")[0]?.input).toBe("https://list.fake-account.workers.dev");
    expect(called(w, "admin.ts household create")[0]?.args).toContain(
      "https://list.fake-account.workers.dev",
    );
  });

  test("the admin token is generated into the owner-only file and never printed", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    const token = (w.files.get(TOKEN_FILE) as string).trim();
    expect(token).toHaveLength(64);
    expect(everythingPrinted(w)).not.toContain(token);
  });

  test("the secrets reach Wrangler only in the file, which is gone afterwards", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.secretsFiles).toHaveLength(1);
    const file = w.secretsFiles[0] as { path: string; text: string };
    expect(file.path.startsWith(ROOT)).toBe(false);
    expect(file.path.endsWith(".json")).toBe(true);
    const secrets = JSON.parse(file.text) as Record<string, string>;
    // No allow-list any more, and APP_URL goes after the deploy (a workers.dev address is not known before).
    expect(Object.keys(secrets).sort()).toEqual([
      "ADMIN_TOKEN",
      "BETTER_AUTH_SECRET",
      "EMAIL_FROM",
      "PLUNK_API_KEY",
    ]);
    expect(secrets.PLUNK_API_KEY).toBe(PLUNK_KEY);
    expect(secrets.EMAIL_FROM).toBe(FROM);
    expect(secrets.ADMIN_TOKEN).toBe((w.files.get(TOKEN_FILE) as string).trim());
    expect(w.removed).toEqual(["/fake-tmp/setup-1"]);
    expect([...w.files.keys()].some((key) => key.startsWith("/fake-tmp"))).toBe(false);
  });

  test("no secret is in an argument, a printed line or a written file", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    const secrets = JSON.parse((w.secretsFiles[0] as { text: string }).text) as Record<
      string,
      string
    >;
    const values = [
      secrets.BETTER_AUTH_SECRET,
      secrets.ADMIN_TOKEN,
      secrets.PLUNK_API_KEY,
    ] as string[];
    const argsText = w.calls.map((call) => call.args.join(" ")).join("\n");
    const printed = everythingPrinted(w);
    const written = [...w.files.entries()]
      .filter(([path]) => path === LOCAL_FILE)
      .map(([, text]) => text)
      .join("\n");
    for (const value of values) {
      expect(argsText).not.toContain(value);
      expect(printed).not.toContain(value);
      expect(written).not.toContain(value);
    }
    expect(printed).not.toContain("one@example.com");
    expect(written).not.toContain("one@example.com");
    // No child process inherits the secret names, which Wrangler would let override the file.
    for (const call of w.calls) {
      for (const name of SECRET_NAMES) expect(call.env[name]).toBeUndefined();
    }
  });
});

describe("setup: a run after a completed setup", () => {
  async function completed() {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    return w;
  }

  test("skips what exists, deploys without secrets and does not ask for the key", async () => {
    const w = await completed();
    const token = w.files.get(TOKEN_FILE);
    w.calls = [];
    w.out = "";
    w.err = "";
    w.writes = [];
    w.secretsFiles = [];
    const code = await runSetup(w, ["--non-interactive"]);
    expect(w.err).toBe("");
    expect(code).toBe(0);
    expect(w.out).toMatch(/\[2\/9\].*: skipped/);
    expect(w.out).toMatch(/\[3\/9\].*: skipped/);
    expect(w.out).toMatch(/\[4\/9\].*: skipped/);
    expect(w.out).toMatch(/\[5\/9\].*: skipped/);
    expect(called(w, "d1 create")).toHaveLength(0);
    expect(w.secretsFiles).toEqual([]);
    expect(called(w, "secret put")).toHaveLength(0);
    expect(deployCalls(w)[0]?.args).toEqual(["wrangler", "deploy"]);
    expect(w.writes).toEqual([]);
    expect(w.files.get(TOKEN_FILE)).toBe(token);
    expect(w.asked).toEqual([]);
  });

  test("an existing deployment with no household and no addresses given is not given one, and is told how", async () => {
    const w = await completed();
    w.householdsExist = false;
    w.calls = [];
    w.out = "";
    const code = await runSetup(w, ["--non-interactive"]);
    expect(code).toBe(0);
    expect(called(w, "admin.ts household create")).toHaveLength(0);
    expect(w.out).toContain("household create");
    expect(w.out).toMatch(/\[9\/9\].*: skipped/);
  });

  test("--set-secrets pipes each secret to wrangler on standard input", async () => {
    const w = await completed();
    const token = (w.files.get(TOKEN_FILE) as string).trim();
    w.calls = [];
    w.out = "";
    w.err = "";
    const code = await runSetup(
      w,
      ["--non-interactive", "--set-secrets", "--emails", EMAILS, "--email-from", FROM],
      {
        PLUNK_API_KEY: PLUNK_KEY,
      },
    );
    expect(w.err).toBe("");
    expect(code).toBe(0);
    const puts = called(w, "secret put");
    expect(puts.map((call) => call.args[3]).sort()).toEqual([
      "ADMIN_TOKEN",
      "APP_URL",
      "EMAIL_FROM",
      "PLUNK_API_KEY",
    ]);
    expect(puts.find((call) => call.args[3] === "APP_URL")?.input).toBe("https://list.example.com");
    const byName = Object.fromEntries(puts.map((call) => [call.args[3], call.input]));
    expect(byName.PLUNK_API_KEY).toBe(PLUNK_KEY);
    expect(byName.ADMIN_TOKEN).toBe(token);
    for (const call of puts) {
      expect(call.args).toContain("--name");
      expect(call.args.join(" ")).not.toContain(PLUNK_KEY);
      expect(call.args.join(" ")).not.toContain(token);
    }
    expect(everythingPrinted(w)).not.toContain(PLUNK_KEY);
    // The sign-in secret is not regenerated: that would sign everyone out.
    expect(puts.some((call) => call.args[3] === "BETTER_AUTH_SECRET")).toBe(false);
  });

  test("uses the saved answers as defaults when asking", async () => {
    const w = await completed();
    w.asked = [];
    w.answers = ["", "", ""];
    const code = await runSetup(w, []);
    expect(code).toBe(0);
    expect(w.asked.map((q) => q.replace(/:.*$/, ""))).toEqual([
      "Worker name [my-list]",
      "App name (shown on the phone) [Our List]",
      'Custom domain, or "none" to use a workers.dev address [list.example.com]',
    ]);
  });
});

describe("setup: which database it uses", () => {
  const OLD_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const saved = (id: string) =>
    JSON.stringify({ workerName: "my-list", appName: "Our List", d1DatabaseId: id });

  test("a database named in the local config is used even when its name is different", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list", uuid: OLD_ID }] });
    w.files.set(LOCAL_FILE, saved(OLD_ID));
    const code = await runSetup(w, ["--non-interactive"]);
    expect(w.err).toBe("");
    expect(code).toBe(0);
    expect(w.out).toMatch(/\[2\/9\].*: skipped/);
    expect(called(w, "d1 create")).toHaveLength(0);
    expect(w.databases).toHaveLength(1);
    expect(JSON.parse(w.files.get(LOCAL_FILE) as string).d1DatabaseId).toBe(OLD_ID);
  });

  test("a re-run keeps contactEmail and keepWorkersDev (dropping the second would switch workers.dev off)", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list", uuid: OLD_ID }] });
    w.files.set(
      LOCAL_FILE,
      JSON.stringify({
        workerName: "my-list",
        appName: "Our List",
        customDomain: "list.example.com",
        contactEmail: "help@example.com",
        keepWorkersDev: true,
        d1DatabaseId: OLD_ID,
      }),
    );
    const code = await runSetup(w, ["--non-interactive"]);
    expect(w.err).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(w.files.get(LOCAL_FILE) as string)).toMatchObject({
      contactEmail: "help@example.com",
      keepWorkersDev: true,
    });
  });

  test("a re-run keeps adminDomain (dropping it would take the admin pages' host off at the next deploy)", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list", uuid: OLD_ID }] });
    w.files.set(
      LOCAL_FILE,
      JSON.stringify({
        workerName: "my-list",
        appName: "Our List",
        customDomain: "list.example.com",
        adminDomain: "admin.example.com",
        d1DatabaseId: OLD_ID,
      }),
    );
    const code = await runSetup(w, ["--non-interactive"]);
    expect(w.err).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(w.files.get(LOCAL_FILE) as string)).toMatchObject({
      customDomain: "list.example.com",
      adminDomain: "admin.example.com",
    });
  });

  test("a saved ID that is not in the account stops the run before anything changes", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    w.files.set(LOCAL_FILE, saved(OLD_ID));
    const before = w.files.get(LOCAL_FILE);
    const code = await runSetup(w, ["--non-interactive"]);
    expect(code).toBe(1);
    expect(w.err).toContain("not in the Cloudflare account");
    expect(called(w, "d1 create")).toHaveLength(0);
    expect(w.files.get(LOCAL_FILE)).toBe(before);
    expect(w.writes).toEqual([]);
    expect(deployCalls(w)).toHaveLength(0);
  });

  test("a placeholder ID in the local config falls back to the name", async () => {
    const w = world();
    w.files.set(LOCAL_FILE, saved("00000000-0000-0000-0000-000000000000"));
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(0);
    expect(w.databases).toEqual([{ name: "my-list-db", uuid: DB_ID }]);
  });

  test("an existing Worker with no local config uses the database found by name", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    const code = await runSetup(w, [
      "--non-interactive",
      "--adopt-existing",
      "--worker-name",
      "my-list",
      "--app-name",
      "x",
      "--domain",
      "none",
    ]);
    expect(code).toBe(0);
    expect(w.databases).toHaveLength(1);
    expect(JSON.parse(w.files.get(LOCAL_FILE) as string).d1DatabaseId).toBe(DB_ID);
  });

  test("an existing Worker with no local config and no database by that name stops", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list", uuid: OLD_ID }] });
    const code = await runSetup(w, [
      "--non-interactive",
      "--adopt-existing",
      "--worker-name",
      "my-list",
      "--app-name",
      "x",
      "--domain",
      "none",
    ]);
    expect(code).toBe(1);
    expect(w.err).toContain("Worker already exists");
    expect(w.err).toContain("npx wrangler d1 list");
    expect(called(w, "d1 create")).toHaveLength(0);
    expect(w.databases).toHaveLength(1);
    expect(w.writes).toEqual([]);
  });
});

describe("setup: the token file", () => {
  test("an existing token file is never overwritten", async () => {
    const w = world();
    const existing = `${"a1".repeat(32)}\n`;
    w.files.set(TOKEN_FILE, existing);
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.files.get(TOKEN_FILE)).toBe(existing);
    expect(w.out).toMatch(/\[5\/9\].*: skipped/);
    const secrets = JSON.parse((w.secretsFiles[0] as { text: string }).text) as Record<
      string,
      string
    >;
    expect(secrets.ADMIN_TOKEN).toBe(existing.trim());
  });

  test("a token file created by someone else a moment earlier is kept", async () => {
    const w = world();
    const deps = makeDeps(w, { PLUNK_API_KEY: PLUNK_KEY });
    const original = deps.createPrivateFile;
    deps.createPrivateFile = (path, text) => {
      w.files.set(path, `${"b2".repeat(32)}\n`);
      return original(path, text);
    };
    const code = await main(ANSWER_FLAGS, deps);
    expect(code).toBe(0);
    expect(w.files.get(TOKEN_FILE)).toBe(`${"b2".repeat(32)}\n`);
  });

  test("an unusable existing token file stops the run before anything is created", async () => {
    const w = world();
    w.files.set(TOKEN_FILE, "too-short\n");
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(called(w, "d1 create")).toHaveLength(0);
    expect(w.files.get(TOKEN_FILE)).toBe("too-short\n");
    expect(everythingPrinted(w)).not.toContain("too-short");
  });

  test("the file is where the admin tool looks for it", () => {
    expect(tokenFilePath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/provisions/admin-token");
    expect(tokenFilePath({ HOME: "/h" })).toBe("/h/.config/provisions/admin-token");
    // A relative XDG_CONFIG_HOME is ignored, as the admin tool ignores it.
    expect(tokenFilePath({ HOME: "/h", XDG_CONFIG_HOME: "x" })).toBe(
      "/h/.config/provisions/admin-token",
    );
  });
});

describe("setup: answers are checked before anything is created", () => {
  test.each([
    ["a bad allowed address", ["--emails", "one@example.com,not-an-address"]],
    ["an empty allow-list", ["--emails", " , "]],
    ["a bad sender", ["--email-from", "sender"]],
    ["a bad Worker name", ["--worker-name", "My List"]],
    ["a bad domain", ["--domain", "https://list.example.com/"]],
  ])("%s", async (_name, override) => {
    const w = world();
    const argv = [...ANSWER_FLAGS];
    for (let i = 0; i < override.length; i += 2) {
      const at = argv.indexOf(override[i] as string);
      argv[at + 1] = override[i + 1] as string;
    }
    const code = await runSetup(w, argv, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.databases).toEqual([]);
    expect(w.writes).toEqual([]);
    expect(called(w, "d1 create")).toHaveLength(0);
    expect(called(w, "run build")).toHaveLength(0);
    expect(w.err).not.toContain("Run `npm run setup` again");
    expect(w.err).not.toContain("not-an-address");
  });

  test("a missing Plunk key stops a non-interactive run before anything is created", async () => {
    const w = world();
    const code = await runSetup(w, ANSWER_FLAGS);
    expect(code).toBe(1);
    expect(w.err).toContain("PLUNK_API_KEY");
    expect(w.databases).toEqual([]);
    expect(w.writes).toEqual([]);
  });

  test("a missing answer is an error when not interactive", async () => {
    const w = world();
    const code = await runSetup(
      w,
      ["--non-interactive", "--worker-name", "my-list", "--app-name", "x"],
      {
        PLUNK_API_KEY: PLUNK_KEY,
      },
    );
    expect(code).toBe(1);
    expect(w.err).toContain("--emails");
    expect(w.databases).toEqual([]);
  });

  test("the Plunk key is asked for without echo when interactive", async () => {
    const w = world();
    w.answers = ["", "", "list.example.com", "", ""];
    const code = await runSetup(w, ["--emails", EMAILS, "--email-from", FROM]);
    // The key answer is empty, so the run stops, but it was asked for as a secret.
    expect(code).toBe(1);
    expect(w.asked.some((q) => q.startsWith("(secret) Plunk"))).toBe(true);
    expect(w.databases).toEqual([]);
  });

  test("not being logged in stops the run with the command to run", async () => {
    const w = world({ loggedIn: false });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.err).toContain("npx wrangler login");
    expect(w.calls).toHaveLength(1);
  });

  test("when Cloudflare cannot say whether the Worker exists, nothing is deployed", async () => {
    const w = world({ workerLookupFails: true });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(deployCalls(w)).toHaveLength(0);
    expect(w.databases).toEqual([]);
  });

  test("an unreadable local configuration stops the run", async () => {
    const w = world();
    w.files.set(LOCAL_FILE, "{ not json");
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.databases).toEqual([]);
  });
});

describe("setup: a failure", () => {
  test("at deploy leaves the local config written and says what to run again", async () => {
    const w = world({ deployFails: "build upload failed" });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.files.has(LOCAL_FILE)).toBe(true);
    expect(w.files.has(TOKEN_FILE)).toBe(true);
    expect(w.err).toContain("Step 7");
    expect(w.err).toContain("Run `npm run setup` again");
    expect(w.err).toContain("build upload failed");
    expect(called(w, "admin.ts init")).toHaveLength(0);
  });

  test("at deploy still removes the temporary secrets file", async () => {
    const w = world({ deployFails: "boom" });
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.secretsFiles).toHaveLength(1);
    expect(w.removed).toEqual(["/fake-tmp/setup-1"]);
    expect([...w.files.keys()].some((key) => key.startsWith("/fake-tmp"))).toBe(false);
  });

  test("never shows a secret that the failing program printed", async () => {
    const w = world({ deployFails: `rejected value ${PLUNK_KEY} in the request` });
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.err).toContain("Step 7");
    expect(everythingPrinted(w)).not.toContain(PLUNK_KEY);
  });

  test("a second run after a failed deploy continues and succeeds", async () => {
    const w = world({ deployFails: "temporary", deployFailsOnce: true });
    expect(await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(1);
    w.out = "";
    w.err = "";
    expect(await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(0);
    expect(w.out).toMatch(/\[2\/9\].*: skipped/);
    expect(w.out).toMatch(/\[7\/9\].*: done/);
    expect(w.secretsFiles).toHaveLength(2);
  });

  test("the health wait is bounded and names the address", async () => {
    const w = world({ healthy: false });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.fetched).toHaveLength(HEALTH_TRIES);
    expect(w.sleeps).toBe(HEALTH_TRIES - 1);
    expect(w.err).toContain("Step 8");
    expect(w.err).toContain("https://list.example.com");
    expect(called(w, "admin.ts init")).toHaveLength(0);
  });

  test("without a custom domain the address comes from the deploy output", async () => {
    const w = world();
    const argv = ANSWER_FLAGS.map((arg) => (arg === "list.example.com" ? "none" : arg));
    const code = await runSetup(w, argv, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(0);
    expect(w.fetched).toEqual(["https://list.fake-account.workers.dev/api/health"]);
    expect(JSON.parse(w.files.get(LOCAL_FILE) as string)).not.toHaveProperty("customDomain");
  });
});

describe("setup: the answer rules", () => {
  test("Worker names", () => {
    expect(validateWorkerName(" my-list ")).toBe("my-list");
    for (const bad of ["", "-a", "a-", "A", "a b", "a".repeat(64)]) {
      expect(() => validateWorkerName(bad), bad).toThrow();
    }
  });

  test("app names", () => {
    expect(validateAppName(" Our List ")).toBe("Our List");
    for (const bad of ["", "x".repeat(41), "a<b", "a\nb"]) {
      expect(() => validateAppName(bad), bad).toThrow();
    }
  });

  test("domains", () => {
    expect(validateDomain("")).toBeUndefined();
    expect(validateDomain("None")).toBeUndefined();
    expect(validateDomain("List.Example.com")).toBe("list.example.com");
    for (const bad of [
      "https://a.example.com",
      "a.example.com/x",
      "localhost",
      "a b.example.com",
    ]) {
      expect(() => validateDomain(bad), bad).toThrow();
    }
  });

  test("the first household's addresses are normalised the way the Worker reads them", () => {
    expect(validateEmails("A@Example.com, b@example.com,a@example.com,")).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
    expect(() => validateEmails("a@example.com b@example.com")).toThrow();
    expect(() => validateEmails("")).toThrow();
    // `household create` takes at most ten.
    expect(
      validateEmails(Array.from({ length: 10 }, (_, i) => `p${i}@example.com`).join(",")),
    ).toHaveLength(10);
    expect(() =>
      validateEmails(Array.from({ length: 11 }, (_, i) => `p${i}@example.com`).join(",")),
    ).toThrow();
    // An address the Worker would refuse to invite is refused now.
    expect(() => validateEmails("a@localhost")).toThrow();
    expect(() => validateEmails("a b@example.com")).toThrow();
  });

  test("the sender and the key", () => {
    expect(validateSender(" sender@example.com ")).toBe("sender@example.com");
    expect(() => validateSender("a@example.com,b@example.com")).toThrow();
    expect(validatePlunkKey(` ${PLUNK_KEY} `)).toBe(PLUNK_KEY);
    for (const bad of ["", "a b", 'a"b', "a\nb"]) expect(() => validatePlunkKey(bad)).toThrow();
  });

  test("the error for a bad key does not repeat it", () => {
    try {
      validatePlunkKey("has space inside");
    } catch (error) {
      expect(String(error)).not.toContain("has space inside");
    }
  });
});

describe("setup: a Worker this folder has no record of", () => {
  const OTHER_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const BARE = ["--worker-name", "my-list", "--app-name", "x", "--domain", "none"];

  test("a non-interactive run stops, says what to do and changes nothing", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    const code = await runSetup(w, ["--non-interactive", ...BARE]);
    expect(code).toBe(1);
    expect(w.err).toContain("a Worker named my-list already exists on this Cloudflare account");
    expect(w.err).toContain(
      "If this is not your Provisions deployment, choose another Worker name",
    );
    expect(w.err).toContain("--adopt-existing");
    expect(w.writes).toEqual([]);
    expect(deployCalls(w)).toHaveLength(0);
  });

  test("--adopt-existing lets it go on", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    const code = await runSetup(w, ["--non-interactive", "--adopt-existing", ...BARE]);
    expect(code).toBe(0);
    expect(deployCalls(w)).toHaveLength(1);
  });

  test("a saved file for another Worker with no real database does not count as a record", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    w.files.set(LOCAL_FILE, JSON.stringify({ workerName: "old-name" }));
    const code = await runSetup(w, ["--non-interactive", ...BARE]);
    expect(code).toBe(1);
    expect(w.err).toContain("choose another Worker name");
  });

  test("interactively it asks for the name again, and goes on only when that matches", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    w.answers = ["my-list"];
    expect(await runSetup(w, BARE)).toBe(0);
    expect(w.out).toContain("already exists on this Cloudflare account");
    expect(w.asked).toEqual(["Type the Worker name (my-list) again to deploy over it: "]);
    expect(deployCalls(w)).toHaveLength(1);
  });

  test("interactively, anything else stops with nothing changed", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    w.answers = ["yes"];
    expect(await runSetup(w, BARE)).toBe(1);
    expect(w.err).toContain("the name was not typed again, so nothing was changed");
    expect(w.writes).toEqual([]);
    expect(deployCalls(w)).toHaveLength(0);
  });

  test("a dry run reports it and does not ask", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list-db", uuid: DB_ID }] });
    const code = await runSetup(w, [...BARE, "--dry-run"]);
    expect(code).toBe(0);
    expect(w.out).toContain("Note: a Worker named my-list already exists");
    expect(w.out).toContain("choose another Worker name");
    expect(w.asked).toEqual([]);
    expect(w.writes).toEqual([]);
  });

  test("a saved Worker name that matches is a record, so nothing is asked", async () => {
    const w = world({ workerExists: true, databases: [{ name: "my-list", uuid: OTHER_ID }] });
    w.files.set(LOCAL_FILE, JSON.stringify({ workerName: "my-list", d1DatabaseId: OTHER_ID }));
    expect(await runSetup(w, ["--non-interactive", ...BARE])).toBe(0);
  });

  test("a saved file with a real database and no name records the default Worker name", async () => {
    const w = world({ workerExists: true, databases: [{ name: "provisions", uuid: OTHER_ID }] });
    w.files.set(LOCAL_FILE, JSON.stringify({ d1DatabaseId: OTHER_ID }));
    expect(await runSetup(w, ["--non-interactive"])).toBe(0);
    expect(w.err).not.toContain("already exists on this Cloudflare account");
    expect(deployCalls(w)).toHaveLength(1);
  });

  test("a saved file with a real database and no name is not reused for another name", async () => {
    const w = world({ workerExists: false, databases: [{ name: "provisions", uuid: OTHER_ID }] });
    w.files.set(LOCAL_FILE, JSON.stringify({ d1DatabaseId: OTHER_ID }));
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.err).toContain("this folder is set up for Worker provisions");
    expect(w.writes).toEqual([]);
  });

  test("a saved real database for another Worker name is never reused", async () => {
    const w = world({ workerExists: false, databases: [{ name: "old-db", uuid: OTHER_ID }] });
    w.files.set(LOCAL_FILE, JSON.stringify({ workerName: "old-name", d1DatabaseId: OTHER_ID }));
    const before = w.files.get(LOCAL_FILE);
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.err).toContain("this folder is set up for Worker old-name");
    expect(w.err).toContain("a separate clone");
    expect(w.err).toContain(".provisions.local.json if the old deployment is gone");
    expect(w.files.get(LOCAL_FILE)).toBe(before);
    expect(w.writes).toEqual([]);
    expect(w.databases).toEqual([{ name: "old-db", uuid: OTHER_ID }]);
    expect(called(w, "deployments list")).toHaveLength(0);
  });
});

describe("setup: telling a missing Worker from an unknown answer", () => {
  test.each([
    "This Worker does not exist",
    "Worker not found",
    "A request to the Cloudflare API failed. does not exist (not found)",
  ])("%s without Cloudflare's code is not taken as absent", async (lookupError) => {
    const w = world({ workerLookupFails: true, lookupError });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.err).toContain("could not tell whether the Worker already exists");
    expect(deployCalls(w)).toHaveLength(0);
    expect(w.databases).toEqual([]);
  });
});

describe("setup: the temporary secrets folder", () => {
  test("a Ctrl-C while it exists removes it, and it is let go afterwards", async () => {
    const w = world();
    const deps = makeDeps(w, { PLUNK_API_KEY: PLUNK_KEY });
    const original = deps.run;
    let removedByHandler = false;
    deps.run = async (command, args, options) => {
      if (args[0] === "wrangler" && args[1] === "deploy") {
        expect(w.terminators).toHaveLength(1);
        w.terminators[0]?.();
        removedByHandler = w.removed.includes("/fake-tmp/setup-1");
      }
      return original(command, args, options);
    };
    expect(await main(ANSWER_FLAGS, deps)).toBe(0);
    expect(removedByHandler).toBe(true);
    expect(w.unregistered).toBe(1);
  });

  test("it is let go even when the deploy fails", async () => {
    const w = world({ deployFails: "boom" });
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.terminators).toHaveLength(1);
    expect(w.unregistered).toBe(1);
  });

  test("a failed removal warns, names the folder and keeps the deploy's own result", async () => {
    const w = world({ removeFails: true });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(0);
    expect(w.err).toContain(
      "Warning: could not remove the temporary folder /fake-tmp/setup-1, which holds the Worker secrets. Delete it yourself.",
    );
    const failing = world({ removeFails: true, deployFails: "build upload failed" });
    expect(await runSetup(failing, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(1);
    expect(failing.err).toContain("build upload failed");
    expect(failing.err).toContain("/fake-tmp/setup-1");
  });

  test("a folder inside the repository is refused and removed", async () => {
    const w = world({ tempDir: `${ROOT}/tmp/setup-1` });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.err).toContain("temporary folder for the secrets is inside the repository");
    expect(w.secretsFiles).toEqual([]);
    expect(deployCalls(w)).toHaveLength(0);
    expect(w.removed).toEqual([`${ROOT}/tmp/setup-1`]);
  });
});

describe("setup: a program that cannot be found", () => {
  test("says npx was not found and that Windows needs WSL, not 'not logged in'", async () => {
    const w = world({ notFound: true });
    const code = await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(code).toBe(1);
    expect(w.err).toContain("npx was not found");
    expect(w.err).toContain("On Windows, run setup inside WSL");
    expect(w.err).not.toContain("not logged in");
  });
});

describe("setup: the help text", () => {
  test("names --adopt-existing", async () => {
    const w = world();
    expect(await runSetup(w, ["--help"])).toBe(0);
    expect(w.out).toContain("--adopt-existing");
  });
});

describe("setup: review fixes", () => {
  const putsOf = (w: World, name: string) =>
    called(w, "secret put").filter((call) => call.args[3] === name);

  test("a re-run after APP_URL could not be set sets it, then the household is made with emails", async () => {
    const w = world({ putFails: "APP_URL" });
    expect(await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(1);
    expect(w.err).toContain("Step 7");
    expect(w.secretNames.has("APP_URL")).toBe(false);
    expect(called(w, "household create")).toHaveLength(0);
    w.putFails = null;
    w.out = "";
    w.err = "";
    expect(await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(0);
    expect(w.secretNames.has("APP_URL")).toBe(true);
    expect(putsOf(w, "APP_URL").at(-1)?.input).toBe("https://list.example.com");
    expect(called(w, "household create")).toHaveLength(1);
    expect(w.out).toContain("Setup is finished.");
  });

  test("a re-run never overwrites an APP_URL that is already there", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    w.calls = [];
    expect(await runSetup(w, ["--non-interactive"])).toBe(0);
    expect(called(w, "secret list")).toHaveLength(1);
    expect(called(w, "secret put")).toHaveLength(0);
    // --set-secrets is the way to change it.
    expect(
      await runSetup(w, ["--non-interactive", "--set-secrets", "--email-from", FROM], {
        PLUNK_API_KEY: PLUNK_KEY,
      }),
    ).toBe(0);
    expect(putsOf(w, "APP_URL")).toHaveLength(1);
  });

  test("when the secret names cannot be read, nothing is set and the run says so", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    w.secretNames.delete("APP_URL");
    w.secretListFails = true;
    w.calls = [];
    w.out = "";
    expect(await runSetup(w, ["--non-interactive"])).toBe(0);
    expect(called(w, "secret put")).toHaveLength(0);
    expect(w.out).toContain("APP_URL was not checked or set");
  });

  test("when invitations were not emailed the last lines say so instead of finished", async () => {
    const w = world({ inviteOutcome: "not-emailed" });
    expect(await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY })).toBe(0);
    expect(w.out).not.toContain("Setup is finished");
    expect(w.out).toContain("NOT every invitation email was sent");
    expect(w.out).toContain("invite cancel");
  });

  test("the household result shows each address's outcome without the addresses", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.out).toContain("address 1 invited, email sent");
    expect(w.out).toContain("address 2 invited, email sent");
    expect(w.out).not.toContain("<hidden>");
    expect(everythingPrinted(w)).not.toContain("one@example.com");
  });

  test("--set-secrets with --emails says the allow-list is unchanged and how to change it", async () => {
    const w = world();
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    w.out = "";
    await runSetup(
      w,
      ["--non-interactive", "--set-secrets", "--emails", EMAILS, "--email-from", FROM],
      { PLUNK_API_KEY: PLUNK_KEY },
    );
    expect(w.out).toContain("--emails does not change the allow-list");
    expect(w.out).toContain("npx wrangler secret put ALLOWED_EMAILS");
    // Without --set-secrets there is nothing to say.
    w.out = "";
    await runSetup(w, ["--non-interactive", "--emails", EMAILS]);
    expect(w.out).not.toContain("does not change the allow-list");
  });

  test("the final text does not claim a household was given when that step was skipped", async () => {
    const w = world({ householdsExist: true });
    await runSetup(w, ANSWER_FLAGS, { PLUNK_API_KEY: PLUNK_KEY });
    expect(w.out).toMatch(/\[9\/9\].*: skipped/);
    expect(w.out).not.toContain("an address you gave for the first household");
    expect(w.out).toContain("an address that has been invited");
  });
});
