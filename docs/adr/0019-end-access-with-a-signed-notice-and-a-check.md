# 0019. End access with a signed notice, and a check in Postgres behind it

- **Status:** Accepted
- **Date:** 2026-12-29
- **Milestone:** M5 (M7 builds on it)
- **Issue:** #77. Designed in [RFC 0003](../rfcs/0003-auth-and-access.md).

## Context

The sync server checks a room token once, when a socket connects ([ADR 0006](0006-room-token-auth-for-sockets.md)). So when an owner removes someone:

- the document they have open would stay open, until the hourly check (#75);
- a token they already hold would let them back in for up to 5 more minutes.

`web` makes the change and the sync server holds the sockets. They're separate services at separate hosts, and share only Postgres and the token key pair. A message between them can always be lost.

## Options considered

### Look up access in Postgres on every connection

- **Pros:** no token could be too old, and nothing has to be remembered.
- **Cons:** open sockets still need a push. Every connection waits for the database, and during an outage nobody could rejoin an open room, which works today (#65).

### `LISTEN` / `NOTIFY`

- **Pros:** sent exactly when the change commits.
- **Cons:** Neon ends listeners when it scales to zero, so the server would keep reconnecting and catching up, and keep the database awake.

### Redis from `web`

- **Pros:** reaches several sync servers at once.
- **Cons:** puts Redis on the public internet, or needs a relay next to the sync server, which is what an endpoint on the sync server already is. A message published while a server is disconnected is lost.

### A signed HTTP notice, with the table read once a minute

- **Pros:** at once when it works, and within a minute when it doesn't. No new secret, dependency or service.
- **Cons:** a public endpoint, and two paths to keep correct.

## Decision

**Each person's access to a project has an ID, the grant, which every token carries. When access ends, `web` writes the ID to `ended_grants` in the same transaction, then sends the sync server a notice.** An ended grant never comes back: a new role, or being added again, gives a new one.

- **The notice** is `POST /internal/ended-grants` on the sync server's public port. The body is a JWS signed with the room-token key, with a type of its own, valid for 60 s. `web` waits up to 2 s for the answer. If there's none, the change stands, and the page says that open documents close within a minute.
- **The check** reads `ended_grants` every 60 s while anyone is connected, from a minute before the last read that worked. It uses the database's clock only.
- **At startup** the server reads the last 10 minutes, and opens no document until that has worked.
- **A grant that has ended is refused for 10 minutes,** longer than any token that names it can last.

## Consequences

- **Open documents close in milliseconds.** From the owner's request to the closed socket: 3.6 ms at the median, 5.4 ms at the 99th percentile and 8.5 ms at most, over 300 removals (Apple M4, everything on one machine, so without a network between the services).
- **A lost notice costs up to a minute.** `lockstep_sync_grants_ended_total{source="check"}` counts those. Anything above 0 is worth a look.
- **If the sync server can't reach Postgres either,** access lasts until the hourly check. `lockstep_sync_grant_check_age_seconds` shows it.
- **Migrations must run before the sync server starts.** Without the table, no document opens (1013).
- **Everything that ends access must record it.** `packages/db` does it in `endGrants`; #79 (deleting a project) must call it too. Nothing in the database enforces this.
- **The database can sleep** while nobody is connected.
- **With several servers (M7),** a notice reaches only one. It has to pass it on; each server's own check already covers the rest.
- **How we'd know this was wrong:** the `check` count keeps rising, so notices are routinely lost, or reading once a minute costs more than expected ([#55](https://github.com/Mmolokii/lockstep/issues/55)).
