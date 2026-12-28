import { describe, expect, it } from "vitest";
import { authConfigFromEnv } from "./auth-config.ts";

const ENV = {
  DATABASE_URL: "postgres://localhost/x",
  BETTER_AUTH_URL: "https://lockstep.example",
  BETTER_AUTH_SECRET: "s".repeat(32),
  GITHUB_CLIENT_ID: "id",
  GITHUB_CLIENT_SECRET: "gh-secret",
};

describe("authConfigFromEnv", () => {
  it("is off when nothing is set, even with a database", () => {
    expect(authConfigFromEnv({})).toBeUndefined();
    expect(authConfigFromEnv({ DATABASE_URL: ENV.DATABASE_URL, GITHUB_CLIENT_ID: "" })).toBe(
      undefined,
    );
  });

  it("reads a complete configuration", () => {
    expect(authConfigFromEnv(ENV)).toEqual({
      databaseUrl: ENV.DATABASE_URL,
      secret: ENV.BETTER_AUTH_SECRET,
      origin: "https://lockstep.example",
      githubClientId: "id",
      githubClientSecret: "gh-secret",
    });
  });

  it.each(Object.keys(ENV))("throws when only %s is missing", (name) => {
    expect(() => authConfigFromEnv({ ...ENV, [name]: undefined })).toThrow(name);
  });

  it("refuses a short secret without repeating it", () => {
    const read = () => authConfigFromEnv({ ...ENV, BETTER_AUTH_SECRET: "tooshort" });
    expect(read).toThrow(/at least 32/);
    expect(read).not.toThrow(/tooshort/);
  });

  it.each([
    "http://lockstep.example",
    "https://lockstep.example/",
    "https://lockstep.example/app",
    "https://user@lockstep.example",
    "http://localhost.example",
    "ftp://localhost",
    "lockstep.example",
  ])("refuses %s as the site's address", (url) => {
    expect(() => authConfigFromEnv({ ...ENV, BETTER_AUTH_URL: url })).toThrow(/BETTER_AUTH_URL/);
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"])(
    "allows plain HTTP on this machine: %s",
    (url) => {
      expect(authConfigFromEnv({ ...ENV, BETTER_AUTH_URL: url })?.origin).toBe(url);
    },
  );
});
