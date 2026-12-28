# Lockstep design

> First version (M0). This describes the intended design. Sections marked _planned_ describe things not built yet. Each milestone updates this file as the design turns into code.

## Goals

1. Several people edit the same project at once, and every replica converges to the same state.
2. Editing keeps working offline, and edits merge cleanly on reconnect.
3. No acknowledged edit is ever lost, even if a server crashes.
4. The system scales across several sync servers, and we can measure and explain its behaviour.

## Components

```
 Browser                                   Servers
 ┌───────────────────────────┐
 │ editor (CodeMirror 6)     │
 │   ↕ y-codemirror binding  │
 │ Y.Doc per file + tree doc │
 │   ↕ y-indexeddb (offline) │
 │ sync-client ──────────────┼── WebSocket ──▶ sync (Node, ws) ×N ──▶ Postgres
 │   ↑ room token            │                    ↕ Redis pub/sub (M7)
 └───┼───────────────────────┘                    ↑ "access ended" notices
     └──── HTTPS ────────────────────────▶ web (Next.js) ──▶ Postgres
```

| Component | Responsibility | Runs on |
|---|---|---|
| `apps/web` | Auth (GitHub), projects, members, share links, room tokens, UI | Vercel |
| `apps/sync` | Rooms, sync protocol, per-message authorisation, persistence, fan-out | Fly.io, Johannesburg (long-lived processes) |
| `packages/protocol` | Message encoding, close codes, shared types | Both ends of the socket |
| `packages/sync-client` | Connection, auth, reconnection, offline, truthful status | Browser |
| `packages/editor` | CodeMirror + Yjs binding, cursors, presence, devtools | Browser |
| `packages/db` | Drizzle schema and migrations | web and sync |

## Document model

- One **Y.Doc per file** (a `Y.Text`), plus one **project Y.Doc** holding the file tree as a `Y.Map` of path to metadata.
- Why per file: a room only loads what someone has open, so memory per room stays bounded. The cost is that changes across several files aren't atomic. See [ADR 0005](docs/adr/0005-one-ydoc-per-file-plus-tree-doc.md).

## The life of a keystroke (_planned_, filled in as M2–M7 land)

1. CodeMirror applies the keystroke locally. The Yjs binding turns it into a Y.Text insert, and the local Y.Doc emits an update of a few bytes.
2. `y-indexeddb` persists the update, so it survives a reload even when offline.
3. `sync-client` sends it as a sync `update` message, or queues it while offline.
4. The sync server checks the connection's role (viewers are rejected), applies the update to the room's Y.Doc, broadcasts it to the room's other clients, publishes it to other instances through Redis, queues it for the batched Postgres write, and sends an `ack` with its state vector.
5. Other clients apply it, and the binding updates their editors.
6. The client shows "synced" once the `ack` covers all of its local updates.

## Wire protocol (_planned_, M3)

`y-protocols` sync (step 1, step 2, update) and awareness messages, plus our own control messages: `auth`, `auth-ok`, `ack`, `error`, `ping`/`pong`, `doc-meta`. Specified in [RFC 0001](docs/rfcs/0001-wire-protocol-v1.md); the reference is [docs/protocol.md](docs/protocol.md). One WebSocket per room ([ADR 0013](docs/adr/0013-one-websocket-per-room.md)), and an `ack` means the acknowledged state is durable ([ADR 0014](docs/adr/0014-ack-covers-durable-state.md)).

## Persistence

Each room appends its edits to a log in Postgres (`doc_updates`), batched about every 500 ms. The server sends an `ack` only after the batch commits, so "Synced" means stored. From time to time a checked snapshot (`doc_snapshots`) replaces the older updates, and loading a document means the latest snapshot plus every update after it ([ADR 0008](docs/adr/0008-update-log-persistence-with-snapshots.md)).

Only one server may write a document. Each load raises the document's epoch, and Postgres refuses writes that carry an older one ([ADR 0018](docs/adr/0018-check-a-writer-epoch-on-every-write.md)). If a server crashes before saving, clients still hold those edits and send them back when they reconnect. The full design, with measurements, is in [RFC 0002](docs/rfcs/0002-persistence.md).

## Security model (_planned_, M5)

- The browser gets a short-lived room token (EdDSA-signed, about 5 minutes) from `web` and sends it in the first WebSocket message, never in the URL.
- The sync server checks permissions at connect **and on every message**. Viewers can't send updates or a non-empty sync step 2.
- People sign in with GitHub, and are an owner, editor or viewer of each project.
- A token names the *grant* it came from. When access ends, `web` notifies the sync server, which closes the sockets (4403) and refuses older tokens with that grant. The sync server also checks Postgres every minute, and each socket re-authenticates hourly.
- Share-link secrets sit after the `#` of the URL and are stored hashed. Message contents are never logged.

The full design and the threat model are in [RFC 0003](docs/rfcs/0003-auth-and-access.md).

## Scaling (_planned_, M7)

Several sync instances serve the same room, fanning out updates through Redis pub/sub. A per-document writer lock prevents duplicate writes and racing compactions. Periodic state-vector exchange repairs any drift from pub/sub's at-most-once delivery. Room-affinity routing is the alternative to be weighed in an ADR.

## Failure modes (_planned_, filled in by M7)

| Failure | Expected behaviour |
|---|---|
| Client goes offline | Keeps editing locally; syncs the difference on reconnect |
| Sync instance crashes | Clients reconnect (with jitter) to another instance; unflushed updates come back from clients |
| Deploy | Instances drain: close with 1012, flush, exit; clients reconnect immediately |
| Redis unavailable | _To be designed in M7_ |
| Postgres unavailable | Instances stay ready ([ADR 0012](docs/adr/0012-readiness-ignores-shared-dependencies.md)); clients keep editing open documents and show "Saving" without `ack`s; documents that aren't open are refused with 1013. The buffer is bounded, and everything is saved on recovery ([RFC 0002](docs/rfcs/0002-persistence.md)) |

## Decisions

See [docs/adr/](docs/adr/).

- [0001 Monorepo with pnpm and Turborepo](docs/adr/0001-monorepo-with-pnpm-and-turborepo.md)
- [0002 Internal packages export TypeScript source](docs/adr/0002-internal-packages-as-typescript-source.md)
- [0003 Use Yjs as the CRDT](docs/adr/0003-use-yjs-as-the-crdt.md)
- [0004 Use CodeMirror 6 as the editor](docs/adr/0004-codemirror-6-over-monaco.md)
- [0005 One Y.Doc per file, plus a tree doc](docs/adr/0005-one-ydoc-per-file-plus-tree-doc.md)
- [0006 Room tokens in the first socket message](docs/adr/0006-room-token-auth-for-sockets.md) _(Proposed)_
- [0007 Redis pub/sub fan-out with a single writer](docs/adr/0007-redis-pubsub-fan-out-with-single-writer.md) _(Proposed)_
- [0008 Update log with snapshots](docs/adr/0008-update-log-persistence-with-snapshots.md)
- [0010 Hosting: Fly.io in Johannesburg, Vercel, Neon in Frankfurt](docs/adr/0010-hosting-fly-johannesburg.md)
- [0018 A writer epoch, checked on every write](docs/adr/0018-check-a-writer-epoch-on-every-write.md)
