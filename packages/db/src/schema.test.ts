import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import { MIGRATIONS_FOLDER, readMigrations } from "./files.ts";
import { planMigrations } from "./plan.ts";
import {
  accounts,
  auditLog,
  docSnapshots,
  docUpdates,
  documents,
  endedGrants,
  projectBlocks,
  projectMembers,
  projects,
  rateLimits,
  sessions,
  shareLinks,
  users,
  verifications,
} from "./schema.ts";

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

it("deletes a person's sessions and GitHub link with them", () => {
  for (const table of [sessions, accounts]) {
    const { foreignKeys } = getTableConfig(table);
    expect(foreignKeys).toHaveLength(1);
    expect(foreignKeys[0]?.onDelete).toBe("cascade");
    expect(foreignKeys[0]?.reference().foreignTable).toBe(users);
  }
});

it("deletes everything a project has with it", () => {
  for (const table of [documents, projectMembers, shareLinks, projectBlocks]) {
    const toProject = getTableConfig(table).foreignKeys.filter(
      (key) => key.reference().foreignTable === projects,
    );
    expect(toProject.map((key) => key.onDelete)).toEqual(["cascade"]);
  }
});

it("ends the access a link gave when the link is deleted", () => {
  const toLink = getTableConfig(projectMembers).foreignKeys.filter(
    (key) => key.reference().foreignTable === shareLinks,
  );
  expect(toLink.map((key) => key.onDelete)).toEqual(["cascade"]);
});

it("keeps ended access and the audit log after the project and the person are gone", () => {
  for (const table of [endedGrants, auditLog])
    expect(getTableConfig(table).foreignKeys).toEqual([]);
});

it("refuses to store what Lockstep decided not to keep", () => {
  for (const [table, ...columns] of [
    [sessions, "ip_address", "user_agent"],
    [accounts, "access_token", "refresh_token", "id_token", "password"],
  ] as const) {
    const [check] = getTableConfig(table).checks;
    const text = check && new PgDialect().sqlToQuery(check.value).sql;
    for (const column of columns) expect(text).toContain(`"${column}"`);
    expect(text).toMatch(/= 0$/);
  }
});

it("has an index for every lookup and clean-up of short-lived rows", () => {
  const indexed = [sessions, accounts, verifications, rateLimits, endedGrants].map((table) =>
    getTableConfig(table).indexes.map((index) => index.config.name),
  );
  expect(indexed).toEqual([
    ["sessions_user_id_idx"],
    ["accounts_user_id_idx"],
    ["verifications_identifier_idx"],
    ["rate_limits_reset_at_idx"],
    ["ended_grants_ended_at_idx"],
  ]);
});
