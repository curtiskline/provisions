import { existsSync, readFileSync } from "node:fs";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { BRAND } from "./scripts/brand.ts";
import { buildConfig, parseJsonc, validateLocal } from "./scripts/config-to-wrangler.ts";
import { WORKER_PAGE_PATTERNS } from "./shared/worker-pages.ts";

/**
 * The app name, from the same configuration the Worker uses: wrangler.base.jsonc plus the optional
 * .provisions.local.json (the generated wrangler.jsonc is built from the same two files).
 */
function readAppName(): string {
  const base = parseJsonc(readFileSync("wrangler.base.jsonc", "utf8")) as Record<string, unknown>;
  const local = existsSync(".provisions.local.json")
    ? validateLocal(parseJsonc(readFileSync(".provisions.local.json", "utf8")))
    : {};
  const name = (buildConfig(base, local).vars as Record<string, string> | undefined)?.APP_NAME;
  return name?.trim() || "Provisions";
}

const appName = readAppName();
const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
const build = Date.now().toString(36);

/** Fills the %PLACEHOLDERS% in index.html, so the title and colours have one source. */
function htmlValues(): Plugin {
  const values: Record<string, string> = {
    APP_NAME: appName,
    THEME_LIGHT: BRAND.background,
    THEME_DARK: BRAND.backgroundDark,
  };
  return {
    name: "provisions-html-values",
    transformIndexHtml: (html) => html.replace(/%([A-Z_]+)%/g, (all, key) => values[key] ?? all),
  };
}

export default defineConfig({
  define: {
    __APP_NAME__: JSON.stringify(appName),
    __APP_VERSION__: JSON.stringify(version),
    __APP_BUILD__: JSON.stringify(build),
  },
  plugins: [
    react(),
    tailwindcss(),
    htmlValues(),
    VitePWA({
      // Registered from src/pwa/register.ts (a module), only in production builds.
      injectRegister: false,
      // A new version WAITS; src/pwa/update.ts decides when to apply it.
      registerType: "prompt",
      manifest: {
        name: appName,
        short_name: appName,
        description: `${appName}: the household shopping list`,
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: BRAND.background,
        theme_color: BRAND.background,
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
          {
            src: "/icons/icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        // The app shell and every hashed asset, from the build's own list.
        globPatterns: ["**/*.{js,css,html,png,webmanifest}"],
        navigateFallback: "index.html",
        // The service worker never handles the API, and never answers a page the Worker writes
        // itself (the privacy page) with the app shell: no fallback page, no runtime route.
        navigateFallbackDenylist: [/^\/api\//, ...WORKER_PAGE_PATTERNS],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
      },
    }),
    // The e2e run keeps its local Durable Object and D1 state in its own folder (test/e2e/serve.ts).
    cloudflare(
      process.env.E2E_STATE_DIR ? { persistState: { path: process.env.E2E_STATE_DIR } } : undefined,
    ),
  ],
});
