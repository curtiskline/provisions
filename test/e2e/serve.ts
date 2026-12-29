// Builds the app with the e2e run's own fake secrets, PROVES the build used them, then serves it
// with `vite preview` (the Worker, a local Durable Object and a local D1). Playwright starts this
// as its web server (playwright.config.ts). Run with Node, not through a bundler.
//
// Why the repository's `.env.local` (which holds a real sending key) cannot reach this run:
//   - CLOUDFLARE_ENV=e2e makes the Cloudflare Vite plugin read `.dev.vars.e2e` at build time. When
//     any `.dev.vars*` file is found, Wrangler never looks at `.env` or `.env.local`.
//   - CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false switches the `.env*` fallback off as well, so a
//     missing `.dev.vars.e2e` would give a Worker with NO secrets rather than the real ones.
//   - The plugin copies the values it loaded into `dist/provisions/.dev.vars`, and preview serves
//     from that copy. `proveSecrets` below checks the copy holds exactly the generated fake
//     secrets and the three fixed settings, and nothing else, and aborts before any test if not. It never prints a value.
// The plain `.dev.vars` in the repository root is never created, read or changed.
//
// State: the local Durable Object and D1 live in `.wrangler/e2e-state`, wiped at the start of every
// run. Nothing else is deleted: the usual `.wrangler/state` (npm run dev) is not touched.
// E2E_KEEP_STATE=1 keeps the folder from the last run instead, to rehearse an upgrade by hand:
// start the old version, load data, stop it, then start the new version over the same data.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { E2E_PORT, e2eSecrets, ensureE2eEnvironment } from "./env.ts";

const root = path.resolve(import.meta.dirname, "../..");
const stateDir = path.join(root, ".wrangler", "e2e-state");
const varsFile = path.join(root, ".dev.vars.e2e");
const builtVars = path.join(root, "dist", "provisions", ".dev.vars");

ensureE2eEnvironment();
const secrets = e2eSecrets();

function fail(message: string): never {
  console.error(`e2e setup aborted: ${message}`);
  rmSync(varsFile, { force: true });
  process.exit(1);
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Checks the vars file the build copied into dist: exactly the generated fakes and the settings. Prints no value. */
function proveSecrets(): void {
  if (!existsSync(builtVars))
    fail("the build produced no vars file, so the Worker would have none");
  const found = new Map<string, string[]>();
  for (const line of readFileSync(builtVars, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const match = /^([A-Z][A-Z0-9_]*)=(['"`])(.*)\2$/.exec(line);
    if (match === null) fail("the built vars file has a line this check cannot read");
    const [, key, , value] = match as unknown as [string, string, string, string];
    found.set(key, [...(found.get(key) ?? []), value]);
  }
  const expected = Object.keys(secrets).sort();
  const names = [...found.keys()].sort();
  if (names.join(",") !== expected.join(",")) {
    fail(`the built vars file has the wrong set of names: ${names.join(", ")}`);
  }
  for (const [name, value] of Object.entries(secrets)) {
    const values = found.get(name) as string[];
    if (values.length !== 1) fail(`${name} appears ${values.length} times in the built vars file`);
    if (sha(values[0] as string) !== sha(value)) {
      fail(`${name} in the built vars file is not the generated value`);
    }
  }
  console.log("e2e: the built Worker carries exactly the generated fake secrets and settings");
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): void {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} failed`);
}

// A clean state folder, inside the repository's gitignored `.wrangler`, unless asked to keep it.
if (process.env.E2E_KEEP_STATE !== "1") rmSync(stateDir, { recursive: true, force: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  CLOUDFLARE_ENV: "e2e",
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
  E2E_STATE_DIR: stateDir,
};
// Nothing for the real sending service may leak in through the shell.
delete env.PLUNK_API_KEY;

writeFileSync(
  varsFile,
  `${Object.entries(secrets)
    .map(([name, value]) => `${name}='${value}'`)
    .join("\n")}\n`,
  { mode: 0o600 },
);
chmodSync(varsFile, 0o600);

run("node", ["scripts/config-to-wrangler.ts"], env);
run("npx", ["vite", "build"], env);
// The plugin has copied what it needs into dist; the source file is no longer wanted.
rmSync(varsFile, { force: true });
proveSecrets();

// The Better Auth tables, in the e2e state folder (Wrangler's local D1 and the preview share it).
const migrateEnv = { ...env };
delete migrateEnv.CLOUDFLARE_ENV;
run(
  "npx",
  ["wrangler", "d1", "migrations", "apply", "provisions", "--local", "--persist-to", stateDir],
  migrateEnv,
);

const preview = spawn("npx", ["vite", "preview", "--port", String(E2E_PORT), "--strictPort"], {
  cwd: root,
  env,
  stdio: "inherit",
});
const stop = () => preview.kill("SIGTERM");
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("exit", stop);
preview.on("exit", (code) => process.exit(code ?? 0));
