# 0016. Every path that can reorder Yjs updates ends with a state-vector exchange

- **Status:** Accepted
- **Date:** 2026-11-29
- **Milestone:** M3
- **Issue:** #131

## Context

[ADR 0003](0003-use-yjs-as-the-crdt.md) chose Yjs, and `crdt-lab` runs a convergence property against it in CI: random sessions with out-of-order and duplicated delivery, and every replica must end with the same text.

On 2026-11-29 CI's deep run (10,000 sessions, seed 2115378642) found a counterexample. Shrunk, it's 17 steps over 5 replicas. Replayed against Yjs 13.6.33, the latest release:

- One replica receives all 12 updates, including every struct it lacks, but leaves three of them in `store.pendingStructs` and never integrates them. Its text has 6 characters where the other replicas have 8.
- Applying further updates doesn't trigger a retry.
- One state-vector exchange with any converged peer (`Y.encodeStateAsUpdate(peer, Y.encodeStateVector(stuck))`) repairs it completely.
- The toy RGA converges on the same session.

It's rare: 0 divergences in 100,000 local random sessions (Apple M4). It had gone unnoticed since M1.

Which Lockstep paths can deliver updates out of causal order:

| Path | Out of order? | Repair today |
|---|---|---|
| Client ↔ sync server (M3) | Rarely. Sockets are ordered, and a client only sends edits made after what it has received | The two-step sync on every connect and reconnect |
| Cross-tab sync, BroadcastChannel (M2) | Yes, with three or more tabs | State vectors only when a tab opens; **a gap until #132** |
| IndexedDB load (M2) | No. The stored log is replayed whole | — |
| Redis pub/sub between instances (M7) | Yes. At-most-once, so updates can be lost or reordered | Periodic state-vector reconciliation (ADR 0007) |

## Options considered

### Deliver in causal order everywhere

Buffer each update until everything it depends on has arrived, per peer.

- **Pros:** Yjs is never fed out of order.
- **Cons:**
  - Re-implements what Yjs's pending store is meant to do.
  - Can't repair a lost message (pub/sub), so state-vector reconciliation would still be needed.

### Patch or fork Yjs

- **Pros:** fixes the root cause.
- **Cons:**
  - A fork of the CRDT is exactly the maintenance burden ADR 0003 avoided.
  - The root cause in Yjs's pending-retry logic isn't diagnosed yet.

### State-vector exchange as the repair

Every path that can reorder or lose updates ends with a state-vector exchange (the two-step sync), on connect and periodically where needed.

- **Pros:**
  - Repairs both reordering and loss.
  - Already exists on the client ↔ server path, and is already planned for pub/sub (ADR 0007).
  - Cheap, because duplicate updates are no-ops in Yjs.
- **Cons:**
  - A stall lasts until the next exchange.

## Decision

Every path that can deliver Yjs updates out of order or lose them must end with a state-vector exchange. The convergence property for Yjs now checks what Lockstep relies on: arbitrary delivery, then one exchange.

A second property checks that without the exchange, a replica either converges or knows it's behind: it has pending updates, and its state vector falls short. That's why a stall can't make the sync status lie. The server's `ack` carries its state vector ([ADR 0014](0014-ack-covers-durable-state.md)), a stalled server's vector won't cover the client's edit, and the client keeps showing "Saving" until a reconnect repairs it.

## Consequences

- `crdt-lab` has a regression test pinned to the counterexample. It asserts the raw stall, so a Yjs upgrade that fixes the bug is noticed, and that one exchange repairs it.
- Cross-tab sync needs a periodic or triggered exchange (#132).
- RFC 0004 (M7) must keep the periodic reconciliation ADR 0007 proposes; it's now load-bearing for correctness, not only for lost messages.
- Reporting the bug upstream to Yjs, with the reproduction, is a separate decision.
- **How we'd know this was wrong:** a divergence that a state-vector exchange doesn't repair. The property would catch that, and it would mean a Yjs bug of a different kind.
