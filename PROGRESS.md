# Progress

_Last updated: 2026-12-30_ · **Build mode** from M1 on: no learner tasks

> Narrative status. The [Lockstep board](https://github.com/users/Mmolokii/projects/5) is the system of record for individual issues. How work is run: [docs/process/project-management.md](docs/process/project-management.md).

## Milestones

| Milestone | Status |
|---|---|
| M0 · Foundations | ✅ Done ([#1](https://github.com/Mmolokii/lockstep/pull/1)) |
| M1 · CRDT lab | ✅ Done ([#2](https://github.com/Mmolokii/lockstep/pull/2)) |
| M2 · Local-first editor | ✅ Done ([#29](https://github.com/Mmolokii/lockstep/issues/29): exit test) |
| M3 · Sync server v1 | ✅ Done ([#170](https://github.com/Mmolokii/lockstep/issues/170): exit test) |
| M3.5 · First deploy | ⚪ Not started |
| M4 · Persistence | ✅ Done ([#184](https://github.com/Mmolokii/lockstep/issues/184): exit test) |
| M5 · Access control | 🟡 In progress |
| M6a · Collaboration core | ⚪ Not started |
| M6b · Collaboration complete | ⚪ Not started |
| M7 · Scale and observability | ⚪ Not started |
| M8 · Production launch | ⚪ Not started |
| M9 · Extras | ⚪ Not started |

## M0 status (done)

**Done**
- Spec reviewed. Amendments agreed and recorded in `docs/BUILD_PROMPT.md` §0
- Public repo `Mmolokii/lockstep` created
- pnpm workspace, strict shared tsconfig (TS 7), Biome, Vitest, placeholder `@lockstep/protocol`
- CI (typecheck, lint, tests with coverage, build), CodeQL, dependency review, Dependabot
- Issue and PR templates, CODEOWNERS, SECURITY, CONTRIBUTING, code of conduct, MIT license
- Docker Compose: Postgres 18, Redis 8, Prometheus, Grafana, all verified healthy locally
- `DESIGN.md` v1, ADR template, ADRs 0001–0002, `docs/prior-art.md`

- `turbo.json` task graph (all 7 pipeline checks pass, and repeat runs hit the cache)
- Positioning bullets in `docs/prior-art.md`
- Branch protection on `main` (requires CI), private vulnerability reporting, secret scanning push protection

- Merged in #1. All GitHub Actions are pinned to commit SHAs (CodeQL alert)

## M1 status (done)

**Done**
- `packages/crdt-lab`: RGA text CRDT (Lamport ids, origin-based inserts, tombstones, dedupe, causal buffering)
- Convergence harness shared by RGA and Yjs: 2–5 replicas, 10–200 steps, out-of-order and duplicated delivery
- 2,000 runs per implementation in CI. A 20,000-run sweep passed for both (Apple M4, 44 s)
- A deliberately naive replica proves the property detects divergence
- Benchmark toy vs Yjs, with results in ADR 0003 (Yjs ~4–10× faster; typing then deleting 10k chars leaves 24 bytes vs 1.6 MB)
- ADR 0003: use Yjs as the CRDT

## M2 status (done)

**Done**
- **#112** (closes #25): Next.js 16 shell with baseline security headers; Playwright on Chromium, Firefox and WebKit against the production build; web bundle budget enforced (170 KB of 350 KB gzip). The e2e suite caught `upgrade-insecure-requests` blanking WebKit over plain HTTP on its first run
- **#113** (closes #26): `packages/editor`, CodeMirror 6 bound to a Y.Text. 14 languages, each a lazy chunk; light and dark themes; Yjs-scoped undo; keyboard-only use
- **#115** (closes #114): Turbo strict env mode was dropping `LOCKSTEP_HTTPS` from the build; the Vercel skip rule now builds whenever it can't tell. Production is live at https://lockstep-ebon.vercel.app with the full header set (checked from the Cape Town edge)
- **#117** (closes #116): route budgets measured in Chromium ([ADR 0009](docs/adr/0009-route-bundle-budgets.md)). `/` 131.5 KB of 150; `/scratch` 328.9 KB of 350; all chunks 585 KB of a 650 KB backstop
- **#118** (closes #27): `/scratch` editor persisted to IndexedDB (y-indexeddb); reload and offline editing covered by e2e. Live in production
- **#119** (closes #28): cross-tab sync over BroadcastChannel, a small hand-written handshake (update / hello / sync), with no dependency
- **#29**: the exit test, `e2e/tests/m2-exit.spec.ts`. Two tabs edit live in both directions, concurrent typing converges, one tab reloads, then **every tab closes** and a new one opens, so the content can only come from IndexedDB. 120/120 repeated runs passed on Chromium and WebKit (Apple M4); CI runs all three browsers

**Exit criterion met:** "two tabs edit the same file live, and a reload keeps the content".

**Next:** M3, the sync server v1 (protocol, sync-client, in-memory rooms, reconnection, fuzz tests)

## M3 status (done)

**Done**
- **#124** (closes #30): [RFC 0001](docs/rfcs/0001-wire-protocol-v1.md), wire protocol v1. One socket per room ([ADR 0013](docs/adr/0013-one-websocket-per-room.md)); `ack` covers durable state ([ADR 0014](docs/adr/0014-ack-covers-durable-state.md)); version in `auth`, close 4426
- **#125** (closes #31): encode and decode every v1 message. The decoder never throws and returns typed errors with offsets
- **#126** (closes #32): protocol fuzz suite, 2,000 runs per property in the fast step and 20,000 in CI's deep run
- **#33**: sync server walking skeleton in `apps/sync`: real signed tokens ([ADR 0015](docs/adr/0015-room-tokens-jws-eddsa.md)), the two-step sync, broadcast and `ack`, plus the authorisation table, over real sockets
- **#34**: awareness relay. One client ID per connection, so a cursor can't be spoofed. Newcomers get current presence, and a closed socket's presence is removed. Bad updates get `error(awareness-rejected)` and the socket stays open
- **#35**: limits on message size (4413), document size (4413, the edit isn't applied) and rate (token bucket, 4429), each configurable. Document size is measured on the encoded state; a delete that shrinks the document is accepted even at the limit
- **#36**: backpressure. A client that stops reading is closed with 1013 once its queue passes `SYNC_MAX_BUFFERED_BYTES`, and its socket is destroyed one second later. In the test it was cut off at 262,296 bytes queued against a 262,144-byte limit
- **#133** (closes #131): CI's deep run found that Yjs 13.6.33 can leave out-of-order updates pending forever. A test pins the counterexample, the Yjs convergence property now checks delivery followed by a state-vector exchange, and [ADR 0016](docs/adr/0016-repair-out-of-order-delivery-with-state-vectors.md) records the rule
- **#132**: cross-tab repair. A tab whose updates are still pending 500 ms after applying one asks for a repair with `hello`, retrying with a doubling delay up to 30 s. Tabs in sync send nothing extra
- **#37**: server heartbeats. WebSocket protocol pings every `SYNC_HEARTBEAT_MS` (30 s); a socket that misses one is destroyed, so a half-open connection is reaped within two intervals
- **#38**: graceful drain on SIGTERM. The server stops accepting, closes clients with 1012, destroys stragglers at `SYNC_DRAIN_BUDGET_MS` (4 s), and exits 0. Measured SIGTERM to exit: 3.3–4.4 ms with two clients (Apple M4, localhost)
- **#39**: `/healthz` and `/readyz`. Readiness is false only while draining, and never checks Postgres or Redis ([ADR 0012](docs/adr/0012-readiness-ignores-shared-dependencies.md)). During a drain, HTTP stays up so health checks can see it
- **#40**: structured JSON logs. Every line about a socket carries a `connId`, and each close is logged once with who closed it, the code, sizes and duration. A test sends a marker through every client-controlled field (text, presence, frames, tokens, path, close reason) and checks it appears in no encoding
- **#41**: Prometheus `/metrics` on its own port (9464, never the public one): connections, rooms, messages and bytes by type in each direction, rejects and auth failures by reason, closes by code, event-loop lag and memory. Labels take values from fixed lists only. Local Prometheus scrapes it (target `up`), and `promtool check metrics` passes on the output
- **#42**: `packages/sync-client`, the production client's state machine: `connecting → syncing → synced`, `offline`, `error` by close code, and a pending count of unacknowledged local updates. "Synced" needs an `ack` covering every local update. RFC 0001's state-vector rule missed deletes (they don't advance the state vector), so deletes wait for a ping fence ([ADR 0017](docs/adr/0017-synced-covers-deletes-with-a-ping-fence.md)). Tested with a fake socket and against the real server in-process. Reconnection, heartbeats and demo hooks follow in #43–#45
- **#43**: sync-client reconnection. The close-code table decides stop, reconnect within 1 s (1012), back off, or back off from a 5 s floor (4429). Backoff is capped full jitter (500 ms doubling to 30 s), reset only by a completed handshake. Browser `offline` drops the socket and waits; `online` reconnects at once. Against the real server, a client reconnects on its own after a drain and restart
- **#44**: sync-client heartbeat. A ping every 20 s from `auth-ok`; no matching pong in 10 s means a dead connection, dropped without waiting for a close handshake and reconnected with backoff. Proven against the real server through a TCP proxy that freezes mid-connection (a real half-open socket): the client detects it, reconnects and syncs the edit typed meanwhile
- **#45**: sync-client demo hooks. `simulateOffline(true)` closes the socket and blocks every reconnect (retries, the online event, `connect()`) while edits stay pending; turning it off reconnects at once. `setArtificialLatency(0–2000)` delays every frame both ways through a single-timer queue, so frames never reorder when the slider moves. Verified against the real server: edits held while offline arrive after, and a 250 ms setting delays propagation by at least 250 ms
- **#46**: the editor syncs through the server. `/scratch?doc=<uuid>` keeps its own IndexedDB copy and, once that's loaded, lazily starts the sync client; the header shows its status ("Synced" only after an ack). Tokens come from `POST /api/room-token`, which signs anonymous 5-minute editor tokens when `LOCKSTEP_ANONYMOUS_TOKENS=1` (local and test only; removed by #149). `pnpm keys:dev` writes a local key pair. e2e runs a real sync server: two browser profiles edit one document, inserts and deletes reach the other side, and a late joiner gets the document. Checked over a LAN address on plain http (not a secure context) in Chromium, Firefox and WebKit on one Mac; that found `crypto.randomUUID` (secure contexts only) in the sync client, now replaced. Room route: 335.8 KB gzip in Chromium (Apple M4), within the 350 KB editor budget
- **#47**: production sync image. A multi-stage Dockerfile puts only the esbuild bundle on Node 24 Alpine (pinned by digest), running as uid 1000. Compose runs it on request (`pnpm sync:up`) with a read-only filesystem and no capabilities, and Prometheus finds it by DNS. `pnpm check:image`, also a CI step, syncs two clients through the real container, waits for the scrape, and checks that stopping it closes clients with 1012 and exits 0
- **#100**: `verify sync-two-clients` is active. Two production sync clients, against the sync server running as its own process, make 25 rounds of concurrent inserts at one position. It checks byte-identical state, acks read from the wire rather than from the client's own status, and a third client that joins afterwards
- **#101**: `verify offline-merge` is active. Over 8 rounds, one client goes offline, both sides add and delete lines, and it reconnects. It checks the merged document against the exact set of lines that must survive, that the handshake repeats nothing either side already had, and that the client returns to synced on a covering ack
- **#102**: `verify malformed-message` is active. 125 sockets each send one bad frame (random, truncated, text, oversized, or carrying a broken update) to a real server process. Each is closed with the right code, and after every one the server still answers `/healthz` and a healthy client's edit is still relayed and acknowledged
- **#48**: clients survive a server restart. `restart.integration.test.ts` stops the real server process while two people are typing, once with SIGTERM (a deploy) and once with SIGKILL (a crash), and starts an empty one on the same port. Every word comes back from the clients, including those of someone who had already left, and a word deleted during the outage stays deleted
- **#170**: the exit test, run by hand on 2026-12-27. Two machines on one Wi-Fi network edited one document through the sync server. The server was then stopped with SIGTERM while both were connected and replaced 10 s later by an empty one. Both clients got 1012 and reconnected by themselves, the last one 14 s after the stop, and the text matched on both screens with nothing missing. Not recorded: whether either person typed during those 10 s; `restart.integration.test.ts` covers that case. The second machine also lost its connection twice before the restart and later came back; the server didn't close it, and the cause isn't known

**Exit criterion met:** "Two browsers on different machines edit through the server and survive a server restart; fuzz suite passes; 'synced' driven by acks".

**Next:** M3.5, the first deploy (needs Fly, Vercel and Sentry accounts), and M4, persistence (RFC 0002)

## M4 status (done)

**Done**
- **#58**: [RFC 0002](docs/rfcs/0002-persistence.md), persistence, accepted. It found that once acks wait for Postgres, an older batch's ack could make the client show "synced" for a delete that isn't stored; the RFC adds a server rule to prevent it
- **#59**: `packages/db`, the Postgres schema from RFC 0002 and its first migration. CI applies migrations before the integration tests. The migrator refuses an edited migration and one that would be skipped, both of which Drizzle ignores silently, and overlapping deploys wait for each other. `check:migrations` now runs on every PR and also refuses changes to merged migrations
- **#60**: the write path. Rooms save edits in batches, one transaction each, and `ack` only after the commit. A server that has lost a document can't write it. Building it turned up a second way to show "synced" too early (reconnecting before a flush), now closed and noted in RFC 0002.
- **#61**: the load path. A restarted server opens a document from Postgres exactly as it was, checked by a property test over random edits, batches, reordering and lost messages, and by a restart against real Postgres. A document with a missing or unreadable update is refused (1013) and logged as an error, never opened
- **#62**: compaction. After 1,000 updates or 1 MiB, a snapshot replaces them. It's rebuilt and compared before it's saved, and Postgres deletes the updates only if the stored copy's checksum matches. Tests kill a real server process at five points around the two writes, and the document always loads back complete
- **#63**: idle eviction. A room is saved and freed 10 minutes after the last client leaves, unless something couldn't be saved. Measured: an open document takes roughly ten times its encoded size in memory, and eviction gives all of it back
- **#64**: a drain saves every room. On SIGTERM each room is saved and acknowledged before its clients are closed, within the 4 s budget. If Postgres is stuck, clients still get a clean 1012 and the log says how many rooms weren't saved. Measured: 200 unsaved rooms take 3.4 s with an assumed 160 ms round trip to the database
- **#65**: Postgres outages. Open documents keep working and say "Saving", others are refused and retried, and everything is saved in one write when Postgres is back. Unsaved edits are capped at 1 MiB per room; past that they're kept only in the document. Tested by stopping a real Postgres container, and by random outages in the property test
- **#66**: a server killed (SIGKILL) before it saved anything loses nothing. The real client reconnects and brings back every edit, including those of someone who had already left. Over six crashes at different moments, everything shown as "synced" was in Postgres
- **#67**: metrics for saving and loading: how long writes, loads and compactions take, how much is unsaved, updates read per load, failed writes, documents that couldn't be opened and why, and documents taken over by another server. Checked by scraping a real server with the local Prometheus. Dashboards and alerts come in M7
- **#68**: [ADR 0008](docs/adr/0008-update-log-persistence-with-snapshots.md) (update log and snapshots) revised to match what was built, and accepted. New [ADR 0018](docs/adr/0018-check-a-writer-epoch-on-every-write.md): every write checks that this server is still the document's writer

- **#184**: the exit test, in `packages/sync-client`. Every client leaves, Postgres and the sync server both go, and new ones start with only the database's volume. After a planned stop, everything the server had received is there. After both are killed, everything shown as "synced" is there. A compacted document comes back exactly, and the documents can still be edited. Also checked once with the real web app in Chromium on 2026-12-28 (Apple M4, the production sync image in Docker Compose, stopped and then killed): a new browser with no local copy showed the same text both times. Killing a container doesn't test a power cut, where the disk itself could lose writes

**Exit criterion met:** "Documents survive a full restart; the crash-before-flush test passes; Postgres-down behaviour tested".

**Next:** M3.5, the first deploy (needs Fly, Vercel and Sentry accounts), and M5

## M5 status (in progress)

**Done**
- **#69**: [RFC 0003](docs/rfcs/0003-auth-and-access.md), auth, access and the threat model, accepted. Checking the earlier plan against the code found three gaps: a revoked token could reconnect, a socket outlived its token, and `web` can't reach Redis. The RFC closes all three
- **#70**: sign in and out with GitHub (better-auth), with sessions in Postgres. GitHub's token, email and IP addresses aren't stored, and a database check refuses them. Signing out deletes shared documents from the browser, after a warning if any may have unsaved edits
- **#71**: create, list, open and rename projects. One table says what each role may do, and one wrapper checks every request that changes something. A project you aren't in looks the same as one that doesn't exist
- **Checked by hand (2026-12-28):** signing in and out with the real GitHub, in Chromium and in Safari, on this machine. Playwright's WebKit can't make the trip back from GitHub, so Safari was the gap. No GitHub token, real email or IP address was stored, and signing out deleted the session. The cookie's `Secure` flag needs a real HTTPS site, so it's still only covered by tests
- **#72, #73, #149**: room tokens for project members. `web` signs a five-minute token for one document, in the role the document's own project gives; the sync server checks it with only the public key. Anonymous tokens are gone, so `/scratch?doc=` links from before this answer 404. The sync server no longer creates documents, so a deleted one can't come back. Each service has its own database role, and the sync server's can't read accounts or sessions. [ADR 0006](docs/adr/0006-room-token-auth-for-sockets.md) accepted
- **#74, #103**: a viewer can't change a document, tested as an attacker would. `verify viewer-rejected` is active, and required on every PR: 25 viewer sockets send inserts, deletions and bursts to a real server. Each is closed with 4403, and the whole state is compared each time, because deletions don't show in a state vector. The same frames from an editor do land, and an honest viewer keeps reading and can reconnect. Property tests send random edits and broken frames. The checks themselves were already in place (#33)
- **#75**: open sockets are checked again. After an hour, less up to 10%, the server saves what the room holds and closes the socket with 4401; the client fetches a new token and carries on. Two people typing through at least five checks each lost nothing, in the browser or in Postgres. The gap was 245 ms at the median and 504 ms at most over 492 reconnects, nearly all of it a deliberate random wait (Apple M4, local server). If `web` refuses a token, the client stops and the header says "Access removed" or "Signed out: reload to sign in", with the text still there
- **#76**: share links. An owner creates one for editors or viewers, with or without an expiry, and sees it once; only its SHA-256 is stored. The secret is after the `#`, so it never reaches a server in a URL. Joining takes a click, and signing in on the way keeps the link. Revoking removes everyone who joined by it. The editor is read-only for viewers. Testing viewers in a real browser found that anyone reopening a document as a viewer would have seen "Saving · 1 pending change" forever, because their stored copy counted as unsent; that's fixed, and edits from before losing editor rights still count. Also fixed: "Create" pressed before the page was ready put the project's name in the URL
- **#77**: ending access. An owner can change someone's role or remove them, and anyone but the last owner can leave. Their open documents close at once and their tokens stop working: 3.6 ms at the median from the request to the closed socket, 8.5 ms at most over 300 removals (Apple M4, one machine). `web` sends the sync server a signed notice, and a check in Postgres once a minute catches a lost one ([ADR 0019](docs/adr/0019-end-access-with-a-signed-notice-and-a-check.md)). Someone typing through four role changes loses nothing. A removed person can't come back by a link until an owner allows it. Losing access also makes the open editor read-only; offering a download of unsent edits, as RFC 0003 plans, isn't built yet
- **#78**: web hardening. A page runs only our own script files, and inline scripts carrying a nonce made for that response; injected scripts, handlers and styles do nothing, tested in all three browsers. API answers and files get a policy that allows nothing ([ADR 0020](docs/adr/0020-a-nonce-on-every-page-and-no-strict-dynamic.md)). Every page is now rendered per request, and Lockstep has its own "not found" and error pages, because Next's break under the policy. Names from GitHub lose invisible and text-reversing characters, which project names already refused. File paths have one check, for names that would escape the project or misbehave on Windows, macOS or Linux; nothing takes a path until the file tree (#84). Cross-site requests were already refused (#71). `next dev` works at `127.0.0.1` again
- **#79**: deleting a project. An owner can delete one with everything in it, for good, after a second click that says how many documents and people it affects. Open documents close at once with 4404. The test compares every row of the database before and after, and finds the tables to check in the schema, so a later one (versions, #80's audit log) fails it until someone decides what happens to its rows. Nothing comes back while people type, add documents or make links during the delete. 500 documents with a million updates took 1.1 s to delete (Apple M4, local Postgres); a project can have 200
- **#80**: the audit log. A project's owners can read who created, renamed or shared it, who joined by which link, and who changed or removed whom; the last entry says who deleted it. Each entry is written in the same transaction as the change, so a change that can't be recorded doesn't happen: tested for all twelve kinds. Entries hold roles and IDs only, and `web`'s database role can add and read them but not change or delete them. When a revoked link removes people, each of them gets an entry. Restoring a version joins the log with version history (M6b). Nothing deletes entries after a year yet (#197)
- **#52 (part)**: the smoke test that will stand between staging and production. `verify smoke` opens a document, edits it, and checks that the next client gets the edit and that both apps run the commit being deployed. GitHub vouches for the deploy job, so no secret is stored ([ADR 0021](docs/adr/0021-let-github-vouch-for-the-smoke-test.md)). Every PR runs it against the production build. Nothing is deployed yet: that needs the hosting accounts (#50, #51, #81)

## Known issues

- **Yjs can leave out-of-order updates pending** (#131, [ADR 0016](docs/adr/0016-repair-out-of-order-delivery-with-state-vectors.md)). It's repaired by the state-vector exchange every client does on connect. Cross-tab sync repairs itself too (#132): a tab whose updates stay pending asks the other tabs for what it's missing

## Delivery pipeline (Cycle 1): merged

- **#104**: ADRs 0004–0008 (CodeMirror 6 on measured bundle size; 0006–0008 Proposed pending RFCs)
- **#105**: `pnpm verify` with doctor and the scenario registry
- **#107**: staged CI gate, pipeline contract, coverage tiers, bundle budgets, `ci:local`, security, e2e and deploy workflows (includes #106, auto-closed when its base branch was deleted)
- **#108**: AGENTS.md, protocol draft, runbook, feature map, report placeholders
- `main` is protected by a repository ruleset: 9 required checks, up to date, squash only, no bypass. Verified with the API in [docs/branch-protection.md](docs/branch-protection.md)
- **#110** (closes #109): adopts the useful parts of the review drafts (teardown, preconditions and seeds enforced by the verify runner) and records what was rejected

**Hosting decided** ([ADR 0010](docs/adr/0010-hosting-fly-johannesburg.md)): Fly.io in Johannesburg for sync and Redis, Vercel for web, Neon in Frankfurt. Accounts are created just in time: Vercel with `apps/web` (M2), Fly and Sentry at M3.5, Neon at M4.

## Tech debt register

Open `type:tech-debt` issues, by title. Each one is logged in the PR that takes the shortcut.

_None yet._

## Decisions pending

- Domain (M8). Candidates: `lockstepcode.dev`, `uselockstep.dev`

## User feedback

_None yet. Target: at least 3 real sessions before v1._
