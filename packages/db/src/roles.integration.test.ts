import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "./migrate.ts";
import { asRole, createTestDatabase, type TestDatabase } from "./testing.ts";

let database: TestDatabase;
let owner: pg.Client;
let web: pg.Client;
let sync: pg.Client;
beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  const connect = async (connectionString: string) => {
    const client = new pg.Client({ connectionString });
    await client.connect();
    return client;
  };
  owner = await connect(database.url);
  web = await connect(asRole(database.url, "lockstep_web"));
  sync = await connect(asRole(database.url, "lockstep_sync"));
});
afterAll(async () => {
  await Promise.all([owner, web, sync].map((client) => client?.end()));
  await database.drop();
});

/** Every table, with what a role may do to it. A new table has to be added here on purpose. */
async function grants(role: string): Promise<Record<string, string>> {
  const { rows } = await owner.query<{ name: string; may: string }>(
    `SELECT tablename AS name, concat_ws(' ', ${["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]
      .map((p) => `CASE WHEN has_table_privilege($1, tablename::regclass, '${p}') THEN '${p}' END`)
      .join(", ")}) AS may
     FROM pg_tables WHERE schemaname = 'public'`,
    [role],
  );
  return Object.fromEntries(rows.map((r) => [r.name, r.may]));
}

const EVERYTHING = "SELECT INSERT UPDATE DELETE";
const denied = { code: "42501" };

describe("the database roles", () => {
  it("lets web manage people and projects, but not read what documents hold", async () => {
    expect(await grants("lockstep_web")).toEqual({
      accounts: EVERYTHING,
      doc_snapshots: "",
      doc_updates: "",
      documents: "SELECT INSERT DELETE",
      ended_grants: "SELECT INSERT DELETE",
      project_blocks: "SELECT INSERT DELETE",
      project_members: EVERYTHING,
      projects: EVERYTHING,
      rate_limits: EVERYTHING,
      sessions: EVERYTHING,
      share_links: "SELECT INSERT DELETE",
      users: EVERYTHING,
      verifications: EVERYTHING,
    });
  });

  it("lets sync save documents, and nothing else", async () => {
    expect(await grants("lockstep_sync")).toEqual({
      accounts: "",
      doc_snapshots: "SELECT INSERT DELETE",
      doc_updates: "SELECT INSERT DELETE",
      documents: "SELECT",
      ended_grants: "SELECT",
      project_blocks: "",
      project_members: "",
      projects: "",
      rate_limits: "",
      sessions: "",
      share_links: "",
      users: "",
      verifications: "",
    });
  });

  it("refuses sync the things a break-in would try", async () => {
    const docId = randomUUID();
    await web.query("INSERT INTO documents (id) VALUES ($1)", [docId]);
    await sync.query("UPDATE documents SET writer_epoch = 1 WHERE id = $1", [docId]);
    for (const attempt of [
      "SELECT token FROM sessions",
      "SELECT email FROM users",
      "SELECT token_hash FROM share_links",
      // Would let someone removed back in, or shut others out.
      "DELETE FROM ended_grants",
      "INSERT INTO ended_grants (grant_id, reason) VALUES (gen_random_uuid(), 'removed')",
      "INSERT INTO project_members (project_id, user_id, role) VALUES (gen_random_uuid(), gen_random_uuid(), 'owner')",
      "INSERT INTO documents (id) VALUES (gen_random_uuid())",
      // Into a project the attacker is a member of.
      "UPDATE documents SET project_id = gen_random_uuid()",
      "DELETE FROM documents",
      "CREATE TABLE mine (id int)",
    ]) {
      await expect(sync.query(attempt), attempt).rejects.toMatchObject(denied);
    }
  });

  it("can't be logged in to directly", async () => {
    const { rows } = await owner.query(
      "SELECT rolname, rolcanlogin, rolsuper FROM pg_roles WHERE rolname LIKE 'lockstep\\_%' ORDER BY 1",
    );
    expect(rows).toEqual([
      { rolname: "lockstep_sync", rolcanlogin: false, rolsuper: false },
      { rolname: "lockstep_web", rolcanlogin: false, rolsuper: false },
    ]);
  });
});
