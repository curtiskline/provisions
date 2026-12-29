import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  checkTarget,
  E2E_VAR_MARKS,
  main,
  markedVarNames,
} from "../../scripts/check-deploy-target.ts";
import { buildConfig, parseJsonc } from "../../scripts/config-to-wrangler.ts";
import { e2eSecrets, e2eVarsFileText, ensureE2eEnvironment } from "../e2e/env.ts";

const REAL_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_ID = "99999999-8888-4777-8666-555555555555";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "provisions-target-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const put = (path: string, text: string) => {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
};
const wranglerWith = (id: string | undefined, name = "my-list") =>
  JSON.stringify({
    name,
    d1_databases: [id === undefined ? { binding: "DB" } : { binding: "DB", database_id: id }],
  });

/** A checkout that is ready to deploy. */
function ready(id = REAL_ID) {
  put(".provisions.local.json", JSON.stringify({ workerName: "my-list", d1DatabaseId: id }));
  put("wrangler.jsonc", wranglerWith(id));
  put("dist/my-list/wrangler.json", wranglerWith(id));
  put("dist/my-list/.dev.vars", "ADMIN_TOKEN='not-a-test-value-1'\n");
  put("dist/client/index.html", "<html></html>");
}

describe("deploy target check", () => {
  test("passes for a checkout with a real database and its own build", () => {
    ready();
    expect(checkTarget(root)).toEqual([]);
  });

  test("refuses when there is no local configuration", () => {
    expect(checkTarget(root).join("\n")).toContain("npm run setup");
  });

  test.each([
    ["the all-zero placeholder", "00000000-0000-0000-0000-000000000000"],
    ["something that is not an id", "placeholder"],
  ])("refuses %s as the database id", (_name, id) => {
    ready(id);
    expect(checkTarget(root).join("\n")).toContain("no real d1DatabaseId");
  });

  test("refuses a local file with no database id", () => {
    put(".provisions.local.json", JSON.stringify({ workerName: "my-list" }));
    put("wrangler.jsonc", wranglerWith(undefined));
    put("dist/client/index.html", "x");
    expect(checkTarget(root).join("\n")).toContain("no real d1DatabaseId");
  });

  test("refuses a local file that is not valid", () => {
    put(".provisions.local.json", "{ nope");
    expect(checkTarget(root)).toHaveLength(1);
    put(".provisions.local.json", JSON.stringify({ unknownKey: "x" }));
    expect(checkTarget(root).join("\n")).toContain("unknown key");
  });

  test("refuses a generated configuration for another database", () => {
    ready();
    put("wrangler.jsonc", wranglerWith(OTHER_ID));
    expect(checkTarget(root).join("\n")).toContain("npm run config");
  });

  test("refuses a missing generated configuration", () => {
    ready();
    rmSync(join(root, "wrangler.jsonc"));
    expect(checkTarget(root).join("\n")).toContain("npm run config");
  });

  test("refuses when there is no build", () => {
    put(".provisions.local.json", JSON.stringify({ workerName: "my-list", d1DatabaseId: REAL_ID }));
    put("wrangler.jsonc", wranglerWith(REAL_ID));
    expect(checkTarget(root).join("\n")).toContain("npm run build");
  });

  test("refuses a build made for another database or Worker name", () => {
    ready();
    put("dist/my-list/wrangler.json", wranglerWith(OTHER_ID));
    expect(checkTarget(root).join("\n")).toContain("different database");
  });

  test("refuses a build made for another Worker name", () => {
    ready();
    put("dist/my-list/wrangler.json", wranglerWith(REAL_ID, "another"));
    expect(checkTarget(root).join("\n")).toContain(
      "different Worker name from the one in .provisions.local.json",
    );
  });

  test("refuses a dist folder with no built Worker configuration", () => {
    ready();
    rmSync(join(root, "dist/my-list/wrangler.json"));
    expect(checkTarget(root).join("\n")).toContain("no built Worker configuration in dist/");
  });

  test("refuses the browser-test build left in dist", () => {
    ready();
    // The e2e run copies its fake secrets into the build; the real ones are never like this.
    const fake = fakeSecrets();
    put("dist/my-list/.dev.vars", `PLUNK_API_KEY='${fake.PLUNK_API_KEY}'\n`);
    const problems = checkTarget(root).join("\n");
    expect(problems).toContain("browser-test build");
    expect(problems).not.toContain(fake.PLUNK_API_KEY);
  });

  test("recognises the test build by each thing the test build really contains", () => {
    // The vars file is made by the browser run's own builder; one line at a time, so a mark that
    // the builder stopped producing (or a guard that stopped looking for it) shows up here.
    const secrets = fakeSecrets();
    const flagged = Object.keys(secrets).filter((name) => {
      ready();
      put("dist/my-list/.dev.vars", e2eVarsFileText({ [name]: secrets[name] as string }));
      return checkTarget(root).join("\n").includes("browser-test build");
    });
    expect(flagged.sort()).toEqual(Object.keys(E2E_VAR_MARKS).sort());
    // And the whole file, as the run writes it, is of course refused without printing a value.
    ready();
    put("dist/my-list/.dev.vars", e2eVarsFileText(secrets));
    const problems = checkTarget(root).join("\n");
    expect(problems).toContain("browser-test build");
    for (const value of Object.values(secrets)) expect(problems).not.toContain(value);
    expect(markedVarNames(e2eVarsFileText(secrets)).sort()).toEqual(
      Object.keys(E2E_VAR_MARKS).sort(),
    );
  });

  test("a real deployment's vars file is not mistaken for the test build", () => {
    ready();
    put(
      "dist/my-list/.dev.vars",
      "APP_URL='https://list.example.com'\nADMIN_SIGN_IN_CODES='off'\nPLUNK_API_KEY='sk_real'\n",
    );
    expect(checkTarget(root)).toEqual([]);
  });

  test("refuses the local form of the configuration, in wrangler.jsonc and in the build", () => {
    const base = parseJsonc(
      readFileSync(new URL("../../wrangler.base.jsonc", import.meta.url), "utf8"),
    ) as Parameters<typeof buildConfig>[0];
    const localForm = (id: string) =>
      JSON.stringify(buildConfig(base, { workerName: "my-list", d1DatabaseId: id }, "local"));
    const deployForm = (id: string) =>
      JSON.stringify(buildConfig(base, { workerName: "my-list", d1DatabaseId: id }, "deploy"));
    ready();
    put("wrangler.jsonc", deployForm(REAL_ID));
    put("dist/my-list/wrangler.json", deployForm(REAL_ID));
    expect(checkTarget(root)).toEqual([]);
    put("wrangler.jsonc", localForm(REAL_ID));
    expect(checkTarget(root).join("\n")).toContain("wrangler.jsonc is the local form");
    put("wrangler.jsonc", deployForm(REAL_ID));
    put("dist/my-list/wrangler.json", localForm(REAL_ID));
    expect(checkTarget(root).join("\n")).toContain("built from the local form");
  });

  test("main returns the exit code and prints only what is wrong", () => {
    ready();
    expect(main(root)).toBe(0);
    rmSync(join(root, ".provisions.local.json"));
    expect(main(root)).toBe(1);
  });
});

/** The e2e run's secrets, without leaving its variables set for other tests. */
function fakeSecrets(): Record<string, string> {
  const before = { ...process.env };
  try {
    ensureE2eEnvironment();
    return e2eSecrets();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    for (const [key, value] of Object.entries(before)) process.env[key] = value;
  }
}

describe("deploy target check: the address settings", () => {
  test("a local file with contactEmail and keepWorkersDev is a valid target", () => {
    ready();
    put(
      ".provisions.local.json",
      JSON.stringify({
        workerName: "my-list",
        d1DatabaseId: REAL_ID,
        customDomain: "list.example.com",
        keepWorkersDev: true,
        contactEmail: "help@example.com",
      }),
    );
    expect(checkTarget(root)).toEqual([]);
  });

  test("keepWorkersDev without a custom domain is refused, naming the setting", () => {
    ready();
    put(
      ".provisions.local.json",
      JSON.stringify({ workerName: "my-list", d1DatabaseId: REAL_ID, keepWorkersDev: true }),
    );
    expect(checkTarget(root).join("\n")).toContain("keepWorkersDev");
  });
});
