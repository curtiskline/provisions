// The version this Worker was built from. vite.config.ts defines __APP_VERSION__ (package.json's
// version) for every part of the build, the Worker included; tests and the dev server before a
// build have no such constant, so the version reads "dev" there (the same fallback as src/config.ts).
declare const __APP_VERSION__: string | undefined;

export const APP_VERSION: string =
  typeof __APP_VERSION__ === "string" && __APP_VERSION__ !== "" ? __APP_VERSION__ : "dev";
