# 0018. Check a writer epoch on every write to a document

- **Status:** Accepted
- **Date:** 2026-12-27
- **Milestone:** M4 (M7 builds on it)
- **Issue:** #68. Designed in [RFC 0002](../rfcs/0002-persistence.md), built in #60–#62.

## Context

Only one sync server may write a document. Compaction deletes updates, so a server working from an old copy could delete edits it has never seen. Two servers can each believe they own a document:

- during a deploy, while the old server is still draining and clients reconnect to the new one;
- when a server stalls or loses its network, is replaced, and then comes back.

In the second case, the server can't know it has been replaced. So it isn't enough to decide who the writer is. The database has to refuse the old one.

## Options considered

### A Postgres advisory lock per document

- **Pros:** built in, and released by itself when the connection ends.
- **Cons:** holds a database connection open per document, and doesn't work through a transaction-mode connection pooler. A server that loses its lock without noticing could still write through another connection.

### A lease in Redis or Postgres, with an expiry time

- **Pros:** decides who may be the writer, and recovers from a crash by itself.
- **Cons:** not enough alone. A server can check its lease, stall until it expires, and then write. It also depends on clocks, and on Redis if it's kept there.

### An epoch in the document's row, checked by every write

`documents.writer_epoch` goes up by one each time a server loads the document. Each write carries the epoch that server was given, and does nothing if it's no longer the current one.

- **Pros:** the check and the write are one statement, so nothing can happen between them. No clocks, no extra connections, no extra round trip.
- **Cons:** the newest server always wins, whether or not it should. An old writer only finds out when it next writes.

## Decision

**Every load raises the document's `writer_epoch`, and every append, snapshot and delete checks it in the same SQL statement.** A server whose write is refused stops saving that document and closes its clients: 1012 if another server took over, so they reconnect, or 4404 if the document was deleted.

## Consequences

- **A replaced server can't change stored data,** however long it stalled. Tested with two servers on one document (#60), and in the store for all three kinds of write (#60, #62).
- **What the refused server hadn't saved was never acknowledged,** so its clients send it again after reconnecting.
- **The epoch doesn't choose the writer.** If clients of one document were spread over two servers, each load would take it from the other. Until M7, production runs exactly one sync server ([ADR 0010](0010-hosting-fly-johannesburg.md)). M7 must add something that decides who may claim, such as a lease ([ADR 0007](0007-redis-pubsub-fan-out-with-single-writer.md)). The epoch stays as the check behind it.
- **An old server with nothing to write doesn't notice.** Its clients stay connected and miss edits made on the new server until one of them types. With one server this can only happen around a deploy, where the drain closes them. M7 has to cover it, for instance by announcing takeovers.
- **Every load is also a write,** so a document can't be opened from a read-only replica.
- `lockstep_sync_writers_lost_total{reason="superseded"}` counts takeovers. Outside a deploy it should stay at 0.
- **How we'd know this was wrong:** that count rising with one server running, or a missing update in a document that two servers have written.
