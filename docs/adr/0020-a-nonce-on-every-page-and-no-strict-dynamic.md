# 0020. A nonce on every page, and no `'strict-dynamic'`

- **Status:** Accepted
- **Date:** 2026-12-29
- **Milestone:** M5
- **Issue:** #78

## Context

People type names and code that others see. React escapes them, but one mistake would let someone's text run as a script, with the reader's session. A Content Security Policy is the second line: the browser refuses scripts the page didn't mean to have.

Next.js writes inline scripts into every page. Until now the policy allowed all inline scripts (`'unsafe-inline'`), so it stopped nothing.

## Options considered

### Hashes of the inline scripts

- **Pros:** pages can be built ahead of time and cached.
- **Cons:** Next's inline scripts carry the page's data, so they differ per person. Its support for hashes covers only files, and is experimental.

### A nonce per response, with `'strict-dynamic'`

What Next's guide and Google recommend.

- **Pros:** no list of allowed sites. Scripts from other sites can load their own helpers.
- **Cons:** any script that page code adds is allowed, even without a nonce. I tried it: an inline script created with `createContextualFragment` ran in Chromium, Firefox and WebKit.

### A nonce per response, and our own files (`'self'`)

- **Pros:** the same injected script is blocked, in all three.
- **Cons:** any script file on our own site is allowed, so the site must never serve one that a person made.

## Decision

**Scripts and styles run only from our own files, or with the nonce of the response they're in.** `src/proxy.ts` makes the nonce. Everything it doesn't cover, such as API answers and files, gets a policy that allows nothing (`next.config.ts`), so a page that was missed breaks visibly instead of being served unprotected.

`'strict-dynamic'` is for sites with third-party scripts. Lockstep has none.

## Consequences

- **Every page is rendered per request.** All but the "not found" page already were, because they depend on who's asking.
- **Inline `style` attributes from the server don't work.** Next's own "not found" and error pages use them, so Lockstep has its own. CodeMirror adds its styles with the page's nonce.
- **Files that people make must not be served from this site as scripts.** The zip download (M6b) has to be sent as an attachment with its own type. A preview of someone's HTML would need another domain.
- **A third-party script** (an analytics tag, say) won't run without changing this decision.
- **WebKit reports one violation of its own:** a raw tab character typed as text gets wrapped in a styled `span`. The style is dropped and the text arrives unchanged. The Tab key doesn't do this.
- **Development is looser:** eval for React's error stacks, and inline styles for Next's error overlay. The browser tests run the production build.
- **How we'd know this was wrong:** a feature needs a script from another site, or rendering pages per request shows up in page load times.
