import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { generate, LOCAL_ONLY_NAMES, parseJsonc } from "../../scripts/config-to-wrangler.ts";
import { e2eSecrets, e2eVarsFileText, ensureE2eEnvironment, parseVarsFile } from "../e2e/env.ts";

const BASE = readFileSync(new URL("../../wrangler.base.jsonc", import.meta.url), "utf8");

function tree(local?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "provisions-config-"));
  writeFileSync(join(dir, "wrangler.base.jsonc"), BASE);
  if (local !== undefined)
    writeFileSync(join(dir, ".provisions.local.json"), JSON.stringify(local));
  return dir;
}

const read = (dir: string) =>
  parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as {
    name: string;
    vars: Record<string, string>;
    d1_databases?: { binding: string; database_id?: string; migrations_dir?: string }[];
    routes?: { pattern: string }[];
    secrets?: { required: string[] };
    workers_dev?: boolean;
  };

describe("config-to-wrangler", () => {
  test("no local file gives defaults and a local-only D1 binding with no id", () => {
    const dir = tree();
    generate(dir);
    const out = read(dir);
    expect(out.name).toBe("provisions");
    expect(out.vars.APP_NAME).toBe("Provisions");
    expect(out.d1_databases?.[0]?.binding).toBe("DB");
    expect(out.d1_databases?.[0]?.migrations_dir).toBe("migrations");
    expect(out.d1_databases?.[0]?.database_id).toBeUndefined();
    expect(out.routes).toBeUndefined();
  });

  test("a deployment is reachable at workers.dev unless it has a custom domain", () => {
    const plain = tree();
    generate(plain);
    expect(read(plain).workers_dev).toBe(true);
    const custom = tree({ customDomain: "list.example.com" });
    generate(custom);
    expect(read(custom).workers_dev).toBe(false);
    expect(read(custom).routes?.[0]?.pattern).toBe("list.example.com");
  });

  test("keepWorkersDev keeps the workers.dev address on next to the custom domain", () => {
    const both = tree({ customDomain: "list.example.com", keepWorkersDev: true });
    generate(both);
    expect(read(both).workers_dev).toBe(true);
    expect(read(both).routes?.[0]?.pattern).toBe("list.example.com");
    // Left out or false: the custom domain is the only address.
    for (const local of [
      { customDomain: "list.example.com" },
      { customDomain: "list.example.com", keepWorkersDev: false },
    ]) {
      const dir = tree(local);
      generate(dir);
      expect(read(dir).workers_dev).toBe(false);
    }
  });

  test("keepWorkersDev is a boolean and needs a custom domain", () => {
    expect(() => generate(tree({ keepWorkersDev: true }))).toThrow(/needs "customDomain"/);
    for (const bad of ["true", "false", 1, null]) {
      expect(() =>
        generate(tree({ customDomain: "list.example.com", keepWorkersDev: bad })),
      ).toThrow(/true or false/);
    }
    // false without a domain says nothing the default does not already say.
    const dir = tree({ keepWorkersDev: false });
    generate(dir);
    expect(read(dir).workers_dev).toBe(true);
  });

  test("contactEmail becomes the plain variable CONTACT_EMAIL, never a secret name", () => {
    const dir = tree({ contactEmail: " help@example.com " });
    generate(dir);
    expect(read(dir).vars.CONTACT_EMAIL).toBe("help@example.com");
    expect(read(dir).secrets?.required).not.toContain("CONTACT_EMAIL");
    const local = tree({ contactEmail: "help@example.com" });
    generate(local, "local");
    expect(read(local).secrets?.required).not.toContain("CONTACT_EMAIL");
    expect(read(local).vars.CONTACT_EMAIL).toBe("help@example.com");
    const none = tree();
    generate(none);
    expect(read(none).vars.CONTACT_EMAIL).toBeUndefined();
  });

  test.each([
    "not an address",
    "a@b",
    "<a@example.com>",
    'a"b@example.com',
    "a@example.com, b@example.com",
    `${"a".repeat(250)}@example.com`,
  ])("contactEmail %j is refused", (bad) => {
    expect(() => generate(tree({ contactEmail: bad }))).toThrow(/contactEmail/);
  });

  describe("adminDomain", () => {
    const base = { customDomain: "list.example.com" };

    test("adds a second custom-domain route and the plain variable ADMIN_HOST", () => {
      const dir = tree({ ...base, adminDomain: "admin.example.com" });
      generate(dir);
      const out = read(dir);
      expect(out.routes).toEqual([
        { pattern: "list.example.com", custom_domain: true },
        { pattern: "admin.example.com", custom_domain: true },
      ]);
      expect(out.vars.ADMIN_HOST).toBe("admin.example.com");
      expect(out.secrets?.required).not.toContain("ADMIN_HOST");
      const local = tree({ ...base, adminDomain: "admin.example.com" });
      generate(local, "local");
      expect(read(local).vars.ADMIN_HOST).toBe("admin.example.com");
      expect(read(local).secrets?.required).not.toContain("ADMIN_HOST");
    });

    test("without it there is one route and no ADMIN_HOST", () => {
      const dir = tree(base);
      generate(dir);
      expect(read(dir).routes).toHaveLength(1);
      expect(read(dir).vars.ADMIN_HOST).toBeUndefined();
    });

    test("is lower-cased, not refused", () => {
      const dir = tree({ ...base, adminDomain: " Admin.Example.COM " });
      generate(dir);
      expect(read(dir).vars.ADMIN_HOST).toBe("admin.example.com");
    });

    test("needs customDomain and must differ from it", () => {
      expect(() => generate(tree({ adminDomain: "admin.example.com" }))).toThrow(
        /"adminDomain" needs "customDomain"/,
      );
      expect(() => generate(tree({ ...base, adminDomain: "list.example.com" }))).toThrow(
        /must differ/,
      );
      expect(() => generate(tree({ ...base, adminDomain: "LIST.example.com" }))).toThrow(
        /must differ/,
      );
    });

    test.each([
      "https://admin.example.com",
      "admin.example.com/path",
      "admin.example.com:8443",
      "admin example.com",
      "localhost",
      "admin_x.example.com",
      "",
      "  ",
    ])("%j is refused", (bad) => {
      expect(() => generate(tree({ ...base, adminDomain: bad }))).toThrow(/adminDomain/);
    });

    test("is refused when it is not a string", () => {
      expect(() => generate(tree({ ...base, adminDomain: 5 }))).toThrow(/adminDomain/);
    });

    test("the three Access secrets are local-only names, never in the deployed form", () => {
      for (const name of ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ADMIN_EMAILS"]) {
        expect(LOCAL_ONLY_NAMES).toContain(name);
      }
      const dir = tree({ ...base, adminDomain: "admin.example.com" });
      generate(dir);
      expect(read(dir).secrets?.required).toEqual([
        "BETTER_AUTH_SECRET",
        "PLUNK_API_KEY",
        "EMAIL_FROM",
        "ADMIN_TOKEN",
      ]);
    });
  });

  test("declares the required secrets", () => {
    const dir = tree();
    generate(dir);
    expect(read(dir).secrets?.required).toContain("ADMIN_TOKEN");
  });

  test("local file values carry through", () => {
    const dir = tree({
      workerName: "my-list",
      appName: "Our List",
      d1DatabaseId: "abc-123",
      customDomain: "list.example.com",
    });
    generate(dir);
    const out = read(dir);
    expect(out.name).toBe("my-list");
    expect(out.vars.APP_NAME).toBe("Our List");
    expect(out.d1_databases?.[0]?.database_id).toBe("abc-123");
    expect(out.d1_databases?.[0]?.binding).toBe("DB");
    expect(out.d1_databases?.[0]?.migrations_dir).toBe("migrations");
    expect(out.routes?.[0]?.pattern).toBe("list.example.com");
  });

  test("an unknown key is rejected, naming the key", () => {
    const dir = tree({ workerName: "x", bogusKey: "y" });
    expect(() => generate(dir)).toThrow(/bogusKey/);
  });

  test("parseJsonc keeps // inside strings", () => {
    expect(parseJsonc('{ "a": "http://x", /* c */ "b": 1, }')).toEqual({ a: "http://x", b: 1 });
  });
});

const FOUR = ["BETTER_AUTH_SECRET", "PLUNK_API_KEY", "EMAIL_FROM", "ADMIN_TOKEN"];

describe("the two forms of the configuration", () => {
  test("the deployed form lists exactly the four required secrets and adds no vars", () => {
    const dir = tree({ workerName: "my-list" });
    generate(dir);
    const out = read(dir);
    expect(out.secrets?.required).toEqual(FOUR);
    expect(Object.keys(out.vars)).toEqual(["APP_NAME"]);
    expect(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).not.toContain("LOCAL FORM");
  });

  test("the local form also declares the optional names, and is labelled", () => {
    const dir = tree();
    generate(dir, "local");
    const out = read(dir);
    expect([...(out.secrets?.required ?? [])].sort()).toEqual(
      [...FOUR, ...LOCAL_ONLY_NAMES].sort(),
    );
    expect(Object.keys(out.vars)).toEqual(["APP_NAME"]);
    expect(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).toContain("LOCAL FORM");
    // Regenerating the default form takes the names away again.
    generate(dir);
    expect(read(dir).secrets?.required).toEqual(FOUR);
  });

  test("a vars file with every name loads only through the local form", () => {
    // Wrangler loads from .dev.vars* only the names `secrets.required` lists. The worker-pool tests
    // bypass .dev.vars, so this is the check that the browser run's vars file survives.
    const before = { ...process.env };
    try {
      ensureE2eEnvironment();
      const names = [...parseVarsFile(e2eVarsFileText(e2eSecrets())).found.keys()];
      expect(names.sort()).toEqual(
        [...FOUR, "APP_URL", "EMAIL_SENDING", "ADMIN_SIGN_IN_CODES"].sort(),
      );
      const deploy = tree();
      generate(deploy);
      const local = tree();
      generate(local, "local");
      const loaded = (dir: string) => names.filter((n) => read(dir).secrets?.required.includes(n));
      expect(loaded(local).sort()).toEqual(names.sort());
      expect(loaded(deploy).sort()).toEqual([...FOUR].sort());
      // ALLOWED_EMAILS (an old deployment's secret) is loadable locally too.
      expect(read(local).secrets?.required).toContain("ALLOWED_EMAILS");
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    }
  });
});
