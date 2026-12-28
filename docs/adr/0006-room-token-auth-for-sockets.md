# 0006. Authenticate sockets with short-lived room tokens sent in the first message

- **Status:** Accepted. Revised to match [RFC 0003](../rfcs/0003-auth-and-access.md) and what #72 built.
- **Date:** 2026-11-26, accepted 2026-12-28
- **Milestone:** M5

## Context

`web` (Vercel) and `sync` (Fly) run on different hosts, and possibly different domains. The sync server must know who is connecting, which document they want, and their role, without calling `web` or the database to find out. It must also be possible to end someone's access while they're connected.

## Options considered

### Session cookie on the WebSocket upgrade

- **Pros:** no extra token.
- **Cons:** needs the same parent domain, or third-party cookies. The sync server would need to read sessions, so a break-in there would expose them, and every connection would cost a query. It's exposed to cross-site WebSocket hijacking unless `Origin` is checked carefully.

### Token in the URL query string (`wss://…?token=`)

- **Pros:** simple, and works everywhere.
- **Cons:** URLs end up in proxy logs, load-balancer logs, browser history and error reports. A leaked log line would grant access.

### Short-lived signed token, sent as the first message after the upgrade

`web` checks membership and signs a token for one person, one document and one role. The client sends it in an `auth` message, and the server verifies it locally.

- **Pros:** works across domains, nothing sensitive appears in URLs, and checking it needs no database.
- **Cons:** the server must hold unauthenticated sockets briefly, and a token stays valid after the access behind it has ended, unless something says otherwise.

## Decision

**Short-lived tokens signed with Ed25519, sent in the first message.** The format is [ADR 0015](0015-room-tokens-jws-eddsa.md)'s.

- **`web` holds the private key.** Sync servers hold only public keys, so a compromised one can't make tokens.
- **`POST /api/rooms/:docId/token`** issues them. The document's own project decides the role, whatever the request says. Someone who isn't a member gets the same 404 as for a document that doesn't exist.
- **Claims:** `sub` (user), `doc`, `role` (`editor` or `viewer`; an owner gets `editor`), `grant`, `exp` and `jti`. The header has `kid`, for rotation, and `typ`, so nothing else signed with the key can pass for a room token.
- **`grant` names the access the token came from.** It's required. When access ends, that ID is dead for good, and so is every token that names it (#77).
- **Lifetime: 5 minutes, only for connecting.** The client fetches a new one for each attempt.
- **Closes:** no `auth` within 5 s, or a token that is expired, forged or malformed → 4401. A token for another document → 4403. A document that doesn't exist → 4404.
- **The role is checked on every message,** not only at connect (#74, #103).
- **The sync server never creates documents.** Only `web` does, for people who may edit the project. So a token that outlives its document can't bring it back.

Changed since the first proposal: the `grant` claim is new, and `web` will tell the sync server that access has ended over HTTP instead of a Redis channel, which it can't reach. RFC 0003 has the reasons.

## Consequences

- Rotating keys has a [procedure](../runbook.md#rotate-room-token-signing-keys--implemented-72). Sync servers accept several public keys at once.
- **Until #77, ending someone's access doesn't close sockets that are already open,** and a token they hold works for up to 5 more minutes. No page can remove a member yet.
- **A socket is checked again every hour** (#75): it's closed with 4401, and the client needs a new token. If `web` refuses one, the client stops and says why.
- There's no replay list for `jti`. Someone who can steal a token within its 5 minutes can also use it first.
- **How we'd know this was wrong:** the hourly re-authentication or the "access ended" notices (RFC 0003) turn out to cost more than looking up access in Postgres on every connection.
