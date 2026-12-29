// The privacy page is written by the Worker, so three configurations have to agree about it, and
// the page's claim that nothing is loaded from other sites has to stay true of the app's sources.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseJsonc } from "../../scripts/config-to-wrangler.ts";
import { WORKER_PAGE_PATTERNS, WORKER_PAGES } from "../../shared/worker-pages.ts";
import { PRIVACY_HEADERS } from "../../worker/privacy.ts";

const root = new URL("../..", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("the privacy page's wiring", () => {
  test("the asset configuration sends each Worker page to the Worker first, with and without a slash", () => {
    const base = parseJsonc(read("wrangler.base.jsonc")) as {
      assets: { run_worker_first: string[] };
    };
    for (const page of WORKER_PAGES) {
      expect(base.assets.run_worker_first).toContain(page);
      // /admin is a prefix: its pages are everything under it, so it needs the wildcard, not just a slash.
      expect(base.assets.run_worker_first).toContain(page === "/admin" ? `${page}/*` : `${page}/`);
    }
    expect(base.assets.run_worker_first).toContain("/api/*");
  });

  test("the admin pages are in both lists: dropping /admin from either would fail here", () => {
    const base = parseJsonc(read("wrangler.base.jsonc")) as {
      assets: { run_worker_first: string[] };
    };
    expect(WORKER_PAGES).toContain("/admin");
    expect(base.assets.run_worker_first).toEqual(expect.arrayContaining(["/admin", "/admin/*"]));
  });

  test("the service worker never answers /admin with the app shell", () => {
    const denied = (path: string) => WORKER_PAGE_PATTERNS.some((p) => p.test(path));
    for (const path of ["/admin", "/admin/", "/admin/households/x"])
      expect(denied(path), path).toBe(true);
    expect(denied("/administer")).toBe(false);
  });

  test("the service worker's fallback denylist skips each Worker page and still serves the app", () => {
    const denied = (path: string) => WORKER_PAGE_PATTERNS.some((p) => p.test(path));
    for (const path of ["/privacy", "/privacy/", "/privacy/x"])
      expect(denied(path), path).toBe(true);
    for (const path of ["/", "/add", "/privacyx", "/x/privacy"])
      expect(denied(path), path).toBe(false);
    // vite.config.ts really uses the list (it cannot be imported here: it builds plugins).
    expect(read("vite.config.ts")).toMatch(
      /navigateFallbackDenylist:\s*\[[^\]]*\.\.\.WORKER_PAGE_PATTERNS/,
    );
  });

  test("the page's headers are the ones public/_headers gives the app, and its stylesheet is re-checked", () => {
    const headers = read("public/_headers");
    const first = headers.split("\n\n")[0] ?? "";
    for (const name of [
      "Content-Security-Policy",
      "X-Content-Type-Options",
      "Referrer-Policy",
      "X-Frame-Options",
      "Strict-Transport-Security",
    ]) {
      const line = first.split("\n").find((l) => l.trim().startsWith(`${name}:`));
      expect(line, name).toBeDefined();
      expect(
        line
          ?.trim()
          .slice(name.length + 1)
          .trim(),
        name,
      ).toBe(PRIVACY_HEADERS[name]);
    }
    expect(headers).toMatch(/\/privacy\.css\n\s+Cache-Control: no-cache/);
    expect(statSync(join(root, "public/privacy.css")).isFile()).toBe(true);
  });
});

function sourcesUnder(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "icons" ? [] : sourcesUnder(path);
    return /\.(ts|tsx|css|html)$/.test(entry.name) ? [path] : [];
  });
}

describe("the app loads nothing from other sites", () => {
  test("no address, import, font or beacon in the page shell, the app's sources or the public folder", () => {
    const files = ["index.html", ...sourcesUnder("src"), ...sourcesUnder("public")];
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const text = read(file).replaceAll("http://www.w3.org/2000/svg", "");
      expect(text, file).not.toMatch(/https?:\/\//);
      expect(text, file).not.toMatch(/sendBeacon|@font-face|\bgtag\b|analytics/i);
    }
    // The one script is the app's own module.
    expect(read("index.html").match(/<script[^>]*>/g)).toEqual([
      '<script type="module" src="/src/main.tsx">',
    ]);
  });
});
