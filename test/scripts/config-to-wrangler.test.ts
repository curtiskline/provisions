import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { generate, parseJsonc } from "../../scripts/config-to-wrangler.ts";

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
