-- Claude connector keys belong to a member (a Better Auth user), not to an email address, so a key
-- dies with the membership it was made for and the operator cannot make one for someone else's list.
-- One key per user. Only the SHA-256 of a key is stored (hex). created_at and last_used_at are
-- milliseconds since the epoch. No foreign keys, as in 0003: every delete names its tables, so
-- nothing depends on how D1 enforces them (worker/connector-keys.ts and worker/households.ts own
-- those deletes).
-- Migrations are additive; `npm run deploy` applies this one.

create table "connector_user_key" ("user_id" text not null primary key, "key_hash" text not null unique, "created_at" integer not null, "last_used_at" integer);

-- Carried over: a key whose address belongs to an account that has a member row. The old key text
-- keeps working because the stored hash is copied as it is. A key whose address has no account, or
-- whose account is not a member of a household, is not carried. The old table "connector_key" is
-- left exactly as it is (it is dropped in a later release, and until then every delete in the code
-- removes from both). `or ignore` keeps one row per user if two accounts ever matched one address.
insert or ignore into "connector_user_key" ("user_id", "key_hash", "created_at", "last_used_at")
select u."id", k."key_hash", k."created_at", k."last_used_at"
  from "connector_key" k
  join "user" u on lower(u."email") = lower(k."email")
  join "member" m on m."user_id" = u."id"
 order by k."created_at", k."email";

-- One row per key made through Settings, so the code can cap how many a person makes in a day.
-- Rows older than 24 hours are pruned by the next creation.
create table "connector_key_request" ("user_id" text not null, "requested_at" integer not null);

create index "connector_key_request_user_idx" on "connector_key_request" ("user_id", "requested_at");
