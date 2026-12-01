# 0017. "Synced" counts local updates, and deletes wait for a ping fence

- **Status:** Accepted
- **Date:** 2026-12-01
- **Milestone:** M3
- **Issue:** #42

## Context

[RFC 0001](../rfcs/0001-wire-protocol-v1.md) gives the client this rule: it's synced when, for every client ID *c* in its local state vector, the last `ack`'s state vector *S* has *S*[*c*] ≥ local[*c*]. Building the production client (#42) turned up two cases where that rule gets the answer wrong.

**1. Deletes don't move the state vector.** A Yjs delete adds to the delete set and creates no new struct, so no clock advances. Checked on Yjs 13.6.33: insert "hello", delete two characters, and the state vector is byte-for-byte the same, while the update carries the delete (10 bytes, `parseUpdateMeta` gives empty `from` and `to`). Under the RFC rule the client reads as synced the instant the user presses backspace, before the delete has left the browser. That breaks AGENTS.md never-do #5: never show "synced" without an `ack` covering the local updates.

**2. A peer's update arriving after the last `ack` makes the rule say "not synced".** The server broadcasts other clients' updates but sends no `ack` for them, and sends no `ack` at all to a connection that hasn't sent anything. So after a peer types, the local state vector is ahead of *S* for the peer's client ID, and stays that way until this client next edits. The status would show "saving" with nothing of ours outstanding. This one errs on the safe side, but it's still false.

The wire already has what's needed. RFC 0001's `ack` promise is that *S* covers everything the connection sent before the server sent the `ack`. The server handles a socket's frames in order, and a WebSocket delivers in order.

## Options considered

### A. Change the wire: number the frames the `ack` covers

`ack` gains a count of the connection's sync frames it covers. The client then knows exactly which updates each `ack` covers, deletes included.

- Precise, with no extra frames.
- A wire change: the `protocol-change` label, RFC and fuzz updates, and a field every future server has to keep right, including M4's batched flush and M7's multi-instance setup.

### B. Client-side, with the existing messages: track local updates, and fence deletes with a ping

The client keeps a list of its own unacknowledged updates. Each records the state vector it reaches (`to`) and whether it deletes anything.

- **Inserts:** an update is acknowledged once *S* covers its `to`. That's the RFC rule restricted to the client's own updates, which fixes case 2.
- **The handshake:** the first `ack` on a connection covers everything in that connection's step 2, deletes included. The server sends no `ack` before the step 2 arrives, and `Y.encodeStateAsUpdate` always carries the whole delete set.
- **Deletes after the handshake:** the client sends `ping(n)` after the delete. When `pong(n)` arrives, the server has received the delete. Any `ack` that arrives after that `pong` was sent after it, so it covers the delete. To make sure such an `ack` comes, the client sends an empty `sync-update` on the `pong`. The server acknowledges empty updates like any other.

Costs:
- A fence is two extra frames out: a ping of 2–6 bytes and an empty update of 5 bytes, measured with the real encoder. A pong and an `ack` come back.
- "Synced" after a delete lags by about two round trips.
- Fences are throttled: at most one in flight, and at most one per 200 ms (`fenceIntervalMs`). A fence covers every delete sent before its ping. That caps fence traffic at 10 frames/s, well inside the 60/s rate limit even while a key is held down.

### C. Keep the RFC rule, and accept the delete gap

Rejected: it shows "synced" with an edit still in the browser, which is the one thing the status must never do.

## Decision

Option B. The client counts its own unacknowledged updates. Inserts are acknowledged by state-vector coverage. Deletes sent after the handshake need a ping fence followed by an `ack`. "Synced" means the handshake is done and that list is empty. The pending count shown in the UI is the length of that list: the number of local transactions not yet acknowledged.

## Consequences

- **No wire change.** The client works against the M3 server as it is. It stays correct in M4, because the argument rests on the `ack` promise, which M4 strengthens (durable rather than in memory) without changing.
- **Viewers:** a viewer sends an empty step 2 and no updates. Its local edits (stale offline edits from IndexedDB, say) stay pending, so its status says "syncing" rather than pretending. With no local edits, a viewer reaches "synced" on the `ack` for its empty step 2.
- **Heartbeats (#44)** must draw nonces from the same counter, so a heartbeat pong is never mistaken for a fence's. A pong that isn't the fence's is ignored by the fence.
- **`apps/sync`'s `TestClient` keeps the RFC rule, so it has both gaps.** It's test infrastructure for the server, not what users see. The verify scenarios (#100) should drive `SyncClient` instead.
- **We'd know this was wrong** if an M7 chaos run found an edit lost after the client had shown "synced". The `status never lies` e2e (#88) checks the same thing from the browser.
- [docs/protocol.md](../protocol.md) states the amended client rule. RFC 0001 points here.
