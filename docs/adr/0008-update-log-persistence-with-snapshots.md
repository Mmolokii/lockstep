# 0008. Persist documents as an append-only update log with periodic snapshots

- **Status:** Accepted. Proposed on 2026-11-26; revised to match [RFC 0002](../rfcs/0002-persistence.md) and what was built in #59–#67, then accepted (#68).
- **Date:** 2026-12-27
- **Milestone:** M4

## Context

Yjs produces a stream of small binary updates, often a few bytes per keystroke. We must store documents durably and load them quickly, and no acknowledged edit may be lost. Writes are frequent and tiny; a load happens once, when a room opens. Postgres is in Frankfurt and the sync server in Johannesburg ([ADR 0010](0010-hosting-fly-johannesburg.md)), so every round trip is expensive.

## Options considered

### Save the full document state on every change

- **Pros:** loading is a single read.
- **Cons:** the cost of a write grows with the document. Typing in a 1 MB document would write 1 MB for every keystroke, or twice a second with batching.

### Append-only update log only

- **Pros:** cheap appends that preserve every change.
- **Cons:** load time grows forever, because loading replays every update since creation.

### Update log plus periodic snapshots

Append updates to `doc_updates`. Once enough have built up, store the whole document in `doc_snapshots` and delete the updates it covers.

- **Pros:** cheap writes, and a bounded load: one snapshot plus the updates after it.
- **Cons:** compaction is the only code that deletes stored edits, so a mistake in it loses data.

## Decision

**Update log plus snapshots, with writes batched per room, and an `ack` only after the write commits.**

- **Write:** a room's updates are merged and appended as one row, in one transaction, 500 ms after the first unsaved one, or at once past 64 KiB. Rows are numbered per document without gaps.
- **Acknowledge:** the server sends `ack` only once the batch holding the client's edits is in Postgres, as [ADR 0014](0014-ack-covers-durable-state.md) requires.
- **Load:** the latest snapshot plus every update after it. If a number is missing or an update can't be read, the document isn't opened.
- **Compact:** after 1,000 updates or 1 MiB. Encode the document, rebuild it from those bytes and compare. Store the snapshot and commit. Only then delete the updates it covers, and only if the stored snapshot has the same checksum.
- **One writer:** only the document's current writer may append or compact ([ADR 0018](0018-check-a-writer-epoch-on-every-write.md)).

### What changed from the proposal

- **Acknowledging before the write** was the original durability trade-off: an `ack` could go out up to 500 ms before its edit was in Postgres, relying on browsers to send the edit back after a crash. ADR 0014 rejected it. If the author had closed the tab and cleared their browser, an acknowledged edit was gone.
- **Compacting in one transaction** is just as safe against crashes. But it deletes the only other copy before anything has checked the new one.

### The durability trade-off now

- **"Synced" takes longer:** up to the flush interval plus the write.
- **An edit that isn't acknowledged yet can still be lost,** but only if the server crashes before saving it and no browser that has it comes back. The author's browser keeps its copy in IndexedDB and sends it the next time the document is opened there. Until the `ack`, the author sees "Saving", not "Synced".
- **An acknowledged edit is as safe as Postgres.** Losing the database itself is a matter for backups, which are part of M8.

## Consequences

- "No acknowledged edit is lost" doesn't depend on browsers. The evidence so far, all against real Postgres: killing the server at five points during a compaction (#62), stopping it while people type (#64), stopping Postgres (#65), and killing the server before it saves (#66). The M7 chaos test must repeat this with several servers.
- While Postgres is down, `ack`s stop. Open documents keep working, unsaved edits are bounded in memory, and other documents can't be opened (#65).
- A damaged document is refused, not repaired. Someone has to restore it from a backup.
- Encoding and checking a snapshot blocks every room on that server, so rooms take turns. Near the 4 MiB document limit that was about 30 ms on an Apple M4; production hasn't been measured.
- Compacted updates are gone, so the log isn't a version history. Version history (M6b) needs its own storage.
- The flush interval and both compaction thresholds are configuration, and #67's metrics show what they cost.
- **How we'd know this was wrong:** `load_rows` often above 1,000 (compaction can't keep up), compactions showing up as event-loop lag, or users finding the wait for "Synced" confusing. For the last one, shorten the interval before weakening the `ack`.
