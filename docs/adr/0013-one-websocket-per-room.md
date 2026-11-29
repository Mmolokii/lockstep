# 0013. Use one WebSocket per room in protocol v1

- **Status:** Accepted
- **Date:** 2026-11-29
- **Milestone:** M3

## Context

[ADR 0005](0005-one-ydoc-per-file-plus-tree-doc.md) gives each file its own Y.Doc, plus one tree document per project. So a client is in several rooms at once: the tree plus each open file. ADR 0005 left it to the protocol (#30) to decide whether each room gets its own socket or several rooms share one.

Close codes ([RFC 0001](../rfcs/0001-wire-protocol-v1.md)) tell the client what to do next. 4403 means "access removed, don't reconnect"; 4413 means "too large". Authorisation, rate limits and backpressure are all applied per connection.

## Options considered

### One socket per room

The URL names the room: `/rooms/<docId>`.

- **Pros:**
  - A close code always refers to exactly one room.
  - Each connection has one token and one role.
  - Limits and backpressure are per room without extra bookkeeping.
  - Messages carry no room ID.
- **Cons:**
  - A few sockets per session, each with its own handshake and heartbeat.

### Several rooms on one socket

Every message carries a room ID.

- **Pros:** one connection and one heartbeat.
- **Cons:**
  - A close code would have to mean "every room" or be replaced by per-room error messages.
  - Authorisation would be per message and per room, with a token for each room inside one connection.
  - Every message would grow by a room ID, and so would the decoder's fuzz surface.

## Decision

One WebSocket per room for protocol v1. The client closes sockets for files it no longer has open.

## Consequences

- The server's connection count is roughly users × open documents. The `/metrics` connection gauge (#41) tracks it, and the M7 load test sizes instances by it.
- `sync-client` manages one connection per open document: the tree plus the visible and recently used files.
- **How we'd know this was wrong:** the M7 load test finds per-connection overhead (memory, heartbeats) is the limiting cost per user, or real sessions routinely hold dozens of sockets. Multiplexing would then be a protocol v2 change under RFC 0001's compatibility policy.
