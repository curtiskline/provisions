import type { Household } from "./household.ts";

/** Bindings and secrets available to the Worker. */
export type Env = {
  ASSETS: Fetcher;
  DB: D1Database;
  /** The household Durable Object namespace. Reach it by name only (HOUSEHOLD_NAME). */
  HOUSEHOLD: DurableObjectNamespace<Household>;
  APP_NAME: string;
  BETTER_AUTH_SECRET: string;
  ALLOWED_EMAILS: string;
  PLUNK_API_KEY: string;
  EMAIL_FROM: string;
  ADMIN_TOKEN: string;
};
