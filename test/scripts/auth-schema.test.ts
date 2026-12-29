import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { expect, test } from "vitest";
import { buildAuthOptions } from "../../worker/auth.ts";

// Better Auth can create its own tables from an options object. Ask it to do that against an
// empty in-memory SQLite database (the dialect D1 speaks), then check migrations/0001_auth.sql
// builds the same tables, columns, keys and indexes. The options are the real ones from
// worker/auth.ts, so a change to plugins, session settings or the rate limit storage that adds
// a column fails here until the migration follows. A Better Auth upgrade is covered too, because
// the version is pinned and this runs against whatever is installed.

const OURS_ONLY = ["code_request"];

function describeSchema(db: DatabaseSync) {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  const out: Record<string, unknown> = {};
  for (const { name } of tables) {
    const columns = db
      .prepare(
        `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${name}') ORDER BY name`,
      )
      .all();
    const foreignKeys = db
      .prepare(
        `SELECT "from", "table", "to", on_delete FROM pragma_foreign_key_list('${name}') ORDER BY "from"`,
      )
      .all();
    // Index names are ours to choose for unique constraints (sqlite_autoindex_*); compare what they cover.
    const indexes = (
      db.prepare(`SELECT name, "unique" FROM pragma_index_list('${name}') ORDER BY name`).all() as {
        name: string;
        unique: number;
      }[]
    ).map((index) => ({
      unique: index.unique,
      columns: (
        db.prepare(`SELECT name FROM pragma_index_info('${index.name}') ORDER BY seqno`).all() as {
          name: string;
        }[]
      ).map((c) => c.name),
      named: index.name.startsWith("sqlite_autoindex_") ? null : index.name,
    }));
    indexes.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    out[name] = { columns, foreignKeys, indexes };
  }
  return out;
}

async function generatedSchema() {
  const db = new DatabaseSync(":memory:");
  const { options } = buildAuthOptions({
    database: db as never,
    secret: "schema-test-secret-not-real-0123456789",
    origin: "https://example.com",
    allowedEmails: "",
    membership: {
      mayStartSignIn: async () => false,
      membershipOf: async () => null,
      join: async () => null,
      deleteOrphan: async () => false,
    },
    claimCodeSlot: async () => true,
    deliverCode: async () => {},
    waitUntil: () => {},
  });
  const plan = await getMigrations(options as never);
  expect(plan.schemaProblems).toEqual([]);
  expect(plan.unsafeChanges).toEqual([]);
  await plan.runMigrations();
  return db;
}

test("migrations/0001_auth.sql creates exactly the tables Better Auth generates for our options, plus ours", async () => {
  const generated = describeSchema(await generatedSchema());

  const ours = new DatabaseSync(":memory:");
  ours.exec(readFileSync(new URL("../../migrations/0001_auth.sql", import.meta.url), "utf8"));
  const written = describeSchema(ours);

  // The tables Better Auth needs for this configuration.
  expect(Object.keys(generated).sort()).toEqual([
    "account",
    "rateLimit",
    "session",
    "user",
    "verification",
  ]);

  // Every generated table is present, with the same columns, keys and indexes.
  for (const [table, shape] of Object.entries(generated)) {
    expect(written[table], `table ${table}`).toEqual(shape);
  }

  // Nothing else beyond our own table.
  const extra = Object.keys(written).filter((t) => !(t in generated));
  expect(extra.sort()).toEqual(OURS_ONLY);
});

test("the extra table is the code counter and has the columns the Worker uses", () => {
  const ours = new DatabaseSync(":memory:");
  ours.exec(readFileSync(new URL("../../migrations/0001_auth.sql", import.meta.url), "utf8"));
  const columns = ours
    .prepare("SELECT name FROM pragma_table_info('code_request') ORDER BY name")
    .all();
  expect(columns).toEqual([{ name: "email" }, { name: "requested_at" }]);
});

test("the schema check would notice drift: a missing column in a copy of the migration fails", async () => {
  const generated = describeSchema(await generatedSchema());
  const broken = new DatabaseSync(":memory:");
  broken.exec(
    readFileSync(new URL("../../migrations/0001_auth.sql", import.meta.url), "utf8").replace(
      '"ipAddress" text, ',
      "",
    ),
  );
  expect(describeSchema(broken).session).not.toEqual(generated.session);
});
