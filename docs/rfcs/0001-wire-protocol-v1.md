# RFC 0001: Wire protocol v1

- **Status:** Accepted
- **Date:** 2026-11-29
- **Issue:** #30
- **Epic / milestone:** E2 / M3

## Summary

This RFC defines every message, field, limit and close code that `apps/sync` and `sync-client` exchange in protocol version 1. It also sets the rules for changing the protocol later.

The format is based on `y-protocols`: sync and awareness keep their message numbers, so standard Yjs encoders handle them. Lockstep adds its own control messages for authentication, acknowledgements, heartbeats and document metadata.

The draft in `docs/protocol.md` left five questions open. This RFC answers each of them:

1. **Sockets:** one WebSocket per room.
2. **Version:** the client states its protocol version in `auth`.
3. **Decoding:** strict. A frame holds exactly one message, and trailing bytes are an error.
4. **What `ack` promises:** the server holds the acknowledged state at its current durability level. In M3 that means in memory; from M4 it means written to Postgres.
5. **Default limits:** the values in the Limits section below.

Once this RFC is accepted, `docs/protocol.md` becomes the reference specification. Implementation is tracked in #31 (encode/decode) and #32 (fuzz suite).

## Motivation

The protocol is the contract between two things that deploy independently: `web` on Vercel and `sync` on Fly. That makes it the hardest part of the system to change later.

Two rules in the spec depend on this protocol being exact:

- **"Synced" must be true** (BUILD_PROMPT §0.1). A client may show "synced" only when a server `ack` covers every local update. That only works if `ack` means one precise, testable thing.
- **The server never trusts the client** (§0.3, AGENTS.md #3). Authorisation runs on every message, so the server must be able to classify every byte it receives. Anything it can't classify must be rejected before it reaches a Y.Doc.

Settling the format on paper, before #31–#33 write any code, is cheaper than migrating it after the first deploy (M3.5).

## Goals and non-goals

**Goals:**
- Every message type, field, encoding and limit is defined, including what happens when each one is violated.
- A decoder that never throws. Any input yields either a message or a typed error, which is what makes the fuzz suite (#32) possible.
- `ack` semantics strong enough for the M7 chaos test, which checks that no acknowledged edit is ever lost.
- A compatibility policy that lets `sync` and `web` deploy in either order without breaking open sessions.

**Non-goals:**
- **Token format and claims.** These belong to RFC 0003 (M5) and ADR 0006. To this protocol the token is an opaque string.
- **Cross-instance messages** (Redis pub/sub, state-vector reconciliation). These belong to RFC 0004 (M7); they never travel to clients.
- **Several rooms on one socket.** Rejected for v1; see Alternatives.
- **Compression.** Yjs updates are already compact. Revisit with measurements if bandwidth ever matters.

## Design

### Transport

- **One WebSocket per room.** A room is one Y.Doc: a file, or a project's tree document ([ADR 0005](../adr/0005-one-ydoc-per-file-plus-tree-doc.md)). The decision is recorded in [ADR 0013](../adr/0013-one-websocket-per-room.md).
- **URL:** `wss://<sync-host>/rooms/<docId>`. `docId` is a lowercase UUID.
  - Any other path segment is accepted at the upgrade and then closed with 4404, so the client gets a reason. A refused upgrade only reaches the browser as an unexplained 1006.
  - Whether the room actually exists is checked only after `auth` succeeds, so unauthenticated clients can't probe for room IDs.
- **The URL never carries a token or any other credential** (AGENTS.md #2).
- **Binary frames only.** A text frame closes the connection with 4400.
- **One frame holds exactly one message.** Bytes left over after the message is decoded make the frame malformed (4400).

### Encoding

All messages use [`lib0`](https://github.com/dmonad/lib0) encoding, the same encoding Yjs uses:

```
message := varUint(type) payload
```

| Notation | Meaning | Decoder rule |
|---|---|---|
| `varUint` | Unsigned LEB128 integer | At most 2^53 − 1, in its shortest form. Each field below has a tighter range. |
| `varUint8Array` | `varUint(length)`, then that many bytes | The length must fit in the rest of the frame. |
| `varString` | UTF-8 bytes encoded as a `varUint8Array` | Must be valid UTF-8, with a per-field byte limit. |

The decoder in `@lockstep/protocol` returns `{ ok: true, message }` or `{ ok: false, error }`, and never throws. `error.kind` is one of:

| `error.kind` | Meaning |
|---|---|
| `truncated` | The frame ends before the message does |
| `unknown-type` | The message type number isn't defined |
| `unknown-subtype` | The sync subtype number isn't defined |
| `out-of-range` | An integer field is outside its allowed range |
| `too-long` | A string or byte field exceeds its limit |
| `invalid-utf8` | A string field isn't valid UTF-8 |
| `trailing-bytes` | Bytes remain after a complete message |
| `unsupported-version` | An `auth` with a `protocolVersion` this decoder doesn't speak; the rest of the frame isn't read |

The server answers `unsupported-version` with close 4426 and every other kind with close 4400. (`unsupported-version` and the shortest-form rule were added while implementing #31.)

### Message types

| Type | Name | Direction | Payload |
|---:|---|---|---|
| 0 | `sync` | both | `varUint(subtype)` followed by the subtype's payload (see the next table) |
| 1 | `awareness` | both | `varUint8Array(update)`, encoded as in `y-protocols/awareness` |
| 2 | `auth` | client → server | `varUint(protocolVersion)` `varString(token)` `varString(traceId)` |
| 3 | `auth-ok` | server → client | `varUint(protocolVersion)` `varUint(role)` |
| 4 | `ack` | server → client | `varUint8Array(stateVector)` |
| 5 | `error` | server → client | `varUint(code)` `varString(detail)` |
| 6 | `ping` | client → server | `varUint(nonce)` |
| 7 | `pong` | server → client | `varUint(nonce)` |
| 8 | `doc-meta` | server → client | `varUint(docBytes)` `varUint(maxDocBytes)` |

The server closes with 4400 if it receives a message type meant only for clients (3, 4, 5, 7 or 8).

#### `sync` subtypes (type 0)

These match `y-protocols/sync`.

| Subtype | Name | Payload |
|---:|---|---|
| 0 | step 1 | `varUint8Array(stateVector)`: "this is what I have" |
| 1 | step 2 | `varUint8Array(update)`: what the other side was missing |
| 2 | update | `varUint8Array(update)`: a new incremental edit |

The protocol layer treats update and state-vector bytes as opaque. Before applying an update, the server decodes it in full (`Y.decodeUpdate`), and a failure closes the connection with 4400. Decoding first means a malformed update is rejected before any of it touches the room. `Y.applyUpdate` on bad input could otherwise leave the document partly changed.

#### Field rules

| Field | Rule | Violation |
|---|---|---|
| `protocolVersion` | 1 in this RFC | Outside what the server supports → close 4426 (see Versioning) |
| `token` | 1 to 4,096 bytes | 4400 if empty or too long; 4401 if invalid |
| `traceId` | 0 to 64 bytes from `[A-Za-z0-9-]`. Empty means none. | 4400 |
| `role` | 0 = viewer, 1 = editor | The client treats any other value as malformed |
| `stateVector` | Up to the maximum message size | 4413 if the frame is too large |
| `code` (in `error`) | See the `error` codes table | The client ignores codes it doesn't know |
| `detail` (in `error`) | 0 to 256 bytes. Never includes document contents (AGENTS.md #1). | — |
| `nonce` | 0 to 2^32 − 1 | 4400 |
| `docBytes`, `maxDocBytes` | 0 to 2^53 − 1 | — |

**Why `role` is a number and not a string:** a closed set of numbers leaves nothing to normalise, such as case or whitespace, and no partial matches. The draft used strings.

**Why `traceId` exists:** it lets a client's error report be matched to server log lines (M7 OpenTelemetry). The client generates it randomly, it isn't secret, and it identifies the connection, not the user.

#### `error` codes (type 5)

`error` reports a problem that doesn't end the connection. Anything fatal is a close code instead.

| Code | Name | Sent when |
|---:|---|---|
| 1 | `awareness-rejected` | An awareness update was dropped because it was malformed, had more than one entry, or named a client ID other than the one bound to this connection |

New codes may be added within v1 because clients ignore codes they don't recognise. This is the only place where v1 allows an addition without a new version (see Versioning).

#### `doc-meta` (type 8)

`doc-meta` tells the client how large the document is compared with its limit, so the UI can warn before an edit is refused. The server sends it:

- once after the handshake
- after that, whenever `docBytes` has changed by at least 5% of `maxDocBytes` since the last one sent

The spec described `doc-meta` as "size, version". This RFC drops "version": no monotonic document version exists before persistence, the M4 snapshot IDs serve history, and the protocol version is already in `auth-ok`. Adding `maxDocBytes` means the client doesn't need to know the server's configuration.

### Connection lifecycle

```
client                                         server
  │── upgrade /rooms/<docId> (no credentials) ──▶│  socket open, unauthenticated
  │── auth(v, token, traceId) ──────────────────▶│  must arrive within 5 s, else 4401
  │                                               │  checks version, token, room, role
  │◀───────────────────────── auth-ok(v, role) ───│
  │◀──────────────── sync step 1 (server SV) ─────│
  │── sync step 1 (client SV) ──────────────────▶│
  │◀──────────────── sync step 2 (client lacks) ──│  client catches up
  │◀──────────────── doc-meta ────────────────────│
  │── sync step 2 (server lacks) ───────────────▶│  always sent, even if empty
  │◀──────────────────────────────── ack(SV) ─────│  first ack: the client may show "synced"
  │◀══ update / awareness / ping·pong / ack ═════▶│  steady state
```

**Handshake rules:**
- The server rejects anything before `auth-ok` other than a single `auth` with 4401. A second `auth` at any point is rejected with 4400.
- The server sends its step 1 immediately after `auth-ok`. The client sends its own step 1 once it receives `auth-ok`.
- The client always replies to the server's step 1 with a step 2, even when it has nothing to send. An empty Yjs update encodes as 2 bytes: zero structs and an empty delete set. The server acknowledges this step 2, so the first `ack` marks the end of the handshake.
- The steady state begins when the client receives that first `ack`. Until then the client may still send updates; they're buffered and acknowledged like any others.

**After the handshake:**
- Both sides send `update` messages for new edits.
- The server sends each applied update to every other connection in the room.
- The server never sends a client's own update back to it.

### `ack` semantics

> An `ack` carries a state vector *S*. It promises that the room's state, at the server's current durability level, includes every update *S* covers, and that *S* covers everything this connection has sent before the `ack`.

| Milestone | Durability level |
|---|---|
| M3 | Applied to the room's in-memory Y.Doc |
| M4 onward | Written to Postgres by the batched flush |

The message stays the same between M3 and M4; only the promise gets stronger. That's why the `ack` arrives after the write, not when the update reaches the server: an edit acknowledged before its write could be lost in a crash, which the M7 chaos test forbids. The cost is that "synced" lags by up to one flush interval (about 500 ms). The [feature map](../feature-map.md) already treats that lag as normal "Saving". Recorded in [ADR 0014](../adr/0014-ack-covers-durable-state.md).

**Client rule:** the client is synced when, for every client ID *c* in its local state vector, *S*[*c*] ≥ local[*c*].

> **Amended by [ADR 0017](../adr/0017-synced-covers-deletes-with-a-ping-fence.md)** (#42): this rule misses deletes, which don't advance the state vector, and holds back "synced" after a peer's update. The client counts its own updates instead, and fences deletes with a ping. See [docs/protocol.md](../protocol.md#ack).

The client compares its whole state vector, not just its own client ID, on purpose. Updates loaded from IndexedDB were written under earlier sessions' client IDs, and the comparison covers them too. The pending count shown in the UI is the number of client IDs where *S* falls short.

**Server rules:**
- The server sends an `ack` once its durable state covers everything the connection has sent since the last `ack`.
- It may cover several updates with one `ack`. The client must not assume one `ack` per update.
- Updates the room already had (duplicates) are acknowledged too.
- The server sends no `ack` to a connection that has sent nothing since its last one.
- Viewers receive an `ack` for their empty step 2, so a viewer with nothing pending reaches "synced".

**Size:** a state vector costs a few bytes for each client ID that has ever edited the document. That's small for v1's scale target (tens of collaborators per document). If it grows, RFC 0004 can introduce a delta `ack`.

### Awareness

- Each connection may own one awareness client ID. The first valid awareness update binds it.
- Every awareness update must contain exactly one entry, for the bound client ID. Anything else is dropped and answered with `error(awareness-rejected)`.
- A bad awareness update doesn't close the connection. Presence is cosmetic, and closing the socket would cost the user their edits' sync path over a cursor.
- When the connection closes, the server sends the room an awareness update that removes the bound client ID (#34).
- Awareness is never persisted.

### Heartbeats

- **Client:** sends `ping` every 20 s. If no `pong` with the matching nonce arrives within 10 s, the connection counts as dead: the client closes it and reconnects (#44). Browsers can't send WebSocket protocol pings or see them, which is why the client heartbeat is an application message.
- **Server:** detects dead connections with WebSocket protocol pings every 30 s (#37). Browsers answer these automatically.

### Authorisation (checked on every message)

| Message | Editor | Viewer |
|---|---|---|
| sync step 1 | allowed | allowed |
| sync step 2, empty update | allowed | allowed |
| sync step 2 with content | allowed | **close 4403**, nothing applied |
| sync update | allowed | **close 4403**, nothing applied |
| awareness | allowed, bound client ID only | allowed, bound client ID only |
| ping | allowed | allowed |
| `auth` after `auth-ok` | close 4400 | close 4400 |
| anything except `auth` before `auth-ok` | close 4401 | close 4401 |
| a server-only type (3, 4, 5, 7, 8) | close 4400 | close 4400 |

"Empty" means the update decodes to zero structs and an empty delete set. The check uses the decoded update, never a byte count.

When access is revoked, the affected sockets are closed with 4403 immediately (§0.4; mechanism in RFC 0003).

### Close codes

These codes are stable and must never be renumbered. They're defined in `packages/protocol/src/close-codes.ts`. **4426 is new in this RFC.**

| Code | Name | When | Client behaviour |
|---:|---|---|---|
| 1000 | Normal | Normal close | Don't reconnect |
| 1009 | (`ws` library) | A frame beyond the transport's hard cap (see Limits) | Treat as 4413 |
| 1012 | ServiceRestart | The server is draining for a deploy or shutdown | Reconnect at once, with jitter |
| 1013 | TryAgainLater | Slow consumer: the server's send buffer for this socket passed its limit | Reconnect with backoff; the handshake resyncs |
| 4400 | MalformedMessage | A decode error, text frame, server-only type, second `auth`, or bad update bytes | Don't reconnect; report a bug |
| 4401 | InvalidToken | Missing, expired or invalid token, auth timeout, or a message before `auth-ok` | Refresh the token, then reconnect |
| 4403 | Forbidden | Wrong room for the token, a viewer edit, or revoked access | Don't reconnect; show "access removed" |
| 4404 | RoomNotFound | A malformed `docId`, or no such room (checked after `auth`) | Don't reconnect |
| 4413 | TooLarge | A message or the document exceeds its limit | Don't reconnect; show an error |
| **4426** | **UnsupportedVersion** | The server doesn't support the client's `protocolVersion` | **Don't reconnect; show "a new version is available, reload"** |
| 4429 | RateLimited | The client exceeded its rate limit | Reconnect with longer backoff |

**Fatal violations close the socket; they're never answered with `error`.** A peer that broke the contract has a bug, and a clean close with a reason is easier to diagnose than a session that carries on in an unknown state.

### Limits

These defaults are design choices, not measurements. Each is configurable, and the load test (M7) will check them against measured traffic. Enforcement and its tests are #35 and #36.

| Limit | Variable | Default | Exceeded → |
|---|---|---|---|
| Maximum message size | `SYNC_MAX_MESSAGE_BYTES` | 4 MiB | 4413 |
| Maximum document size (encoded state) | `SYNC_MAX_DOC_BYTES` | 4 MiB | 4413; the update isn't applied |
| Inbound message rate (token bucket) | `SYNC_RATE_PER_SEC`, `SYNC_RATE_BURST` | 60/s, burst 300 | 4429 |
| Auth deadline | `SYNC_AUTH_TIMEOUT_MS` | 5,000 ms | 4401 |
| Slow consumer (`bufferedAmount`) | `SYNC_MAX_BUFFERED_BYTES` | 8 MiB | Close 1013 (try again later); the client resyncs on reconnect |

**Why the limits relate to each other:**
- **The message limit must be at least the document limit.** Otherwise a legal document couldn't be sent in one step 2. That would strand an offline client's edits: its reconnect would hit 4413 every time, and 4413 means "don't reconnect".
- **The buffer limit is larger than the message limit,** so sending one legal step 2 never counts as a slow consumer.
- **Rate:** typing produces roughly one update and one awareness message per keystroke. 60/s leaves headroom for fast typists; a paste is a single message.
- **The transport's hard cap is set to twice `SYNC_MAX_MESSAGE_BYTES`.** The `ws` library closes frames above its `maxPayload` with 1009 before the application sees them. With the cap at double, oversized frames up to that size still reach the server's own check and get the documented 4413, and anything beyond it gets 1009, which clients treat the same way.

## Alternatives considered

### Several rooms on one socket

Every message would carry a room ID, and the client would keep one connection for all its open files.

- **Pros:** fewer connections; one handshake and one heartbeat.
- **Cons:**
  - Close codes stop working. Today 4403 means "you lost access to this room"; on a shared socket it could mean losing every room at once.
  - Authorisation becomes per message *and* per room, with a separate token for each room inside one connection.
  - Rate limits and backpressure have to be split by room.
  - Every message grows by a room ID, and the fuzz surface grows with it.
- **Why not:** a typical session opens the tree document plus a handful of files, a few sockets in total. That's well within what browsers and the server handle. Revisit if measurements ever say otherwise; it would be a v2 protocol.

### Negotiate the version through `Sec-WebSocket-Protocol`

- **Pros:** the standard mechanism, settled during the upgrade.
- **Cons:** when the server rejects the subprotocol, the browser sees a failed connection (1006) with no reason, so the client can't tell "reload for the new version" apart from "network down".
- **Why not:** a version field in `auth` plus close 4426 gives the client a reason it can act on.

### Tolerant decoding: ignore unknown types and trailing bytes

- **Pros:** fields can be appended and message types added without a version bump.
- **Cons:** the server would accept input it can't classify, which works against per-message authorisation, and every decode path would need a "skip" branch for the fuzz suite to cover.
- **Why not:** strict decoding plus version bumps keeps the decoder small and its behaviour total. The `error` code table is the one place v1 is deliberately tolerant, because a code the client doesn't know is harmless to ignore.

### Acknowledge on receipt, not after the write

- **Pros:** "synced" appears about 500 ms sooner.
- **Cons:** an edit acknowledged before its write is lost if the server crashes before flushing and the client's IndexedDB is gone. The M7 chaos test forbids exactly that loss.
- **Why not:** see [ADR 0014](../adr/0014-ack-covers-durable-state.md).

## Failure modes and operability

| Failure | Detection | What the user sees | Recovery |
|---|---|---|---|
| Malformed frame (a client bug, or an attack) | `sync_rejects_total{reason}` (#41); a log line with the error kind and size, never contents | Error status; no reconnect loop | Fix the bug; the fuzz suite (#32) guards the decoder |
| Server restarts (deploy) | 1012 closes | "Reconnecting…", then "synced" | Jittered reconnect; step 1 / step 2 resends anything the server lacks |
| Server crashes before a flush (M4+) | Missing `ack`s; the client keeps showing "Saving" | "Saving", then "synced" after reconnect | Clients still hold the state and resend it in the handshake |
| Version skew after a deploy | 4426 count | "A new version is available, reload" | Reload; prevented by the policy under Rollout and compatibility |
| Half-open TCP connection | A missed `pong` (client); a missed protocol pong (server) | Brief "Reconnecting…" | Reconnect and resync |
| Slow consumer | 1013 count; `bufferedAmount` | Reconnects | Resyncs; server memory stays bounded |

## Security and privacy

- **Trust boundary:** every byte from a client is untrusted until it has been decoded, authorised against the server-held role, and, for updates, decoded as a Yjs update. Each step happens before anything touches the room.
- **No secrets in URLs.** The token travels only in `auth`.
- **Unauthenticated sockets are capped** by the 5 s deadline. Nothing about a room, not even whether it exists, is revealed before `auth-ok`.
- **No contents in logs or in `error.detail`.** Logs record message type, size and connection ID only (#40 adds a test).
- **Awareness spoofing** (claiming another user's client ID) is refused by binding each connection to one client ID.
- **Abuse:** size limits, the rate limit and backpressure bound what one connection can cost. Strict decoding bounds parser work to a single pass over the frame.

## Testing and verification

- **#31:** a round-trip test for every message and subtype, plus a test for every decoder error kind; 90% coverage, the protocol package's tier.
- **#32:** fuzz suite. Random bytes, truncated valid frames, mutated valid frames and oversized length prefixes always yield `{ ok: false, error }` and never throw. Thousands of runs in CI, deep runs through `FUZZ_RUNS`.
- **#33:** integration tests against a real server. Two clients converge, a late joiner receives the full state, and the `ack` state vector covers what was sent.
- **#102** (`verify malformed-message`) and **#103** (`verify viewer-rejected`): the server end of the same rules, over real sockets.
- **#35, #36:** a test for each limit and each close code.

## Rollout and compatibility

Protocol v1 has never been deployed, so nothing needs migrating. From the first deploy (M3.5) on, these rules apply:

1. **Message type numbers, sync subtypes, close codes and `error` codes are never renumbered or reused.** A removed message type becomes reserved.
2. **Within a protocol version, every layout is frozen.** Changing a field, adding a field, or adding a message type that the other side must handle all bump `protocolVersion`. The only exception is a new `error` code, which clients ignore if they don't recognise it.
3. **The server supports the current version N and the previous version N − 1.** It speaks to each connection in the version that connection declared, and never sends a message type that version doesn't define.
4. **Deploy order for a version bump:**
   1. Deploy `sync` supporting N and N − 1.
   2. Deploy `web` sending N.
   3. After at least one more release cycle, a later `sync` deploy may drop N − 2.

   Tabs left open from before the bump keep working, because they still speak N − 1.
5. **Every change to bytes on the wire** carries the `protocol-change` label, updates `docs/protocol.md`, and adds fuzz coverage for the new message (AGENTS.md #6).

## Open questions

None that block #31–#33. The token format is deferred to RFC 0003 by design. M3 uses a pluggable verifier, and its tests sign real tokens (#33 picks the format and records why).

## Decisions to record

- [ADR 0013](../adr/0013-one-websocket-per-room.md): one WebSocket per room. This answers the open question in ADR 0005.
- [ADR 0014](../adr/0014-ack-covers-durable-state.md): `ack` covers durable state.
