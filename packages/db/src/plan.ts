// Decides which migrations to run, and refuses histories that aren't forward-only.
//
// Drizzle's migrator only compares timestamps with the newest applied row. An
// edited migration is ignored without a word, and so is one that was merged
// late with an older timestamp. Both would leave databases with different
// schemas, so this checks for them before anything runs.

export interface Migration {
  readonly tag: string;
  /** SHA-256 of the SQL file. */
  readonly hash: string;
  /** The journal's timestamp, which is also what the database records. */
  readonly when: number;
}

export interface AppliedMigration {
  readonly hash: string;
  readonly when: number;
}

/** Thrown when a database or the migration files break the forward-only rule. */
export class MigrationHistoryError extends Error {
  override name = "MigrationHistoryError";
}

/**
 * Returns the migrations still to run, oldest first.
 *
 * A database that is ahead of `files` is fine: that's an old release running
 * against a newer schema after a rollback, which expand-only migrations allow.
 */
export function planMigrations(
  files: readonly Migration[],
  applied: readonly AppliedMigration[],
): Migration[] {
  for (const [i, file] of files.entries()) {
    const previous = files[i - 1];
    if (previous && file.when <= previous.when) {
      throw new MigrationHistoryError(
        `${file.tag} is not newer than ${previous.tag}, so it could be skipped. Delete it and generate it again.`,
      );
    }
  }

  const appliedAt = new Map(applied.map((row) => [row.when, row.hash]));
  const newest = Math.max(Number.NEGATIVE_INFINITY, ...appliedAt.keys());
  return files.filter((file) => {
    const hash = appliedAt.get(file.when);
    if (hash === undefined) {
      if (file.when > newest) return true;
      throw new MigrationHistoryError(
        `${file.tag} was never applied, but a newer migration was. Delete it and generate it again.`,
      );
    }
    if (hash !== file.hash) {
      throw new MigrationHistoryError(
        `${file.tag} was changed after it was applied. Restore it and put the change in a new migration.`,
      );
    }
    return false;
  });
}
