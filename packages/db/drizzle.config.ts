import { defineConfig } from "drizzle-kit";

// Only `drizzle-kit generate` reads this. Migrations are applied by
// src/migrate.ts, never by drizzle-kit, and `push` is never used.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
});
