/**
 * A share link is `/join#<secret>`. Browsers don't send what's after the `#`,
 * so the secret stays out of server logs and `Referer` headers (RFC 0003).
 * Never put it in a path or a query string.
 */

/** 128 bits in base64url. */
export const LINK_SECRET = /^[\w-]{22}$/;

const KEY = "lockstep:join";

export const linkUrl = (origin: string, secret: string) => `${origin}/join#${secret}`;

/**
 * The secret this page was opened with. Takes it out of the address bar, and
 * keeps it for this tab, because signing in leaves the page.
 */
export function takeLinkSecret(): string | undefined {
  const { hash, pathname, search } = location;
  if (hash !== "") {
    history.replaceState(history.state, "", pathname + search);
    const secret = hash.slice(1);
    // Anything else replaces an older link too, so a mistyped one can't open that.
    if (LINK_SECRET.test(secret)) sessionStorage.setItem(KEY, secret);
    else forgetLinkSecret();
  }
  return sessionStorage.getItem(KEY) ?? undefined;
}

export function forgetLinkSecret(): void {
  sessionStorage.removeItem(KEY);
}
