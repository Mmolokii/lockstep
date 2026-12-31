// Mechanical rules for every GitHub Actions workflow in the repo.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

const dir = new URL("../.github/workflows/", import.meta.url);
const workflows = readdirSync(dir)
  .filter((f) => f.endsWith(".yml"))
  .map((name) => ({ name, text: readFileSync(new URL(name, dir), "utf8") }));

// Event fields an outsider controls (PR title/body, branch names, commit messages, comments).
const UNTRUSTED =
  /\$\{\{\s*github\.(event\.(pull_request|issue|comment|review|head_commit|commits|pages|workflow_run)\b|head_ref)/;

describe("workflows", () => {
  it("exist", () => assert.ok(workflows.length >= 5));

  for (const { name, text } of workflows) {
    it(`${name}: every action is pinned to a full commit SHA`, () => {
      for (const line of text.split("\n")) {
        const m = line.match(/uses:\s*([^\s#]+)/);
        if (!m || m[1].startsWith("./")) continue;
        assert.match(
          m[1],
          /@[0-9a-f]{40}$/,
          `${name}: ${m[1]} must be pinned to a SHA (Dependabot keeps it updated)`,
        );
      }
    });

    it(`${name}: no untrusted event data is interpolated into a run script`, () => {
      // Untrusted values must go through env: and be read as "$VAR" in the script.
      let inRun = false;
      let runIndent = 0;
      for (const line of text.split("\n")) {
        const indent = line.match(/^\s*/)[0].length;
        const run = line.match(/^(\s*)(?:- )?run:\s*(.*)$/);
        if (run) {
          inRun = run[2].startsWith("|") || run[2].startsWith(">");
          runIndent = indent;
          assert.doesNotMatch(run[2], UNTRUSTED, `${name}: ${line.trim()}`);
          continue;
        }
        if (inRun && line.trim() && indent <= runIndent) inRun = false;
        if (inRun) assert.doesNotMatch(line, UNTRUSTED, `${name}: ${line.trim()}`);
      }
    });

    it(`${name}: declares top-level permissions`, () => {
      assert.match(
        text,
        /^permissions:/m,
        `${name} must set least-privilege permissions at the top level`,
      );
    });
  }

  it("deploy.yml: production waits for a smoke test of staging, with every setting it needs", () => {
    const text = workflows.find((w) => w.name === "deploy.yml").text;
    const [, staging, production] = text.split(/^ {2}(?:staging|production):$/m);
    assert.match(production, /^ {4}needs: staging$/m);
    for (const job of [staging, production]) {
      const steps = job.split(/^ {6}- /m);
      const smoke = steps.pop();
      assert.match(smoke, /run: pnpm verify smoke\n/, "the smoke test must be the last step");
      for (const name of ["SMOKE_WEB_URL", "SMOKE_SYNC_URL", "SMOKE_RELEASE"]) {
        assert.match(smoke, new RegExp(`^ {10}${name}: `, "m"));
      }
      assert.match(job, /^ {6}id-token: write$/m);
      const deploys = steps.filter((s) => / deploy --/.test(s));
      assert.equal(deploys.length, 2);
      for (const s of deploys) assert.match(s, /--env LOCKSTEP_RELEASE="\$GITHUB_SHA"/);
      assert.doesNotMatch(job, /continue-on-error|\|\| true/);
    }
  });

  it("web gives the smoke test's token to a workflow that exists", () => {
    const source = readFileSync(new URL("../apps/web/src/lib/smoke.ts", import.meta.url), "utf8");
    const file = /"\/\.github\/workflows\/(.+)@refs\/heads\/main"/.exec(source)?.[1];
    assert.ok(
      workflows.some((w) => w.name === file),
      `${file} isn't a workflow`,
    );
  });

  it("the injection rule actually catches an interpolated PR title", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal GitHub expression is the test input
    assert.match("run: echo ${{ github.event.pull_request.title }}", UNTRUSTED);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal GitHub expression is the test input
    assert.doesNotMatch("run: echo ${{ matrix.browser }}", UNTRUSTED);
  });
});
