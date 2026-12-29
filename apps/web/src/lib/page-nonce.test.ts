import { afterEach, expect, it } from "vitest";
import { pageNonce } from "./page-nonce.ts";

afterEach(() => document.head.replaceChildren());

it("reads the nonce of the first marked script", () => {
  document.head.append(document.createElement("script"));
  expect(pageNonce()).toBeUndefined();
  for (const nonce of ["first", "second"]) {
    const script = document.createElement("script");
    script.setAttribute("nonce", nonce);
    script.nonce = nonce;
    document.head.append(script);
  }
  expect(pageNonce()).toBe("first");
});
