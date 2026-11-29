import { describe, expect, it } from "vitest";
import { CloseCode, isCloseCode } from "./close-codes.ts";

describe("CloseCode", () => {
  it("keeps the documented numeric values stable", () => {
    expect(CloseCode).toEqual({
      Normal: 1000,
      MessageTooBig: 1009,
      ServiceRestart: 1012,
      TryAgainLater: 1013,
      MalformedMessage: 4400,
      InvalidToken: 4401,
      Forbidden: 4403,
      RoomNotFound: 4404,
      TooLarge: 4413,
      UnsupportedVersion: 4426,
      RateLimited: 4429,
    });
  });

  it("recognises known codes and rejects unknown ones", () => {
    expect(isCloseCode(4401)).toBe(true);
    expect(isCloseCode(4426)).toBe(true);
    expect(isCloseCode(1001)).toBe(false);
  });
});
