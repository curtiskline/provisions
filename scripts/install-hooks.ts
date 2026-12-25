// Installs a git pre-commit hook that runs the personal-data guard on staged files.
// Runs from npm `prepare`; does nothing when there is no .git directory (CI tarballs, etc.).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The line that marks a hook as this script's own: any hook without it is left alone. */
export const HOOK_MARKER = "# Installed by scripts/install-hooks.ts";

export const HOOK = `#!/bin/sh
${HOOK_MARKER}
exec node scripts/check-no-personal-data.ts --staged
`;

export function installHooks(root: string): "installed" | "skipped" | "kept-existing" {
  const gitDir = join(root, ".git");
  // A worktree or submodule has a .git file, not a directory: leave those alone.
  if (!existsSync(gitDir) || !existsSync(join(gitDir, "HEAD"))) return "skipped";
  const hooksDir = join(gitDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const hook = join(hooksDir, "pre-commit");
  // A hook someone wrote themselves is theirs: never overwrite it.
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(HOOK_MARKER)) return "kept-existing";
  writeFileSync(hook, HOOK);
  chmodSync(hook, 0o755);
  return "installed";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const result = installHooks(fileURLToPath(new URL("..", import.meta.url)));
    if (result === "installed") console.log("pre-commit hook installed");
    if (result === "kept-existing") {
      console.log("pre-commit hook left alone: one already exists that this script did not write");
    }
  } catch (error) {
    // Never fail an install over a hook.
    console.warn(
      "could not install pre-commit hook:",
      error instanceof Error ? error.message : error,
    );
  }
}
