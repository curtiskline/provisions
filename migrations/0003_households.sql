-- Households. A household has members; a person (a Better Auth user) belongs to at most one; people
-- join only through an invitation to their address, which sign-in uses up. worker/households.ts owns
-- every rule about these tables. All times are milliseconds since the epoch. There are no foreign
-- keys: every delete names its tables, so nothing depends on how D1 enforces them.
-- Migrations are additive; `npm run deploy` applies this one.

create table "household" ("id" text not null primary key, "name" text not null, "created_at" integer not null);

-- user_id as the primary key is what makes "one household per person" hold under races.
create table "member" ("user_id" text not null primary key, "household_id" text not null, "role" text not null check ("role" in ('owner', 'member')), "joined_at" integer not null);

create index "member_household_idx" on "member" ("household_id");

-- invited_by is the inviting member's user id, or NULL for the operator or the first-household step.
-- expires_at is NULL only for first-household invitations, which never expire. A void invitation can
-- never be used: it was made for an address that was already a member or already had a usable
-- invitation. It is kept, counts against every limit and is listed as pending until it expires.
create table "invite" ("id" text not null primary key, "email" text not null, "household_id" text not null, "role" text not null check ("role" in ('owner', 'member')), "invited_by" text, "created_at" integer not null, "expires_at" integer, "used_at" integer, "cancelled_at" integer, "void" integer not null default 0 check ("void" in (0, 1)));

-- One usable invitation per address across the whole deployment; the first one wins.
create unique index "invite_pending_email" on "invite" ("email") where "used_at" is null and "cancelled_at" is null and "void" = 0;

create index "invite_household_idx" on "invite" ("household_id", "created_at");

create index "invite_created_idx" on "invite" ("created_at");

-- A permanent one-row marker that a first household has been made, so the first-household step can
-- run once in a deployment's life even if that household is later deleted.
create table "deployment_state" ("id" integer not null primary key check ("id" = 1), "first_household_at" integer not null);
