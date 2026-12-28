import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseClient } from "./client.ts";
import { migrateDatabase } from "./migrate.ts";
import { createRateLimiter, type RateLimiter } from "./rate-limit.ts";
import { rateLimits } from "./schema.ts";
import { createTestDatabase, type TestDatabase } from "./testing.ts";

let database: TestDatabase;
let client: DatabaseClient;
let limit: RateLimiter;
beforeAll(async () => {
  database = await createTestDatabase();
  await migrateDatabase(database.url);
  client = createDatabase(database.url);
  limit = createRateLimiter(client.db, "secret");
});
afterAll(async () => {
  await client.close();
  await database.drop();
});
beforeEach(async () => {
  await client.db.delete(rateLimits);
});

describe("the rate limiter", () => {
  it("allows `max` requests a window, then says when to come back", async () => {
    const rule = { window: 60, max: 2 };
    expect(await limit("a", rule)).toEqual({ allowed: true, retryAfter: null });
    expect(await limit("a", rule)).toEqual({ allowed: true, retryAfter: null });
    const refused = await limit("a", rule);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfter).toBeGreaterThan(55);
    expect(refused.retryAfter).toBeLessThanOrEqual(60);
    // Someone else isn't affected.
    expect((await limit("b", rule)).allowed).toBe(true);
  });

  it("starts again after the window, even if refused requests kept coming", async () => {
    const rule = { window: 1, max: 1 };
    await limit("a", rule);
    const from = performance.now();
    await expect
      .poll(async () => (await limit("a", rule)).allowed, { interval: 50, timeout: 3_000 })
      .toBe(true);
    expect(performance.now() - from).toBeGreaterThan(700);
  });

  it("counts every one of many requests at the same moment", async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, () => limit("a", { window: 60, max: 10 })),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });

  it("keeps no readable key, and clears out finished windows", async () => {
    await limit("203.0.113.9|/sign-in", { window: 1, max: 5 });
    expect(JSON.stringify(await client.db.select().from(rateLimits))).not.toContain("203.0.113");
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await limit("someone else", { window: 60, max: 5 });
    expect(await client.db.select().from(rateLimits)).toHaveLength(1);
  });
});
