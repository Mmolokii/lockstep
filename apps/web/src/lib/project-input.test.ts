import { expect, it } from "vitest";
import { MAX_NAME_LENGTH } from "./names.ts";
import { projectInput } from "./project-input.ts";

it.each(["Notes", "Ünïcode 日本語", "👩‍💻 team", "<b>bold</b>", "x".repeat(MAX_NAME_LENGTH)])(
  "accepts %s",
  (name) => {
    expect(projectInput.parse({ name })).toEqual({ name });
  },
);

it("trims spaces around a name", () => {
  expect(projectInput.parse({ name: "  a b " })).toEqual({ name: "a b" });
});

it.each([
  ["nothing", undefined],
  ["no name", {}],
  ["only spaces", { name: "   " }],
  ["too long", { name: "x".repeat(MAX_NAME_LENGTH + 1) }],
  ["not text", { name: 1 }],
  ["a line break", { name: "a\nb" }],
  ["a null byte", { name: "a\0b" }],
  ["reversed text", { name: "a\u202eb" }],
  ["a character that takes no space", { name: "a\u200bb" }],
  ["a field it doesn't know", { name: "a", role: "owner" }],
])("refuses %s", (_, input) => {
  expect(projectInput.safeParse(input).success).toBe(false);
});
