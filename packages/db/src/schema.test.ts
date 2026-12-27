import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import { MIGRATIONS_FOLDER, readMigrations } from "./files.ts";
import { planMigrations } from "./plan.ts";
import { docSnapshots, docUpdates, documents } from "./schema.ts";

const PACKAGE = join(import.meta.dirname, "..");

it("has a migration for everything in schema.ts", () => {
  // Generate into a copy: a schema change without a migration adds a file.
  const copy = mkdtempSync(join(tmpdir(), "lockstep-migrations-"));
  try {
    cpSync(MIGRATIONS_FOLDER, copy, { recursive: true });
    const before = readdirSync(copy);
    // drizzle-kit only takes relative paths, and exits 0 even when it crashes,
    // so check what it says as well as what it wrote.
    const out = execFileSync(
      join(PACKAGE, "node_modules", ".bin", "drizzle-kit"),
      [
        "generate",
        "--dialect",
        "postgresql",
        "--schema",
        "./src/schema.ts",
        "--out",
        relative(PACKAGE, copy),
      ],
      { cwd: PACKAGE, encoding: "utf8" },
    );
    expect(out).toContain("No schema changes");
    expect(readdirSync(copy)).toEqual(before);
  } finally {
    rmSync(copy, { recursive: true });
  }
}, 30_000);

it("has a valid migration history", () => {
  const files = readMigrations();
  expect(files.length).toBeGreaterThan(0);
  expect(planMigrations(files, [])).toHaveLength(files.length);
});

it("keys history by document and position, and deletes it with the document", () => {
  for (const [table, position] of [
    [docUpdates, "seq"],
    [docSnapshots, "upto_seq"],
  ] as const) {
    const { primaryKeys, foreignKeys } = getTableConfig(table);
    expect(primaryKeys[0]?.columns.map((c) => c.name)).toEqual(["doc_id", position]);
    expect(foreignKeys).toHaveLength(1);
    expect(foreignKeys[0]?.onDelete).toBe("cascade");
    expect(foreignKeys[0]?.reference().foreignTable).toBe(documents);
  }
});
