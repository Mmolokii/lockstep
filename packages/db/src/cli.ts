// `pnpm --filter @lockstep/db migrate`: applies new migrations to DATABASE_URL.
import { migrateDatabase } from "./migrate.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL isn't set. For local development: cp .env.example .env");
  process.exit(1);
}
try {
  const applied = await migrateDatabase(url);
  for (const tag of applied) console.log(`  ✓ ${tag}`);
  console.log(applied.length ? `Applied ${applied.length} migration(s)` : "Already up to date");
} catch (error) {
  // The message only: a pg error object can carry query values.
  console.error(`Migration failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exit(1);
}
