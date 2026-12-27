import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Migration } from "./plan.ts";

export const MIGRATIONS_FOLDER = join(import.meta.dirname, "..", "migrations");

/** Reads the migration files in the order the journal lists them. */
export function readMigrations(folder: string = MIGRATIONS_FOLDER): Migration[] {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  // readMigrationFiles returns one entry per journal entry, in the same order.
  return readMigrationFiles({ migrationsFolder: folder }).map((file, i) => ({
    tag: journal.entries[i]?.tag ?? `#${i}`,
    hash: file.hash,
    when: file.folderMillis,
  }));
}
