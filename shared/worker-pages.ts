// Pages the Worker writes itself, outside /api/. Three places must agree on them, and a test
// checks that they do: the asset configuration sends them to the Worker first (run_worker_first in
// wrangler.base.jsonc), the service worker must not answer them with the app shell
// (navigateFallbackDenylist in vite.config.ts), and the Worker has a route for each.

export const WORKER_PAGES = ["/privacy", "/admin"] as const;

/** The service worker's denylist: each page, with or without a trailing slash, and anything under it. */
export const WORKER_PAGE_PATTERNS: RegExp[] = WORKER_PAGES.map(
  (path) => new RegExp(`^${path.replaceAll("/", "\\/")}(?:\\/|$)`),
);
