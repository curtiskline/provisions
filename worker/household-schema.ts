// The household object's SQLite schema and its version.
//
// SCHEMA_VERSION is the layout the code was written for. A newer stored version means the data was
// written by newer code: the older code must not read or write any household table (the object
// answers "server problem" and leaves the data alone). Newer code upgrades older data in place.
//
// Rules for changing this file:
//  - Never edit a released migration. Add the next one and raise SCHEMA_VERSION.
//  - The `meta` table is read BEFORE the version is known, so its layout is frozen: add new
//    settings as new columns only in a migration that older code can ignore, never rename one.
//  - A migration that rewrites stored rows must also record them again in `changes`, at new
//    sequence numbers: phones that are already past the old numbers would never receive the new form.
//  - A new kind of row needs the CHECK on `changes.table_name` rebuilt to allow it.
//  - A change in the shape of stored rows needs a decision about the protocol version, because
//    phones hold the old shape (see shared/protocol.ts).
//
// Tables hold the rows the app stores. Items, adds and stores are stored as one JSON
// text each (the shared row types are plain JSON, arrays in canonical order), keyed by ID. Pointers
// and purchases have real columns because they are looked up by them.

export const SCHEMA_VERSION = 2;

/**
 * Created before anything else so that the stored version can be read. Frozen layout once released.
 *
 * `wiping` is 1 from the first deletion of a wipe until the call that finds nothing left:
 * an interrupted wipe is remembered here, and while it is set only begin-with-wipe is accepted. It
 * is part of the version 1 definition, NOT a migration, because no object has ever been deployed
 * with the earlier layout. From the first deployment on, a change here needs a migration.
 */
export const META_DDL = `CREATE TABLE IF NOT EXISTS meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('empty', 'importing', 'ready')),
  epoch TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  wiping INTEGER NOT NULL DEFAULT 0 CHECK (wiping IN (0, 1))
)`;

/** What a brand-new object holds: empty, no epoch yet, sequence at zero. */
export const META_INSERT =
  "INSERT INTO meta (id, schema_version, state, epoch, sequence) VALUES (1, ?, 'empty', '', 0)";

/**
 * MIGRATIONS[n] takes the schema from version n to n + 1 (so MIGRATIONS[0] builds a new object).
 * Each is a list of statements run in one transaction together with the version bump.
 */
export const MIGRATIONS: readonly (readonly string[])[] = [
  [
    // Items: JSON row by ID. The shared ItemRow, byte for byte what was put.
    `CREATE TABLE items (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    )`,
    // The derived match-key index: a key belongs to exactly one live item.
    `CREATE TABLE item_keys (
      key TEXT PRIMARY KEY,
      item_id TEXT NOT NULL
    )`,
    // An ID that stands for another live item. Indexed by target for pointersTo.
    `CREATE TABLE pointers (
      id TEXT PRIMARY KEY,
      target TEXT NOT NULL
    )`,
    "CREATE INDEX pointers_target ON pointers (target)",
    `CREATE TABLE adds (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    )`,
    // Imported history, written by the admin import.
    `CREATE TABLE purchases (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      date TEXT NOT NULL
    )`,
    // The operation log: the dedupe record, quarantined operations and an audit trail. `op` is the
    // raw operation as JSON, null when it was too large to keep. Pages by rowid (insertion order).
    `CREATE TABLE op_log (
      op_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      op TEXT,
      sequence INTEGER NOT NULL,
      outcome TEXT NOT NULL
    )`,
    // The row-change index: one entry per (table, row), at the sequence it last changed.
    `CREATE TABLE changes (
      table_name TEXT NOT NULL CHECK (table_name IN ('add', 'item', 'pointer', 'purchase')),
      row_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (table_name, row_id)
    )`,
    "CREATE INDEX changes_sequence ON changes (sequence)",
  ],
  // 1 -> 2: stores. A new table for the rows, and `changes` rebuilt so its CHECK allows 'store'
  // (SQLite cannot alter a CHECK). Every `changes` entry is copied as it is, sequence included, so
  // no phone is sent anything again. No stored row is rewritten, so nothing is re-recorded.
  [
    // The shared StoreRow as JSON by ID, like items.
    `CREATE TABLE stores (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    )`,
    `CREATE TABLE changes_next (
      table_name TEXT NOT NULL CHECK (table_name IN ('add', 'item', 'pointer', 'purchase', 'store')),
      row_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (table_name, row_id)
    )`,
    "INSERT INTO changes_next (table_name, row_id, sequence) SELECT table_name, row_id, sequence FROM changes",
    // Dropping the table drops its index with it.
    "DROP TABLE changes",
    "ALTER TABLE changes_next RENAME TO changes",
    "CREATE INDEX changes_sequence ON changes (sequence)",
  ],
];

if (MIGRATIONS.length !== SCHEMA_VERSION) {
  throw new Error("SCHEMA_VERSION must equal the number of migrations");
}

export interface SchemaSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

/**
 * Bring the object's tables to SCHEMA_VERSION. Returns false, having touched nothing but `meta`,
 * when the stored version is newer than this code.
 */
export function prepareSchema(sql: SchemaSql, transaction: <T>(fn: () => T) => T): boolean {
  sql.exec(META_DDL);
  const rows = sql.exec("SELECT schema_version AS version FROM meta WHERE id = 1").toArray() as {
    version: number;
  }[];
  const stored = rows[0]?.version ?? 0;
  if (stored > SCHEMA_VERSION) return false;
  if (stored === SCHEMA_VERSION) return true;
  transaction(() => {
    if (rows.length === 0) sql.exec(META_INSERT, 0);
    for (let version = stored; version < SCHEMA_VERSION; version++) {
      for (const statement of MIGRATIONS[version] ?? []) sql.exec(statement);
      sql.exec("UPDATE meta SET schema_version = ? WHERE id = 1", version + 1);
    }
  });
  return true;
}
