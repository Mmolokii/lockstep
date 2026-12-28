import { beforeEach, describe, expect, it } from "vitest";
import { forgetLinkSecret, LINK_SECRET, linkUrl, takeLinkSecret } from "./link-secret.ts";

const SECRET = "Ab-_".repeat(5).concat("Zz");
const open = (url: string) => history.replaceState(null, "", url);

beforeEach(() => {
  forgetLinkSecret();
  open("/join");
});

describe("the secret in a share link", () => {
  it("is after the #, where browsers don't send it", () => {
    const url = new URL(linkUrl("https://lockstep.example", SECRET));
    expect(url.hash).toBe(`#${SECRET}`);
    expect(url.pathname + url.search).toBe("/join");
  });

  it("leaves the address bar, and lasts until it's forgotten", () => {
    open(`/join?signin=failed#${SECRET}`);
    expect(takeLinkSecret()).toBe(SECRET);
    expect(location.href).not.toContain(SECRET);
    expect(location.search).toBe("?signin=failed");
    // As after the trip to GitHub.
    expect(takeLinkSecret()).toBe(SECRET);
    forgetLinkSecret();
    expect(takeLinkSecret()).toBeUndefined();
  });

  it("is replaced by a newer link, even a broken one", () => {
    open(`/join#${SECRET}`);
    takeLinkSecret();
    const newer = "B".repeat(22);
    open(`/join#${newer}`);
    expect(takeLinkSecret()).toBe(newer);
    open("/join#cut-off");
    expect(takeLinkSecret()).toBeUndefined();
    expect(location.hash).toBe("");
  });

  it("has 22 characters", () => {
    expect(LINK_SECRET.test(SECRET)).toBe(true);
    for (const wrong of ["", SECRET.slice(1), `${SECRET}A`, `${SECRET}\n`, "+".repeat(22)]) {
      expect(LINK_SECRET.test(wrong), wrong).toBe(false);
    }
  });
});
