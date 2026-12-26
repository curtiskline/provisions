-- API keys for the Claude connector (POST /api/mcp). One key per allow-listed address. Only the
-- SHA-256 of a key is stored (hex), so a database read cannot reveal one. created_at and
-- last_used_at are milliseconds since the epoch; last_used_at is updated at most once an hour.
-- Migrations are additive; `npm run deploy` applies this one.

create table "connector_key" ("email" text not null primary key, "key_hash" text not null unique, "created_at" integer not null, "last_used_at" integer);
