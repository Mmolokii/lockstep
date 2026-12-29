# Lockstep wire protocol (v1)

> **Status:** specified by [RFC 0001](rfcs/0001-wire-protocol-v1.md). The encoder and decoder are #31, the fuzz suite is #32. The RFC explains each choice and the alternatives; this page is the reference to implement against.
>
> Any change to this document needs the `protocol-change` label, and must follow the compatibility policy at the end of this page.

## Transport

- **One WebSocket per room**, where a room is one Y.Doc: a file or a project's tree ([ADR 0013](adr/0013-one-websocket-per-room.md)).
- **URL:** `wss://<sync-host>/rooms/<docId>`, where `docId` is a lowercase UUID.
  - The URL carries nothing else. **Tokens never appear in it** ([ADR 0006](adr/0006-room-token-auth-for-sockets.md)).
  - A malformed `docId` is closed with 4404 after the upgrade.
  - Whether a room exists is checked only after `auth`.
- **Binary frames only.** A text frame closes with 4400.
- **One frame holds exactly one message.** Trailing bytes close with 4400.

## Encoding

All messages use [`lib0`](https://github.com/dmonad/lib0) encoding (as Yjs does): `message := varUint(type) payload`.

| Notation | Meaning |
|---|---|
| `varUint` | Unsigned LEB128 integer, at most 2^53 − 1, in its shortest form (padded encodings such as `80 00` are rejected) |
| `varUint8Array` | `varUint(length)` followed by that many bytes |
| `varString` | UTF-8 bytes encoded as a `varUint8Array` |

The decoder never throws. It returns `{ ok: true, message }` or `{ ok: false, error }`, where `error.kind` is one of:

- `truncated`
- `unknown-type`
- `unknown-subtype`
- `out-of-range`
- `too-long`
- `invalid-utf8`
- `trailing-bytes`
- `unsupported-version`: an `auth` whose `protocolVersion` this decoder doesn't speak. The rest of the frame isn't read, because it's another version's layout. Closes with **4426**; every other kind closes with 4400.

Each error carries the byte `offset` where decoding stopped. It's safe to log; the frame itself is not.

## Message types

| Type | Name | Direction | Payload |
|---:|---|---|---|
| 0 | `sync` | both | `varUint(subtype)` followed by the subtype's payload |
| 1 | `awareness` | both | `varUint8Array(update)`: `y-protocols/awareness` encoding |
| 2 | `auth` | client → server | `varUint(protocolVersion)` `varString(token)` `varString(traceId)` |
| 3 | `auth-ok` | server → client | `varUint(protocolVersion)` `varUint(role)` (0 = viewer, 1 = editor) |
| 4 | `ack` | server → client | `varUint8Array(stateVector)` |
| 5 | `error` | server → client | `varUint(code)` `varString(detail)`: non-fatal only |
| 6 | `ping` | client → server | `varUint(nonce)` |
| 7 | `pong` | server → client | `varUint(nonce)`, echoing the `ping` |
| 8 | `doc-meta` | server → client | `varUint(docBytes)` `varUint(maxDocBytes)` |

Types 0 and 1 match `y-protocols`. The server closes with 4400 if it receives a message type meant only for clients (3, 4, 5, 7 or 8).

### `sync` subtypes (type 0)

| Subtype | Name | Payload |
|---:|---|---|
| 0 | step 1 | `varUint8Array(stateVector)` |
| 1 | step 2 | `varUint8Array(update)` |
| 2 | update | `varUint8Array(update)` |

The server fully decodes every update (`Y.decodeUpdate`) before applying it. A failure closes with 4400, and the room is left untouched.

### Field rules

| Field | Rule |
|---|---|
| `protocolVersion` | 1. Anything the server doesn't support → 4426 |
| `token` | 1 to 4,096 bytes. Opaque to the protocol; the format is set by RFC 0003. |
| `traceId` | 0 to 64 bytes from `[A-Za-z0-9-]`. Empty means none. |
| `nonce` | 0 to 2^32 − 1 |
| `detail` | 0 to 256 bytes. Never includes document contents. |

### `error` codes (type 5)

| Code | Name | Sent when |
|---:|---|---|
| 1 | `awareness-rejected` | An awareness update was dropped: malformed, more than one entry, or not the connection's bound client ID |

Clients ignore codes they don't recognise. New codes are the only addition v1 allows without a version bump.

### `doc-meta` (type 8)

The server sends `doc-meta`:

- once after the handshake
- after that, whenever `docBytes` has moved by at least 5% of `maxDocBytes`

The UI uses it to warn before the document size limit.

## Connection lifecycle

```
client                                         server
  │── upgrade /rooms/<docId> (no credentials) ──▶│
  │── auth(v, token, traceId) ──────────────────▶│  within 5 s, else 4401
  │◀───────────────────────── auth-ok(v, role) ───│
  │◀──────────────── sync step 1 (server SV) ─────│
  │◀──────────────── awareness (current presence) │  only if anyone has presence
  │── sync step 1 (client SV) ──────────────────▶│
  │◀──────────────── sync step 2 (client lacks) ──│
  │◀──────────────── doc-meta ────────────────────│
  │── sync step 2 (server lacks, may be empty) ─▶│
  │◀──────────────────────────────── ack(SV) ─────│  handshake complete
  │◀══ update / awareness / ping·pong / ack ═════▶│
```

- **Before `auth-ok`:** anything other than a single `auth` → 4401. A second `auth` at any point → 4400.
- **The client always answers the server's step 1 with a step 2,** even an empty one (2 bytes). The `ack` for that step 2 ends the handshake.
- **Updates are broadcast** to the room's other connections, never echoed back to the sender.

## `ack`

An `ack` with state vector *S* means two things:

- The room's durable state covers *S*. Durable means written to Postgres, in batches ([ADR 0014](adr/0014-ack-covers-durable-state.md)).
- *S* covers everything this connection sent before the `ack`.

**Client rule** ([ADR 0017](adr/0017-synced-covers-deletes-with-a-ping-fence.md), amending RFC 0001's): the client keeps a list of its own updates the server hasn't acknowledged, and is **synced** once the handshake is done and the list is empty. The pending count is the list's length.

- **The handshake:** the first `ack` on a connection covers everything in the client's step 2, deletes included.
- **Inserts:** an update is acknowledged once *S*[*c*] ≥ its end clock for every client ID *c* it touches. Only the client's own updates count, so a peer's update arriving after the last `ack` doesn't hold "synced" back. Content already in the doc at startup (from IndexedDB, under earlier sessions' client IDs) counts as one pending update until the first handshake.
- **Deletes** don't advance the state vector, so *S* can't show them. After sending one, the client sends `ping(n)`. On `pong(n)` it sends an empty `sync-update`. The first `ack` after that `pong` covers the delete. Fences are throttled to one in flight and one per 200 ms.

**Server rules:**
- One `ack` may cover several updates.
- Duplicates are acknowledged too.
- A connection that has sent nothing new gets no `ack`.
- Once a connection has sent a `ping`, it gets no `ack` until everything it sent before that ping is stored. Pongs are never delayed.
- An editor's step 2, even an empty one, is acknowledged once everything the room holds is stored: it may be empty only because the server already has edits from the client's last connection. So a join can take up to a flush interval, plus the write.
- A viewer's empty step 2 is acknowledged at once.
- A server that loses a document closes its clients and sends no `ack`: 1012 if another server took it over, 4404 if it was deleted.

## Awareness

- The first valid awareness update binds the connection's awareness client ID.
- Every awareness update must contain exactly one entry, for that client ID. Anything else is dropped and answered with `error(awareness-rejected)`; the socket stays open.
- When the connection closes, for any reason, the server broadcasts the removal of that client ID: a `null` state at the next clock.
- The state must be valid JSON. Peers `JSON.parse` every state they receive.
- Right after its `sync step 1`, a newcomer receives one `awareness` message holding everyone's current presence. If nobody has any, the server sends none.
- A client's own `null` state clears its presence, but it keeps its client ID.

## Heartbeats

- **Client:** sends `ping` every 20 s. No matching `pong` within 10 s → the client closes and reconnects. Implemented in `packages/sync-client` (#44):
  - The heartbeat starts at `auth-ok`, because a `ping` before it is closed with 4401.
  - On a timeout the client calls `close(1000, "heartbeat timeout")` but doesn't wait for the close event: a half-open connection can't complete the handshake, and a browser may not report it for minutes. It forgets the socket at once, records the close locally as 1006 "heartbeat timeout", and reconnects with backoff.
  - Heartbeat and delete-fence pings ([ADR 0017](adr/0017-synced-covers-deletes-with-a-ping-fence.md)) take nonces from one counter, so neither pong is mistaken for the other. Only the matching nonce answers a heartbeat.
  - So a dead connection is found within 30 s at most (one interval plus the timeout).
- **Server:** sends WebSocket protocol pings every `SYNC_HEARTBEAT_MS` (default 30 s); browsers answer them without any app code. A socket that hasn't answered by the next ping is destroyed, not closed, because a half-open connection can't complete a close handshake. So a dead connection is reaped within two intervals, and its presence is removed (#37).

## Authorisation (checked on every message)

| Message | Editor | Viewer |
|---|---|---|
| sync step 1 | allowed | allowed |
| sync step 2, empty update | allowed | allowed |
| sync step 2 with content | allowed | **close 4403**, not applied |
| sync update | allowed | **close 4403**, not applied |
| awareness | bound client ID only | bound client ID only |
| ping | allowed | allowed |
| `auth` after `auth-ok` | close 4400 | close 4400 |
| anything except `auth` before `auth-ok` | close 4401 | close 4401 |
| a server-only type | close 4400 | close 4400 |

"Empty" means the update decodes to zero structs and an empty delete set. When someone loses access, their sockets close with 4403 immediately. When their role changes, they close with 4401 "access changed", and the client comes back in the new role ([ADR 0019](adr/0019-end-access-with-a-signed-notice-and-a-check.md)).

## Close codes

Stable, and never renumbered. Defined in `packages/protocol/src/close-codes.ts`.

| Code | Name | Meaning | Client behaviour |
|---:|---|---|---|
| 1000 | Normal | Normal close | Don't reconnect |
| 1009 | (from `ws`) | A frame beyond the transport's hard cap | Treat as 4413 |
| **1012** | ServiceRestart | Server draining (deploy or shutdown) | **Reconnect at once, with jitter** |
| 1013 | TryAgainLater | Slow consumer: send buffer over its limit. Or the document couldn't be loaded, or took longer than `SYNC_LOAD_TIMEOUT_MS` | Reconnect with backoff |
| **4400** | MalformedMessage | Decode error, text frame, server-only type, second `auth`, or bad update | **Don't reconnect; report a bug** |
| 4401 | InvalidToken | Missing, expired or invalid token, auth timeout, or a message before `auth-ok`. Or "session too old": the socket was open for `SYNC_MAX_SESSION_MS`. Or "access changed": the person has a new role | Refresh the token, then reconnect |
| **4403** | Forbidden | Wrong room for the token, a viewer edit, or revoked access | **Don't reconnect; show "access removed"** |
| 4404 | RoomNotFound | Malformed `docId`, no such room, or its project was deleted | Don't reconnect |
| 4413 | TooLarge | Message or document over its limit | Don't reconnect; show an error |
| **4426** | UnsupportedVersion | The server doesn't support the client's `protocolVersion` | **Don't reconnect; show "a new version is available, reload"** |
| 4429 | RateLimited | Rate limit exceeded | Reconnect with longer backoff |

### Reconnection (client, #43)

`packages/sync-client` implements the table above in `closeAction` and `retryDelay`:

- **Backoff is capped full jitter:** a uniform delay in [0, min(30 s, 500 ms · 2^*n*)), where *n* is the number of failed attempts since the last completed handshake. Spreading retries over the whole window is what keeps every client of a crashed server from reconnecting at the same moment.
- **The count resets only when a handshake completes** (the first `ack`), not when a socket opens. A server that accepts and then drops connections still sees growing gaps.
- **1012:** reconnect within 1 s (uniform jitter). The count doesn't grow, because a drain isn't a failure.
- **4429:** 5 s plus the jittered backoff, so a rate-limited client never comes straight back.
- **4401:** the token callback runs on every attempt, so "refresh, then reconnect" is a plain retry with backoff. A token's expiry matters only while connecting, so nothing has to be refreshed before it.
- **"session too old" (#75):** every socket is closed with 4401 after an hour, less up to 10% at random, so that `web` checks the person's access again. The server first saves and acknowledges what the room holds, so in an outage it waits. Edits made meanwhile stay pending and go out in the next handshake.
- **"access changed" (#77):** closed with 4401 at once, without saving first, so nothing more is applied under the old role. What was applied is saved as usual. Edits not acknowledged yet stay pending. An editor sends them in the next handshake; a viewer keeps them in the browser, and they go out if that person becomes an editor again.
- **A refused token (#75):** if the token callback says that access was removed or the person is signed out, the client stops until `connect()`. Local edits stay pending.
- **Stop:** 1000, 1009, 4400, 4403, 4404, 4413 and 4426 end the session, until the app calls `connect()` again. So does a malformed frame from the server, which the client closes with 4400.
- **Everything else** (1006, 1013, unknown codes, a failed token fetch) backs off.
- **Browser network events:** on `offline` the client closes its socket (1000, "network offline"), cancels any retry, and waits. On `online` it reconnects at once with the count reset. `navigator.onLine === false` is reliable; `true` only means some network exists, so a dead connection on a live network is still found by close codes and heartbeats (#44).
- The defaults are design choices, configurable per client, to be checked against the M7 load test's reconnect storm.

## Limits

The defaults are design choices, to be checked by the M7 load test. Enforcement is #35 and #36.

| Limit | Variable | Default | Exceeded → |
|---|---|---|---|
| Maximum message size | `SYNC_MAX_MESSAGE_BYTES` | 4 MiB | 4413 |
| Maximum document size | `SYNC_MAX_DOC_BYTES` | 4 MiB | 4413, not applied |
| Inbound rate (token bucket) | `SYNC_RATE_PER_SEC`, `SYNC_RATE_BURST` | 60/s, burst 300 | 4429 |
| Auth deadline | `SYNC_AUTH_TIMEOUT_MS` | 5,000 ms | 4401 |
| Slow consumer | `SYNC_MAX_BUFFERED_BYTES` | 8 MiB | 1013 |
| Time before a new token is needed | `SYNC_MAX_SESSION_MS` | 1 hour, less up to 10% | 4401 |
| Time between checks for ended access | `SYNC_GRANT_CHECK_MS` | 60 s, only while someone is connected | 4403, 4401 or 4404 |

Edits are saved in batches ([RFC 0002](rfcs/0002-persistence.md)): `SYNC_FLUSH_INTERVAL_MS` (500 ms) after the first unsaved one, or at once when `SYNC_FLUSH_MAX_BYTES` (64 KiB) are waiting.

The first client in a room waits for `auth-ok` while the server loads the document. After `SYNC_LOAD_TIMEOUT_MS` (5 s) it's closed with 1013. Nothing but `auth` may be sent before `auth-ok`, so frames sent while waiting close with 4401.

**How each limit is measured** (implemented in #35):
- **Message size** is the frame's byte length. It's checked before decoding, so an oversized frame costs no parsing.
- **Rate** counts every inbound frame, before decoding, including `auth` and malformed frames.
- **Document size** is the length of the document's encoded state (`Y.encodeStateAsUpdate`). That's what memory, the wire and (from M4) storage pay for, not the visible text. Deleting scattered characters can **grow** it, because one run of text splits into many pieces. Measured on Yjs 13.6.33: 940 characters encode to 961 bytes, and to 6,768 after 300 scattered single-character deletes. An edit is refused only if the document *after* the edit would exceed the limit, so a delete that shrinks the document is accepted even at the limit.
- **Slow consumer** (#36): after every frame it sends, the server checks the socket's `bufferedAmount` (bytes queued in the process, not yet handed to the network). Past `SYNC_MAX_BUFFERED_BYTES`, it closes with 1013 and sends nothing more. One second later it destroys the socket: a client that isn't reading won't read the close frame either, and destroying the socket is what frees its queue. So each connection costs at most the limit plus one frame. Kernel socket buffers come on top: on the test machine they absorbed about 768 KB before the limit was reached.
- **`doc-meta`** reports exact measurements. The server re-measures each time 5% of the limit in update bytes has arrived, and near the limit it measures the result on a copy before applying.

**Constraints between the limits:**
- The message limit must be at least the document limit, so any legal document fits in one step 2.
- The buffer limit must be larger than the message limit.
- The `ws` `maxPayload` is set to twice the message limit, so oversized frames within that cap get 4413 rather than 1009.

## Compatibility policy

1. **Never renumbered or reused:** type numbers, subtypes, close codes and `error` codes. A removed type becomes reserved.
2. **Layouts are frozen within a version.** Any field change or new message type bumps `protocolVersion`. A new `error` code is the only exception.
3. **The server supports versions N and N − 1.** It speaks to each connection in that connection's version, and never sends a type that version doesn't define.
4. **Deploy order for a version bump:** `sync` (supporting N and N − 1) first, then `web` (sending N). Dropping N − 2 waits at least one release cycle.
5. **Every wire change** gets the `protocol-change` label, an update to this page, and fuzz coverage (AGENTS.md #6).

## Verification

- **#31:** a round-trip test for every message, and one for each decoder error kind.
- **#32:** the fuzz suite, `pnpm test:fuzz`. Random, truncated and mutated frames never throw.
- **`pnpm verify malformed-message`:** fuzzed frames get 4400, and the server survives (#102).
- **`pnpm verify viewer-rejected`:** a viewer's update or non-empty step 2 gets 4403, and the room is unchanged, deletions included (#103). Deletions don't show in a state vector, so it compares the whole state.
