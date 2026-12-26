// Rules for apps/sync/Dockerfile that a build alone wouldn't catch.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const dockerfile = read("apps/sync/Dockerfile");
const bases = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);

describe("apps/sync/Dockerfile", () => {
  it("uses the Node major in .nvmrc, pinned by digest, in every stage", () => {
    assert.ok(bases.length >= 2, "expected a build stage and a runtime stage");
    for (const base of bases) {
      assert.match(base, /^node:\d+-alpine@sha256:[0-9a-f]{64}$/);
      assert.equal(base.match(/^node:(\d+)/)[1], read(".nvmrc").trim());
    }
  });

  it("builds and runs on the same base", () => assert.equal(new Set(bases).size, 1));

  it("sets a numeric non-root user in the runtime stage", () => {
    const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    assert.match(runtime, /^USER [1-9]\d*:[1-9]\d*$/m);
  });
});
