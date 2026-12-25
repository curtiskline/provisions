import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { HOOK, installHooks } from "../../scripts/install-hooks.ts";

test("is a no-op without a .git directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "provisions-hooks-"));
  expect(installHooks(dir)).toBe("skipped");
  expect(existsSync(join(dir, ".git"))).toBe(false);
});

test("writes the pre-commit hook when .git exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "provisions-hooks-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  expect(installHooks(dir)).toBe("installed");
  expect(existsSync(join(dir, ".git", "hooks", "pre-commit"))).toBe(true);
});

function repoWithHook(content?: string): { dir: string; hook: string } {
  const dir = mkdtempSync(join(tmpdir(), "provisions-hooks-"));
  mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const hook = join(dir, ".git", "hooks", "pre-commit");
  if (content !== undefined) writeFileSync(hook, content);
  return { dir, hook };
}

test("leaves a hook it did not write alone", () => {
  const own = "#!/bin/sh\necho my own check\n";
  const { dir, hook } = repoWithHook(own);
  expect(installHooks(dir)).toBe("kept-existing");
  expect(readFileSync(hook, "utf8")).toBe(own);
});

test("replaces a hook it wrote earlier, and is the same on a second run", () => {
  const { dir, hook } = repoWithHook("#!/bin/sh\n# Installed by scripts/install-hooks.ts\nold\n");
  expect(installHooks(dir)).toBe("installed");
  expect(readFileSync(hook, "utf8")).toBe(HOOK);
  expect(installHooks(dir)).toBe("installed");
  expect(readFileSync(hook, "utf8")).toBe(HOOK);
});
