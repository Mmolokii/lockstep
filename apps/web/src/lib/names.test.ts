import { expect, it } from "vitest";
import { displayName, hasHidden, MAX_NAME_LENGTH } from "./names.ts";

it.each(["Ana", "Ünïcode 日本語", "👩‍💻", "نامه\u200cای", "עברית", "<b>&amp;"])(
  "shows %s",
  (text) => {
    expect(hasHidden(text)).toBe(false);
    expect(displayName(text, "login")).toBe(text);
  },
);

it.each([
  ["a null byte", "\0"],
  ["a line break", "\n"],
  ["an escape character", "\u001b"],
  ["a line separator", "\u2028"],
  ["a right-to-left override", "\u202e"],
  ["a right-to-left isolate", "\u2067"],
  ["a right-to-left mark", "\u200f"],
  ["a zero-width space", "\u200b"],
  ["a byte order mark", "\ufeff"],
])("takes %s out of a GitHub name", (_, char) => {
  expect(hasHidden(`a${char}b`)).toBe(true);
  expect(displayName(`a${char}b`, "login")).toBe("ab");
});

it("replaces half a character", () => {
  expect(hasHidden("a\ud83d")).toBe(true);
  expect(displayName("a\ud83d", "login")).toBe("a\ufffd");
});

it.each([null, "", "  ", "\u202e\u200b"])("uses the login when the name is %j", (name) => {
  expect(displayName(name, "login")).toBe("login");
});

it("shortens a long name without cutting a character in half", () => {
  expect(displayName("👍".repeat(300), "login")).toBe("👍".repeat(MAX_NAME_LENGTH));
});
