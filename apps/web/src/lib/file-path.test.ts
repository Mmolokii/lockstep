import { expect, it } from "vitest";
import {
  checkFilePath,
  MAX_FILE_NAME_BYTES,
  MAX_FILE_PATH_BYTES,
  type PathProblem,
} from "./file-path.ts";

const long = "a".repeat(200);

it.each([
  "main.ts",
  "src/lib/file-path.ts",
  ".gitignore",
  ".github/workflows/ci.yml",
  "a..b/...c",
  "my notes (1).md",
  "日本語/ünï.md",
  "👩‍💻.md",
  "console.ts",
  "com10.txt",
  "x".repeat(MAX_FILE_NAME_BYTES),
  [long, long, long, long, long, "a".repeat(MAX_FILE_PATH_BYTES - 5 * 201)].join("/"),
])("accepts %s", (path) => {
  expect(checkFilePath(path)).toEqual({ ok: true, path });
});

const refused: Record<PathProblem, string[]> = {
  empty: [""],
  "too long": [
    "x".repeat(MAX_FILE_NAME_BYTES + 1),
    // 128 characters, 256 bytes.
    "é".repeat(128),
    [long, long, long, long, long, "a".repeat(MAX_FILE_PATH_BYTES - 5 * 201 + 1)].join("/"),
    // 605 characters, 1205 bytes.
    Array(6).fill("é".repeat(100)).join("/"),
    "a/".repeat(1_000_000),
  ],
  "hidden character": ["a\0.ts", "a\nb", "gpj\u202etxt.exe", "a\u200b.ts", "a\ud83d"],
  "not allowed character": ["C:/x", "C:\\x", "..\\..\\x", "a:b", "a*", "a?", 'a"b', "<b>", "a|b"],
  "not a name": [
    "..",
    ".",
    "../x",
    "../../x",
    "a/../../x",
    "a/..",
    "a/./b",
    "/etc/passwd",
    "//server/share",
    "a//b",
    "a/",
    " a",
    "a ",
    "a./b",
    ".. /x",
    "...",
  ],
  "reserved name": [
    "CON",
    "nul.txt",
    "src/Aux.ts",
    "com1",
    "LPT9.tar.gz",
    "com¹.txt",
    "nul .txt",
    ".git/hooks/pre-commit",
    "sub/.GIT/config",
    "GIT~1/config",
    ".g\u200cit/config",
  ],
};

it.each(
  Object.entries(refused).flatMap(([problem, paths]) =>
    paths.map((path) => [path.slice(0, 40), problem, path] as const),
  ),
)("refuses %j: %s", (_, problem, path) => {
  expect(checkFilePath(path)).toEqual({ ok: false, problem });
});

it("gives the two encodings of an accented letter one path", () => {
  expect(checkFilePath("cafe\u0301.md")).toEqual({ ok: true, path: "caf\u00e9.md" });
});
