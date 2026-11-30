# 0012. Readiness ignores shared dependencies; it's false only while draining

- **Status:** Accepted
- **Date:** 2026-11-30
- **Milestone:** M3
- **Issue:** #39

## Context

Platforms and load balancers poll two kinds of health endpoint:

- **Liveness:** is the process working? If not, restart it.
- **Readiness:** should this instance get new connections? If not, stop routing to it.

The sync server will depend on Postgres (M4) and Redis (M7). Both are **shared**: every instance talks to the same Neon database and the same Redis ([ADR 0010](0010-hosting-fly-johannesburg.md)). The [System Overview](../SYSTEM_OVERVIEW.md) (§1, principle 3) already says readiness must not depend on them. [ADR 0007](0007-redis-pubsub-fan-out-with-single-writer.md) says a Redis failure "must not drain the instances". DESIGN.md's failure table contradicted both ("Postgres unavailable → `/readyz` fails"). This ADR settles it.

## Options considered

### Readiness checks Postgres and Redis

- **Pros:** an instance that can't persist or fan out stops getting new users.
- **Cons:**
  - A shared dependency fails for **every instance at once**. The platform would pull all of them out of rotation together, so a Redis blip (cross-instance collaboration degraded) or a Postgres blip (persistence delayed) becomes a total outage.
  - Users connected to the same instance could still collaborate during that blip. They'd lose that too.
  - Clients would also lose the server's `ack`-based honest status. Instead of "Saving", they'd see nothing at all.

### Readiness checks only what's local to the instance

- **Pros:** an instance leaves rotation only for reasons that are its own: in Lockstep's case, draining for a deploy or shutdown.
- **Cons:** an instance stays ready while a dependency is down. That has to be visible some other way.

## Decision

- **`/healthz` (liveness):** `200 {"status":"ok"}` whenever the process can answer HTTP. A process too stuck to answer fails it, and the platform restarts the instance.
- **`/readyz` (readiness):** `200 {"ready":true}`, except while draining (#38), when it's `503 {"ready":false,"reason":"draining"}`. **It never checks Postgres, Redis or any other shared dependency.**
- **While draining,** the HTTP listener stays open so `/readyz` can report the drain. New WebSocket upgrades get `503`, and the listener closes when the drain finishes.
- Both endpoints answer `GET` and `HEAD`, send `cache-control: no-store`, and ignore query strings. Other methods get `405`.
- **A shared dependency being down is shown by metrics and alerts** (#41, M7), never by readiness. Each component's degraded behaviour is designed with it: Postgres in RFC 0002 (#65), Redis in RFC 0004.

## Consequences

- When Postgres is down from M4 on, instances stay in rotation. Clients keep editing, stop receiving `ack`s, and show "Saving" ([ADR 0014](0014-ack-covers-durable-state.md)). #65 defines the buffer and alert.
- When Redis is down from M7 on, users on the same instance keep collaborating, users on different instances stop seeing each other, and state-vector reconciliation repairs the drift when Redis returns ([ADR 0016](0016-repair-out-of-order-delivery-with-state-vectors.md)).
- The deploy (#53) points Fly's health check at `/readyz` and sets `kill_timeout` above `SYNC_DRAIN_BUDGET_MS`.
- **How we'd know this was wrong:** an incident where a broken dependency affected one instance only (a bad network path from one machine, say) and that instance kept taking users it couldn't serve. The fix then would be an instance-local check, such as "this instance's last N writes failed while others succeeded", not a plain dependency ping.
