# RFC 0002: Persistence

- **Status:** Accepted
- **Date:** 2026-12-26
- **Issue:** #58
- **Epic / milestone:** E6 / M4

## Summary

This RFC defines how the sync server stores documents in Postgres. Each room batches its updates and appends them to a log about every 500 ms. A snapshot replaces the log's older rows from time to time. The server sends an `ack` only after the write that contains the client's edits has committed ([ADR 0014](../adr/0014-ack-covers-durable-state.md)).

The main decisions:

1. **One statement per batch.** It checks that this server is still the document's writer, takes the next sequence number and appends the row.
2. **An `ack` never overtakes a delete.** Acks now arrive late, so the server must hold some back. Without that rule, today's client would show "synced" for a delete that isn't stored.
3. **Compaction inserts the snapshot, checks it, and only then deletes** the rows it replaces.
4. **When Postgres is down,** open rooms keep working in memory without acks, and rooms that aren't loaded are refused with 1013.
5. **Exactly one sync machine until M7.** The writer check is in place from the start, so M7 adds leases and doesn't redesign the writes.

Nothing changes on the wire.

## Motivation

Rooms live in memory today. A restart loses whatever no connected client holds, which #48 tests and M4 is meant to end. The milestone is done when documents survive a full restart of everything and the crash-before-flush test passes.

Two documents also disagree. [ADR 0008](../adr/0008-update-log-persistence-with-snapshots.md) (Proposed) lets an `ack` go out up to 500 ms before the write. ADR 0014 (Accepted, and newer) forbids it. **This RFC follows ADR 0014.** #68 should revise ADR 0008's durability section before accepting it.

## Goals and non-goals

**Goals:**
- An acknowledged edit is in Postgres, whatever crashes next.
- Loading a document costs a bounded amount of work, however long its history.
- Every failure has a defined behaviour: slow or missing Postgres, a crash at any point, or two servers that both think they own a document.

**Non-goals:**
- **Leases and several instances per room:** RFC 0004 (M7). This RFC only fixes the shape of the check they'll use.
- **Version history and restore** (`doc_versions`).
- **Projects and access control:** RFC 0003 (M5).
- **Backups:** Neon provides them; the tested restore is part of the production milestone.

## Design

### Schema

```sql
documents(
  id            uuid primary key,
  last_seq      bigint not null default 0,   -- the newest row in doc_updates
  writer_epoch  bigint not null default 0,   -- goes up each time a server takes over
  created_at    timestamptz not null default now()
)
doc_updates(
  doc_id uuid references documents on delete cascade,
  seq bigint, update bytea not null, created_at timestamptz not null default now(),
  primary key (doc_id, seq)
)
doc_snapshots(
  doc_id uuid references documents on delete cascade,
  upto_seq bigint, state bytea not null, created_at timestamptz not null default now(),
  primary key (doc_id, upto_seq)
)
```

Differences from BUILD_PROMPT §5.5:

- **`seq` counts per document,** instead of a shared `bigserial`. A shared sequence leaves gaps when an insert fails, so a missing row would look normal. A per-document count has no gaps, so a gap means lost data, and loading can check for it.
- **No `client_id` on updates.** One row merges edits from several clients.
- **`project_id` and `kind`** arrive with projects in M5, as an expand-only migration.

Updates stay in Yjs's v1 format, the same bytes as on the wire.

### Taking over a document

Loading a room makes this server the document's writer:

```sql
INSERT INTO documents (id, writer_epoch) VALUES ($1, 1)
ON CONFLICT (id) DO UPDATE SET writer_epoch = documents.writer_epoch + 1
RETURNING writer_epoch, last_seq;
```

Any server holding an older epoch can no longer write. This also creates the document on first use, which suits M4's anonymous rooms. **Changed in M5 (#72):** only `web` creates documents, so this is now a plain `UPDATE`, and loading an unknown one closes with 4404.

### Load path

1. Verify the token. Then claim the document, as above.
2. Read the latest snapshot and every update with `seq > upto_seq`.
3. **Check that nothing is missing:** the rows must run from `upto_seq + 1` to `last_seq`. If they don't, refuse the room (1013), log an error and count it. Serving a damaged document would let clients build on it.
4. Apply everything to a new Y.Doc in one transaction, then send `auth-ok` and start the handshake.

Claiming first matters. If the snapshot and the rows are read separately, another server's compaction could delete rows in between. After the claim, no other server can compact.

People who join while a room is loading share the same load. A load that takes over 5 s closes them with 1013, and they retry with backoff.

### Write path

Each room keeps the updates it hasn't stored yet. The first one starts a timer, and a flush runs after **500 ms**, or at once when the buffer passes **64 KiB**. An idle room does nothing.

A flush merges the buffer with `Y.mergeUpdates` and appends one row:

```sql
WITH d AS (
  UPDATE documents SET last_seq = last_seq + 1
  WHERE id = $1 AND writer_epoch = $2
  RETURNING id, last_seq
)
INSERT INTO doc_updates (doc_id, seq, update)
SELECT id, last_seq, $3 FROM d
RETURNING seq;
```

- **One statement, one round trip, one transaction.** Postgres is in Frankfurt and the server in Johannesburg, so each extra round trip is expensive.
- **No row returned** means this server is no longer the writer, or the document is gone. The room stops writing and closes its clients: 1012 if another server took over, 4404 if the document was deleted. Their unsaved edits were never acknowledged, so they send them again.
- **One flush at a time per room.** Updates that arrive meanwhile go into the next one.
- **Retrying is safe.** If the connection drops during the commit, the server can't know whether the row was stored. It writes it again. Yjs ignores duplicates.

**What goes into the buffer** is what the Y.Doc's `update` event emits, so duplicates cost nothing. There's one exception. An update that depends on something the server doesn't have produces no event: Yjs holds it back. In that case the server stores the bytes it received, so they survive a restart too.

### When to send an `ack`

Every non-empty update that reaches the room has a position: the batch it belongs to. For each connection, the room remembers the newest position it has sent. After a batch commits, each connection with edits in it gets one `ack`, holding the state vector **as it was when the batch was cut**.

Inserts are then exact: the state vector shows what's stored. Deletes aren't visible in a state vector, so the client uses a fence ([ADR 0017](../adr/0017-synced-covers-deletes-with-a-ping-fence.md)): it sends a ping, waits for the pong, and treats **the next `ack`** as covering the delete.

That was safe while acks were immediate. With batching, this can happen:

| Step | Server | Client |
|---|---|---|
| 1 | Batch 1 (an insert) is on its way to Postgres | |
| 2 | Receives a delete (batch 2), then the ping. Answers with a pong | Pong received: the next `ack` covers my delete |
| 3 | Batch 1 commits. Sends its `ack` | **Shows "synced"** |
| 4 | Crashes before batch 2 | The delete isn't stored |

I reproduced steps 1 to 3 with the current `SyncClient` and scripted server messages: after batch 1's `ack` it reported `synced` with 0 pending. That breaks the rule never to show "synced" without an `ack` that covers the edit.

**The rule: once a connection has pinged, it gets no `ack` until everything it sent before that ping is stored.** In the example, batch 1's `ack` is held back, and batch 2's covers both. `docs/protocol.md` already promises this ("the first `ack` after that `pong` covers the delete"), so the wire format and the client don't change.

- Pongs are never delayed. The client treats a late pong as a dead connection.
- The client has at most one fence in flight, so steady typing can't hold acks back forever.
- An empty update, such as the fence's own, is acknowledged once everything that connection sent earlier is stored. If it already is, that's at once.
- A non-empty update that adds nothing new waits for the current buffer. The edit it repeats might not be stored yet.

> **Added while building it (#60):** an editor's empty step 2 also waits for everything the room holds. A client that sends an edit, drops and reconnects before the flush finds that edit already in the server's step 1, so its step 2 is empty. Acknowledged at once, it would show "synced" for an edit that isn't stored. A viewer has no edits to lose, so its empty step 2 is acknowledged at once.

### Compaction

A room compacts after a flush when it has **1,000 rows or 1 MiB** since the last snapshot.

1. Encode the in-memory document and insert it as a snapshot with `upto_seq` set to the last stored row. The insert checks the epoch, like a flush. The document may already hold newer edits; that's harmless, because applying them again changes nothing.
2. **Read it back** and load it into an empty Y.Doc. Its state vector must cover the stored one.
3. Delete the updates up to `upto_seq` and any older snapshots, again checking the epoch.

A crash after step 1 leaves extra rows, which loading ignores and the next compaction removes. No crash can leave the document without either its rows or a committed snapshot.

ADR 0008 proposed one transaction for all of it. That's equally safe against crashes, but it deletes the only other copy before anyone has read the new one.

> **Changed while building it (#62):** step 2 now happens in two places. A state vector doesn't show deletions, and a crash between steps 1 and 2 would leave an unchecked snapshot that loading trusts.
>
> - **Before saving,** the server rebuilds the document from the encoded bytes and compares all of it: text, deletions, and edits Yjs is holding back.
> - **While deleting,** Postgres compares the stored snapshot's SHA-256 with what was sent, in the same statement as the delete. If they differ, nothing is deleted and the snapshot is removed. This also avoids sending the snapshot back over the network.

### Eviction and drain

- **Eviction (#63):** a room with no clients for **10 minutes** is flushed and freed. ADR 0010 asks for a generous delay, since reloading costs a trip to Frankfurt. Someone joining cancels it. A room that can't be flushed stays.
- **Drain (#64):** on SIGTERM, stop accepting connections, flush every room, send the acks, then close with 1012. All of it fits in the existing 4 s budget. Edits still unsaved when it runs out were never acknowledged, so clients bring them back. The log says how many rooms that was.

  > **Added while building #64:** each room is saved before its own clients are closed. Closed first, they could reconnect to another server, which would take the document over before this one had saved it. Clients in a room that is already saved don't wait for the others. If saving takes more than three quarters of the budget (3 s), the rest are closed with 1012 anyway, because a clean close makes them reconnect at once. Saving goes on until the budget ends.
  >
  > Measured on an Apple M4 with Postgres in Docker, one client and one unsaved edit per room, 3 runs each. The 160 ms is an assumed round trip to Frankfurt, added by a proxy; the real one is measured in M3.5.
  >
  > | Unsaved rooms | Drain, no added delay | Drain, 160 ms round trip |
  > |---|---|---|
  > | 1 | 1–2 ms | 164–168 ms |
  > | 50 | 7–10 ms | 839–843 ms |
  > | 200 | 20–26 ms | 3,339–3,365 ms |
  >
  > The store has 10 connections, so with that delay the time grows by about 160 ms for every 10 rooms. In the slowest case every room was saved, but 30 of the 200 clients were closed before their ack and would confirm on reconnecting. Much beyond 200 rooms with edits from the last half second, some wouldn't be saved in time. The M7 load test should check this.

### Postgres unavailable (#65)

Flushes retry with capped, jittered backoff. Meanwhile:

- **Connected clients keep editing together** and see "Saving". No acks are sent.
- **Rooms that aren't in memory can't load,** so they're refused with 1013. `docs/protocol.md` gains this second cause for the code.
- **The server stays ready** ([ADR 0012](../adr/0012-readiness-ignores-shared-dependencies.md)).
- **The buffer is bounded.** Past **1 MiB** in one room, the server drops the list and only remembers the last stored state. On recovery it writes one update with everything since then, taken from the document in memory. That needs no more memory than the document itself, which is already limited, and no new rooms can load.
- **On recovery,** each room writes one row and its clients get their acks. Attempts are spread out by the jitter.

> **Added while building #65:** a failed batch goes back in front of the edits that arrived since, so each retry sends everything unsaved as one update. That's what makes recovery one row, whether or not the buffer was dropped. Tested by stopping a real Postgres container: open rooms kept working, a new one was refused, and the whole outage was saved as one row.
>
> A client refused because its document couldn't load used to be counted as `slow-consumer`. It's now `room-unavailable`.

**One limitation:** a client that *reconnects* to an unsaved room during an outage can't finish its handshake, because that needs an `ack`. It receives other people's edits, but its own wait until Postgres is back. Nothing is lost.

### Exactly one machine until M7

Without Redis fan-out, two machines holding the same room would show people different documents. They'd also take the writer role from each other each time a client reconnected. So production runs one sync machine until M7, as ADR 0010 already plans for M3.5. During a deploy, the old machine refuses new connections while it drains, so rooms move over once.

In M7, a lease will decide *who* may claim. The epoch check on every write stays the same, and it's what stops a stalled former owner.

### Configuration

| Variable | Default |
|---|---|
| `SYNC_FLUSH_INTERVAL_MS` | 500 |
| `SYNC_FLUSH_MAX_BYTES` | 65,536 |
| `SYNC_MAX_UNSAVED_BYTES` | 1,048,576 per room |
| `SYNC_COMPACT_ROWS` / `SYNC_COMPACT_BYTES` | 1,000 / 1,048,576 |
| `SYNC_ROOM_IDLE_MS` | 600,000 |
| `SYNC_LOAD_TIMEOUT_MS` | 5,000 |

### Measurements behind the defaults

One run on an Apple M4 with Node 24.22.0 and Yjs 13.6.33. The document was typed by a script: 20,000 inserts, with a delete after every tenth, and five keystrokes per batch.

| What | Result |
|---|---|
| Rows, one per batch | 4,000 |
| Log size, unmerged and merged | 571,899 and 405,108 bytes |
| Snapshot of the result | 28,551 bytes |
| Applying 1,000 rows | 1.9 ms |
| Applying 4,000 rows | 9.1 ms |
| Encoding an 8.7 MB document (twice the size limit) | 43 ms |
| Loading that document | 137 ms |

So 1,000 rows are cheap to apply, and at two flushes a second they take over 8 minutes of non-stop typing to build up. These times leave out the network and Postgres. **They haven't been measured on the production machine,** which will be slower; #61 and #62 should record real figures. Encoding blocks every room on the server while it runs, so compaction handles one room at a time.

> **Added in #61:** loading from Postgres, on the same Apple M4 with Postgres in Docker, median of 21 loads. 1,000 rows (59,363 bytes): 1.6 ms to claim and read, 1.4 ms to rebuild. 4,000 rows (240,191 bytes): 3.8 ms and 5.8 ms. In production, add two round trips to Frankfurt. That still has to be measured there.

> **Added in #62:** compacting 1,000 rows, same setup, median of 7 runs.
>
> | Document | Snapshot | Encode | Rebuild and compare | Save | Delete |
> |---|---|---|---|---|---|
> | Typed text (79,622 bytes of updates) | 67,700 bytes | 1.7 ms | 3.9 ms | 3.0 ms | 1.5 ms |
> | Near the 4 MiB limit (3,742,877 bytes) | 3,829,849 bytes | 24.8 ms | 4.5 ms | 27.5 ms | 5.0 ms |
>
> Only the encoding and the comparison block other rooms.

## Alternatives considered

### Send the `ack` before the write

It would show "synced" sooner. It's ADR 0008's original proposal, rejected by ADR 0014: a crash could lose an acknowledged edit if its author had already cleared their browser.

### Delay the pong instead of the `ack`

This also fixes the delete problem. But the client uses pongs to detect a dead connection, so a 10-second Postgres outage would disconnect everyone.

### A Postgres advisory lock for the writer

It needs one database connection held open per document, and it doesn't work through a transaction-mode connection pooler. A server that stalls and loses its lock could still write afterwards. The epoch check refuses that write.

### A write-ahead log on local disk

Acks would be fast, and Postgres could be down for longer. But a lost machine takes its disk with it, so "acknowledged" would mean "stored on one machine". It also adds a second storage system to recover from.

### Store the whole document on every flush

It's the simplest to load. But a 1 MB document would write 1 MB twice a second while someone types.

## Failure modes and operability

| Failure | Users see | Recovery |
|---|---|---|
| Crash before a flush | "Offline", then "Saving", then "Synced" | Clients send back what wasn't acknowledged (#66) |
| Crash during compaction | Nothing | Extra rows are ignored, then removed |
| Postgres slow or down | "Saving" for longer; other rooms can't open | Retries, then one write per room |
| Another server took over | A short reconnect | The old server's write is refused and its clients move |
| A row is missing | The room won't open | Alert; restore the document from a backup |
| Commit outcome unknown | Nothing | Written again; duplicates are ignored |

> **Tested in #66** with the real browser client, a real server process and Postgres. A server killed before saving anything loses nothing: the clients still connected bring back every edit, including those of someone who left before the crash. Over repeated crashes at random moments, everything a client had shown as "synced" was in Postgres.
>
> These tests keep the browser open. If it's closed before "synced", the edit is still in that browser's IndexedDB (#46) and goes to the server when the document is next opened there. Until then, only that browser has it, unless someone else had received it.

**Metrics (#67):** flush duration and failures, unsaved bytes, age of the oldest unsaved edit, rows per load, load duration, compaction duration, refused loads by reason, lost-writer count.

> **Built in #67**, and listed in the [runbook](../runbook.md#read-sync-server-metrics--implemented-41). Durations are histograms and cover successful operations only: during an outage, writes that fail at once or time out would hide how fast Postgres is when it works. Failed writes and loads have their own counters. Unsaved bytes count edits as they arrived, so they keep growing after a room drops its buffer.

**Alerts:** the oldest unsaved edit is over 10 s old; any missing row; any lost writer outside a deploy.

> The alert rules come in M7. The first should use 15 s, as the runbook does: retries are up to 10 s apart (#65), so 10 s would fire on a short blip.

## Security and privacy

- Logs carry document IDs, sequence numbers and sizes, never contents.
- The server connects as a role that can only read and write these tables. Migrations use a separate role.
- Deleting a document removes its updates and snapshots through the foreign keys. A room still open can't bring it back, because its next write finds no document.
- **Anonymous rooms become permanent storage.** Until M5, anyone who can get an anonymous token can create rows. Those tokens are off by default and must stay off in production while persistence is on, until #149 removes them.

## Testing and verification

| Claim | Test | Issue |
|---|---|---|
| Stored within the interval, one row per batch | Integration, real Postgres | #60 |
| **No early "synced" for a delete** | Hold batch 1's commit, send a delete and a ping, release it: no `ack` until batch 2 commits. Must fail with the rule removed | #60 |
| A server that lost the document can't write | Two servers, one document | #60 |
| Loading gives the same state; a missing row is refused | Property test over random edits, and a deleted row | #61 |
| Compaction changes nothing; a crash at any step loses nothing | Kill the process after each step, then load | #62 |
| Eviction and drain lose nothing acknowledged | Real process, SIGTERM | #63, #64 |
| Postgres down: open rooms work, others get 1013, all saved afterwards | Stop and start the container | #65 |
| A crash before a flush loses nothing | SIGKILL, extending #48's test to a server with storage | #66 |

## Rollout and compatibility

- The tables are new, so the first migration only adds.
- There are no stored documents to migrate. Rooms open during the deploy are filled by their clients, as #48 tests.
- **Rollback:** the previous version ignores the tables and keeps rooms in memory. Edits made meanwhile stay in the clients' browsers and merge back after the next deploy.

## Open questions

1. **Is up to about half a second of "Saving" acceptable?** ADR 0014 accepted it. A shorter interval means more rows and more writes to Neon.
2. **Should a client be able to send edits before its handshake's `ack`?** That would remove the outage limitation above, but it changes the sync client. Proposal: leave it for now, and revisit it with #65's test results.

   > **From #65:** the limitation is as described. During an outage, a client joining an open room gets the whole document but no `ack`, and it's confirmed within one retry (10 s at most) of Postgres coming back. Nothing was lost, so the sync client stays as it is.
3. **Is 10 minutes the right idle delay for a 512 MB machine?** It depends on how much memory a room uses, which #63 should measure.

   > **Measured in #63** (Apple M4, Node 24.22.0, documents typed by a script, then loaded):
   >
   > | Document | Encoded | JS memory per open room |
   > |---|---|---|
   > | Empty | 2 bytes | 4.9 KiB |
   > | 2,000 keystrokes | 9,009 bytes | 114.5 KiB |
   > | 20,000 keystrokes | 92,428 bytes | 987.0 KiB |
   >
   > Eviction gives all of it back: 300 of the largest took JS memory from 19.2 to 308.4 MiB, and it returned to 19.2. The process keeps that memory for reuse, so its size as the system sees it (RSS) didn't drop.
   >
   > So 10 minutes is fine while few documents are open, but about 300 large ones opened within 10 minutes would use most of a 512 MB machine. The M7 load test should settle the delay and the machine size.

## Decisions to record

- **ADR 0008,** revised and accepted (#68): log plus snapshots, `ack` after the write, and compaction that checks before it deletes.
- **A new ADR** for the writer epoch checked on every write. ADR 0007 (M7) builds on it.

> **Both recorded in #68:** [ADR 0008](../adr/0008-update-log-persistence-with-snapshots.md) and [ADR 0018](../adr/0018-check-a-writer-epoch-on-every-write.md).
