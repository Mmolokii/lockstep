# 0014. Send `ack` only once the acknowledged state is durable

- **Status:** Accepted
- **Date:** 2026-11-29
- **Milestone:** M3 (in memory), M4 (Postgres)

## Context

The client shows "synced" only when a server `ack` covers every local update (BUILD_PROMPT §0.1). The M7 chaos test checks that "no acknowledged edit is ever lost". So when the server sends `ack` decides what "synced" promises the user.

From M4, the server batches writes to Postgres about every 500 ms ([ADR 0008](0008-update-log-persistence-with-snapshots.md), Proposed). An update reaches memory long before it reaches disk.

## Options considered

### Acknowledge on receipt (applied in memory)

- **Pros:** "synced" appears as soon as the server has the update.
- **Cons:** the server can crash between `ack` and flush. The edit then survives only if some client still holds it. If its author has since closed the tab and cleared site data, an acknowledged edit is gone, which is exactly what the chaos test forbids.

### Acknowledge after the flush that contains the update

- **Pros:** "synced" means stored. The chaos test's invariant holds by construction.
- **Cons:** "synced" lags by up to one flush interval (about 500 ms) plus the write time.

## Decision

An `ack` promises that the room's state, at the server's current durability level, covers its state vector. In M3 that level is the in-memory Y.Doc, because no persistence exists yet. From M4 it's Postgres: the server sends `ack` only after the batched write that contains the connection's updates commits. The message format doesn't change between the two.

## Consequences

- The write path (#60) must tell connections when their updates are durable. This feeds the M4 RFC 0002 design.
- "Saving" for up to about half a second after typing is normal, not a fault. The feature map says so.
- While Postgres is down, `ack`s stop and clients stay in "Saving" rather than showing a false "synced". RFC 0002 defines what happens after that (#65).
- **How we'd know this was wrong:** users find the "Saving" lag confusing in feedback sessions, or the flush interval has to grow so long that "synced" stops being useful. Shortening the interval comes before weakening the promise.
