import type { Household } from "./household.ts";

/** Bindings and secrets available to the Worker. */
export type Env = {
  ASSETS: Fetcher;
  DB: D1Database;
  /** The household Durable Object namespace. Reach it only through `householdStub` (worker/household-ref.ts). */
  HOUSEHOLD: DurableObjectNamespace<Household>;
  APP_NAME: string;
  /**
   * Optional. The operator's contact address, shown on the privacy page. A plain variable (not a
   * secret) from `contactEmail` in .provisions.local.json; unset or empty means the page tells
   * people to ask whoever invited them.
   */
  CONTACT_EMAIL?: string;
  BETTER_AUTH_SECRET: string;
  /** Optional. Set and non-empty: an extra gate on top of membership. Unset or empty: membership and invitations decide alone. */
  ALLOWED_EMAILS?: string;
  PLUNK_API_KEY: string;
  EMAIL_FROM: string;
  ADMIN_TOKEN: string;
  /**
   * Optional. The site's own address (`https://host`), used ONLY to write the link in an invitation
   * email. Read it through `siteAddress` (worker/email/invitation.ts), never the request's origin.
   */
  APP_URL?: string;
  /** Optional. The exact value `off` stops every outbound email (worker/email/send.ts). */
  EMAIL_SENDING?: string;
  /** Optional. Only the exact value `on` enables the admin route `sign-in-code` (worker/admin.ts). */
  ADMIN_SIGN_IN_CODES?: string;
};
