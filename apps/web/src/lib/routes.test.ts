import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const API = join(import.meta.dirname, "..", "app");

/** Routes that do their own checks, and why. */
const EXCEPTIONS: Record<string, string> = {
  "api/auth/[...path]/route.ts": "better-auth checks the origin and limits requests",
  "api/smoke/token/route.ts": "GitHub's signed statement takes the session's place (ADR 0021)",
};

const files = globSync("**/route.{ts,tsx,js}", { cwd: API }).sort();

/** The methods a route file exports that aren't made by `change` and its two relatives. */
function unchecked(source: string): string[] {
  const reads = new Set(["GET", "HEAD", "OPTIONS"]);
  return [
    ...source.matchAll(/\bexport\b[^;=(]*?\b([A-Z]{3,7})\b(\s*=\s*change(Project|Document)?\()?/g),
  ]
    .filter(([, method, made]) => !reads.has(method ?? "") && made === undefined)
    .map(([, method]) => method ?? "");
}

it("makes every route that changes something with `change`", () => {
  expect(files).toContain("api/projects/route.ts");
  for (const file of files) {
    if (file in EXCEPTIONS) continue;
    const source = readFileSync(join(API, file), "utf8");
    expect([file, unchecked(source)]).toEqual([file, []]);
    // A handler from elsewhere could be anything.
    expect(source).not.toMatch(/export\s*(\*|\{)/);
  }
  expect(files).toEqual(expect.arrayContaining(Object.keys(EXCEPTIONS)));
});

it("notices the ways to get around it", () => {
  expect(unchecked("export const POST = change(\n")).toEqual([]);
  expect(unchecked("export const PATCH = changeProject(\n")).toEqual([]);
  expect(unchecked("export const POST = changeDocument(\n")).toEqual([]);
  expect(unchecked("export function GET() {}")).toEqual([]);
  expect(unchecked("export async function POST() {}")).toEqual(["POST"]);
  expect(unchecked("export const DELETE = async () => {}")).toEqual(["DELETE"]);
  expect(unchecked("export const PUT = other(change())")).toEqual(["PUT"]);
});
