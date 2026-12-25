// Build-time constants, injected by vite.config.ts. The fallbacks serve tests and the dev server
// before the first build; the app name has exactly one source: the generated Wrangler config.
declare const __APP_NAME__: string | undefined;
declare const __APP_VERSION__: string | undefined;
declare const __APP_BUILD__: string | undefined;

export const APP_NAME: string = typeof __APP_NAME__ === "string" ? __APP_NAME__ : "Provisions";
/** Shown in settings. */
export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
/** Identifies this exact build (the update guard compares it). */
export const APP_BUILD: string = typeof __APP_BUILD__ === "string" ? __APP_BUILD__ : "dev";
