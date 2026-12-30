-- Invite links. The operator makes a link; anyone who opens it can start a household of their own, up
-- to max_uses times, until it expires or is revoked. worker/invite-links.ts owns every rule about
-- this table. All times are milliseconds since the epoch. Only the SHA-256 hash of the token is ever
-- stored: the token itself is shown once, when the link is made, and cannot be read back.
-- Migrations are additive; `npm run deploy` applies this one.

create table "invite_link" ("id" text not null primary key, "token_hash" text not null unique, "created_at" integer not null, "expires_at" integer not null, "max_uses" integer not null, "uses" integer not null default 0, "revoked_at" integer);

-- link_id is the invite_link that made this invitation, or NULL for every invitation not made through
-- a link (all that exist before this migration, the operator's and the members').
alter table "invite" add column "link_id" text;
