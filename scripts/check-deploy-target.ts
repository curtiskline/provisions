// Refuses a deploy that would not go to a real deployment of yours:
//
//   node scripts/check-deploy-target.ts        (npm run deploy runs it after the build)
//
// It stops when
//  - .provisions.local.json is missing or has no real D1 database ID (the placeholder from the
//    example file, or all zeros, is not one);
//  - the generated wrangler.jsonc is older than that file (it names another database);
//  - there is no built Worker configuration (dist/<worker>/wrangler.json) at all;
//  - the build in dist/ was made for another database, or for a Worker name other than the one in
//    .provisions.local.json;
//  - the build in dist/ is the browser-test build. That run (test/e2e/serve.ts) builds with fake
//    secrets and leaves a copy of them in dist/<worker>/.dev.vars; deploying it would publish the
//    test configuration. Its marks are the fake sending key, the test server's APP_URL and
//    ADMIN_SIGN_IN_CODES=on in that vars file, and the LOCAL form of the Worker configuration (which
//    declares the optional settings; see scripts/config-to-wrangler.ts) in wrangler.jsonc or the
//    build's own configuration.
// It never prints a file's content, only what is wrong.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_ONLY_NAMES, parseJsonc, validateLocal } from "./config-to-wrangler.ts";
import { E2E_APP_URL, E2E_FAKE_KEY_PREFIX } from "./e2e-marks.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What the browser-test build writes into its vars file, by name: a value that makes the build a
 * test build (see scripts/e2e-marks.ts, which test/e2e/env.ts builds its values from).
 */
export const E2E_VAR_MARKS: Record<string, (value: string) => boolean> = {
  PLUNK_API_KEY: (value) => value.startsWith(E2E_FAKE_KEY_PREFIX),
  APP_URL: (value) => value === E2E_APP_URL,
  ADMIN_SIGN_IN_CODES: (value) => value === "on",
};

/** The names of a vars file whose values are test marks. Never returns a value. */
export function markedVarNames(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=(['"`]?)(.*)\2$/.exec(line.trim());
    const mark = match?.[1] === undefined ? undefined : E2E_VAR_MARKS[match[1]];
    if (match !== null && mark?.(match[3] as string)) names.push(match[1] as string);
  }
  return names;
}

/** True when a Worker configuration is the local form: it declares a name only that form declares. */
export function isLocalForm(config: unknown): boolean {
  const required = (config as { secrets?: { required?: unknown } } | null)?.secrets?.required;
  return (
    Array.isArray(required) &&
    LOCAL_ONLY_NAMES.some((name) => (required as unknown[]).includes(name))
  );
}

function readJson(path: string): { value?: unknown; error?: string } {
  try {
    return { value: parseJsonc(readFileSync(path, "utf8")) };
  } catch {
    return { error: "cannot be read as JSON" };
  }
}

function databaseIdOf(config: unknown): unknown {
  const list = (config as { d1_databases?: unknown } | null)?.d1_databases;
  return Array.isArray(list)
    ? (list[0] as { database_id?: unknown } | undefined)?.database_id
    : undefined;
}

const isRealId = (id: unknown): id is string =>
  typeof id === "string" && UUID.test(id) && !/^[0-]+$/.test(id.replaceAll("-", ""));

/** The reasons this checkout must not deploy; empty when it may. */
export function checkTarget(root: string): string[] {
  const problems: string[] = [];
  const localPath = join(root, ".provisions.local.json");
  if (!existsSync(localPath)) {
    return ["no .provisions.local.json: run `npm run setup` to create your deployment"];
  }
  const parsed = readJson(localPath);
  if (parsed.error !== undefined) return [`.provisions.local.json ${parsed.error}`];
  let workerName: string | undefined;
  let localId: string | undefined;
  try {
    const local = validateLocal(parsed.value);
    workerName = local.workerName;
    localId = local.d1DatabaseId;
  } catch (error) {
    return [error instanceof Error ? error.message : ".provisions.local.json is not valid"];
  }
  if (!isRealId(localId)) {
    problems.push(
      ".provisions.local.json has no real d1DatabaseId (missing, a placeholder or all zeros): run `npm run setup`",
    );
  }

  const generated = join(root, "wrangler.jsonc");
  if (!existsSync(generated)) {
    problems.push("wrangler.jsonc has not been generated: run `npm run config`");
  } else {
    const config = readJson(generated).value;
    if (databaseIdOf(config) !== localId) {
      problems.push(
        "wrangler.jsonc names a different database from .provisions.local.json: run `npm run config`",
      );
    }
    if (isLocalForm(config)) {
      problems.push(
        "wrangler.jsonc is the local form (for `npm run dev` and the browser tests): run `npm run config`",
      );
    }
  }

  const dist = join(root, "dist");
  if (!existsSync(dist)) {
    problems.push("there is no build in dist/: run `npm run build`");
    return problems;
  }
  let builds = 0;
  for (const entry of readdirSync(dist)) {
    const folder = join(dist, entry);
    if (!statSync(folder).isDirectory()) continue;
    const vars = join(folder, ".dev.vars");
    if (existsSync(vars)) {
      if (markedVarNames(readFileSync(vars, "utf8")).length > 0) {
        problems.push(
          `dist/${entry} is the browser-test build (it carries the test secrets): run \`npm run build\` again`,
        );
      }
    }
    const built = join(folder, "wrangler.json");
    if (existsSync(built)) {
      builds++;
      const config = readJson(built).value as { name?: unknown } | undefined;
      if (isLocalForm(config)) {
        problems.push(
          `dist/${entry} was built from the local form of the configuration: run \`npm run build\` again`,
        );
      }
      if (databaseIdOf(config) !== localId) {
        problems.push(
          `dist/${entry} was built for a different database: run \`npm run build\` again`,
        );
      }
      if (workerName !== undefined && config?.name !== workerName) {
        problems.push(
          `dist/${entry} was built for a different Worker name from the one in .provisions.local.json: run \`npm run build\` again`,
        );
      }
    }
  }
  if (builds === 0) {
    problems.push(
      "there is no built Worker configuration in dist/ (nothing to deploy): run `npm run build`",
    );
  }
  return problems;
}

export function main(root: string): number {
  const problems = checkTarget(root);
  if (problems.length === 0) return 0;
  console.error("Not deploying:");
  for (const problem of problems) console.error(`  ${problem}`);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(resolve(import.meta.dirname, "..")));
}
