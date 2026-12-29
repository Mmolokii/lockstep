import { posix, win32 } from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { checkFilePath } from "./file-path.ts";

// Mostly pieces that matter to a path, so that a good share of the results is accepted.
const piece = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom("a", "b", ".", "..", "/", "\\", " ", "~", "é", "e\u0301"),
  },
  {
    weight: 1,
    arbitrary: fc.constantFrom("C:", "\0", ".git", "nul", "%2e", "%2f", "\uff0f", "\u2024"),
  },
  { weight: 1, arbitrary: fc.string({ unit: "binary", maxLength: 3 }) },
);
const paths = fc.array(piece, { maxLength: 12 }).map((pieces) => pieces.join(""));

it("never accepts a path that leaves the folder it's unpacked in", () => {
  let accepted = 0;
  fc.assert(
    fc.property(paths, (input) => {
      const checked = checkFilePath(input);
      if (!checked.ok) return;
      accepted++;
      for (const [{ join, resolve, sep }, root] of [
        [posix, "/project"],
        [win32, "C:\\project"],
      ] as const) {
        // `resolve` also catches one that starts again from somewhere else.
        expect(resolve(root, checked.path)).toBe(join(root, checked.path));
        expect(resolve(root, checked.path).startsWith(root + sep)).toBe(true);
      }
      // Reading back a path that passed changes nothing.
      expect(checkFilePath(checked.path)).toEqual(checked);
    }),
    { numRuns: 5000 },
  );
  expect(accepted).toBeGreaterThan(100);
});
