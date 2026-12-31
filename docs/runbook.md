# Runbook

> Operational procedures. Sections marked _not operational yet_ become real as their milestone lands. Each procedure is tested once before it's marked operational (DoD). Every alert added later links to a section here.

## Local stack

**Start / stop / status**

```bash
pnpm infra:up
```

```bash
pnpm infra:down
```

```bash
docker compose -f infra/docker-compose.yml ps
```

**Reset all local data** (Postgres, Redis, Prometheus and Grafana volumes). This is destructive and local only:

```bash
docker compose -f infra/docker-compose.yml down --volumes
```

**Is my environment healthy?** `pnpm verify doctor`. Each failing line says what to fix.

| URL | Service | Login |
|---|---|---|
| http://localhost:3001 | Grafana | admin / admin (local only) |
| http://localhost:9090 | Prometheus | — |

## Edit together through the sync server

Shared documents belong to a project, so this needs signing in: do [Sign in with GitHub locally](#sign-in-with-github-locally) first. They're off until `SYNC_PUBLIC_URL` is set.

Write a local key pair to `.env`, and add `SYNC_PUBLIC_URL=ws://127.0.0.1:4444` to it:

```bash
pnpm keys:dev
```

```bash
pnpm infra:up
```

```bash
pnpm --filter @lockstep/db migrate
```

```bash
pnpm --filter @lockstep/sync dev
```

```bash
pnpm --filter @lockstep/web build && pnpm --filter @lockstep/web start
```

Open http://127.0.0.1:3000, sign in, go to `/scratch` and press **New shared document**. It makes a project with one document. Open the same address in another browser where you're signed in with the same account; inviting other people is #76. The header reads **Synced** once the server has acknowledged every local edit.

- **After changing `SYNC_PUBLIC_URL`, restart the web app.** It also sets which address a page may connect to (the CSP's `connect-src`).
- **Part of a page doesn't work, and the browser's console mentions "Content Security Policy":** the page tried to run a script or style that isn't a file of ours and has no nonce. Load it from a file, or give it the nonce ([ADR 0020](adr/0020-a-nonce-on-every-page-and-no-strict-dynamic.md)). Don't loosen the policy.
- **The header never gets past "Reconnecting":** usually the two servers have different keys, and the sync server logs `connection.auth_failed` with `bad-signature` or `unknown-key`. Run `pnpm keys:dev --force` and restart both.
- **"Access removed" or "Signed out":** `web` refused a token, and the page has stopped trying. Reload once that's put right. Edits are still in the browser.
- **"Room not found":** the document's project was deleted, or the two servers use different databases. An owner can delete a project for good; only a backup could bring it back, and there are none until the hosted database (#50). To see who deleted it, look in the audit log, which nobody can open in the app any more: `SELECT created_at, actor_id FROM audit_log WHERE project_id = '<id>' AND action = 'project.deleted'`.
- **A document from before projects** (a `/scratch?doc=` link made before M5) answers 404. Its rows are still in the database, but nobody can be given access to it.
- **Two machines:** opening `http://<host-ip>:3000` no longer works, because signing in needs HTTPS except on `127.0.0.1`. An SSH tunnel for ports 3000 and 4444 should do (`ssh -L 3000:127.0.0.1:3000 -L 4444:127.0.0.1:4444 <host>`), so that each machine uses `127.0.0.1`. Not tried yet.

## Sign in with GitHub locally

Sign-in is off, and the button hidden, until these settings are in `.env`. With only some of them, the page fails and the server log names what's missing.

1. On GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth App**. Homepage URL: `http://127.0.0.1:3000`. Callback URL: `http://127.0.0.1:3000/api/auth/callback/github`.
2. Add to `.env`: `BETTER_AUTH_URL=http://127.0.0.1:3000`, and the app's `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
3. Add `BETTER_AUTH_SECRET`, a random value from:

```bash
openssl rand -base64 32
```

4. Start Postgres, create the tables, and start the web app:

```bash
pnpm infra:up
```

```bash
pnpm --filter @lockstep/db migrate
```

```bash
pnpm --filter @lockstep/web build && pnpm --filter @lockstep/web start
```

Open http://127.0.0.1:3000, not `localhost`: to a browser they're different sites, and the cookie belongs to one.

- **Sign everyone out:** change `BETTER_AUTH_SECRET` and restart. Every cookie stops working.
- **Sign one person out:** `DELETE FROM sessions WHERE user_id = '<id>'`. It works on their next request.
- **"Signing in didn't work"**: look for `auth:` in the web server's log. It has error names and codes, never tokens.

## Run the sync server's production image · _implemented (#47)_

[apps/sync/Dockerfile](../apps/sync/Dockerfile) holds the esbuild bundle on Node 24 Alpine and runs as uid 1000. Compose starts it only on request, because it uses the same port (4444) as the dev server. It needs the public keys that `pnpm keys:dev` writes to `.env`, and a migrated database (`pnpm --filter @lockstep/db migrate`):

```bash
pnpm sync:up
```

`pnpm infra:down` stops it with the rest of the stack. Prometheus finds it by DNS while it runs: `up{job="sync",runs_in="container"}`. A server started from source has `runs_in="host"`.

**Check the image:** `pnpm check:image` builds it, runs it in Compose, syncs two clients through it, waits for Prometheus to scrape it, then stops it and expects 1012 closes and exit 0. CI runs the same command.

- The metrics port (9464) isn't published by Compose. Don't publish it anywhere: `/metrics` has no authentication.
- Pass only `ROOM_TOKEN_PUBLIC_KEYS` to the container, never the private key.
- The base image is pinned by digest, and Dependabot updates it. The Node major follows `.nvmrc` and is changed by hand.

## CI failed on my PR

1. Find the failing step's name in the PR checks. Every `ci.yml` step is a single `pnpm` command.
2. Reproduce everything locally with `pnpm ci:local`. It runs the same commands in the same order against docker compose, and stops at the first failure.
3. Match the step to a cause:

| Failing step | Usually means |
|---|---|
| Pipeline contract | A new package isn't in `.github/pipeline-contract.json`, a required script is missing, the wrong coverage tier is used, or a pending item's issue was closed |
| Biome | A lint warning. `pnpm lint:fix`, then fix whatever remains by hand |
| Coverage thresholds | Tests don't cover new code. Add tests; never lower the threshold |
| Verify scenarios / registry | An active scenario failed against the real stack, or a pending scenario's issue was closed |
| Bundle budgets | Built output grew past `bundle-budgets.json`. Find what grew before considering a budget change (its own PR, with a reason) |
| Conventional title and linked issue | PR title isn't `type(scope): …`, or the body doesn't say `Closes #n` |
| Dependency audit | A high or critical advisory. Update the dependency, or document a reviewed exception |

## Deploy · _not operational yet (M3.5: #50, #52)_

Merging to `main` runs `deploy.yml`: expand-only migration check → staging → smoke → production. Deploys stay off until the repository variable `DEPLOY_ENABLED=true` is set.

**The smoke test** opens a document on the environment that was just deployed ([ADR 0021](adr/0021-let-github-vouch-for-the-smoke-test.md)). It uses no secret. Set these:

| Where | Setting | Value |
|---|---|---|
| `web`, in each environment | `SMOKE_ENVIRONMENT` | `staging` or `production`, as the GitHub environment is called |
| `web`, in each environment | `SMOKE_REPOSITORY_ID` | `gh api repos/Mmolokii/lockstep --jq .id` |
| GitHub variables | `STAGING_WEB_URL`, `PRODUCTION_WEB_URL` | Exactly that environment's `BETTER_AUTH_URL` |
| GitHub variables | `STAGING_SYNC_URL`, `PRODUCTION_SYNC_URL` | Exactly that environment's `SYNC_PUBLIC_URL` |

| It says | Do this |
|---|---|
| `not set` | A variable above is missing, or the job lost `id-token: write` |
| `Nobody gets a token without proof`: 404 | `SMOKE_ENVIRONMENT` and `SMOKE_REPOSITORY_ID` aren't set on `web` |
| `This workflow gets one`: 401 | Look for `a smoke test was refused` in `web`'s log. It names the part that was wrong |
| `Both run the commit being deployed` | A deploy didn't take, or an old machine still answers |
| `waiting for writer to be synced` | The sync server refused `web`'s token: `ROOM_TOKEN_PRIVATE_KEY` and `ROOM_TOKEN_PUBLIC_KEYS` aren't a pair. Or it can't reach Postgres |

## Roll back · _not operational yet (M3.5)_

- **Web:** promote the previous deployment in Vercel (instant).
- **Sync:** redeploy the previous image with `flyctl deploy --image <previous>`.
- **Migrations are never rolled back.** They're expand-only (`check-migrations`), so old code runs against the new schema.

## Change the database schema · _implemented (#59); hosted database in M3.5 (#50)_

1. Edit `packages/db/src/schema.ts`.
2. Generate the migration, then read the SQL it wrote:

```bash
pnpm --filter @lockstep/db generate --name what_changed
```

3. Apply it to the local database (`pnpm infra:up` first):

```bash
pnpm --filter @lockstep/db migrate
```

`migrate` reads `DATABASE_URL`. It runs every new migration in one transaction, so a failure leaves the database as it was. Overlapping deploys wait for each other.

| It says | Do this |
|---|---|
| `was changed after it was applied` | Restore the file and put the change in a new migration |
| `was never applied, but a newer migration was`, or `is not newer than` | Two branches each added a migration. On the branch that merges last, delete its migration (the `.sql`, its snapshot and its journal entry) and generate it again |
| `lock timeout` | Something held the table for more than 5 s. Nothing was changed, so run it again when that has finished |

- `CREATE INDEX CONCURRENTLY` can't run inside a transaction, so it can't go in a migration yet. Index a large table that way by hand.
- **Never use `drizzle-kit push`.** It changes the database without leaving a migration.

## Drain a sync instance · _implemented in the server (#38); deploy drill in M3.5 (#53)_

SIGTERM (or SIGINT) triggers a drain:

1. Stop accepting WebSockets: new upgrades get `503`. HTTP stays up, so `/readyz` answers `503 {"ready":false,"reason":"draining"}` and load balancers stop routing ([ADR 0012](adr/0012-readiness-ignores-shared-dependencies.md)). The listener closes when the drain finishes.
2. Save every room to Postgres, and send the acks.
3. Close each client with **1012** `server restarting` once its room is saved, or after three quarters of the budget if saving is slow. Clients reconnect at once, with jitter, and the handshake resyncs them.
4. Destroy any socket that hasn't closed by `SYNC_DRAIN_BUDGET_MS` (default 4,000 ms). That's a client that has stopped reading.
5. Exit 0.

The log shows `{"msg":"draining","signal":…,"budgetMs":…}`, then `{"msg":"drained","clients":N,"terminated":N,"unsavedRooms":N,"durationMs":N}`. A non-zero `terminated` means some clients didn't take their close frame in time.

A non-zero `unsavedRooms` makes `drained` a warning: that many rooms had edits Postgres didn't store in time. No client was told they were saved, so clients that come back bring them along. Only someone who never reconnects can lose them. Look for `room.write_failed` just before it.

**Set the platform's kill timeout above the budget** (Fly: `kill_timeout`, #53), or the platform kills the process mid-drain. Clients then see 1006 instead of 1012, and the reconnect still works, but with backoff instead of at once.

Measured on Apple M4, localhost, two clients: SIGTERM to exit in 3.3–4.4 ms over 5 runs; the drain itself ~1 ms.

## Read sync server logs · _implemented (#40)_

The sync server writes one JSON object per line to stdout: `time`, `level` and `msg` first, then flat fields. `LOG_LEVEL` sets the threshold (`debug`, `info`, `warn` or `error`; default `info`).

Every line about a socket carries `connId` (a UUID per socket) and `docId`, so `jq 'select(.connId == "…")'` gives one connection's story.

| `msg` | Level | Fields |
|---|---|---|
| `listening` | info | `port` |
| `connection.open` | info | — |
| `connection.authenticated` | info | `userId`, `tokenId` (the token's `jti`), `role`, `grantId`, `traceId` if the client sent one |
| `connection.auth_failed` | warn | `reason`: `malformed`, `expired`, `bad-signature`, `unknown-key`, `wrong-type`, `wrong-room`, `access-ended`, … |
| `connection.close` | info, or warn when the server closed it for anything but a drain, the hourly check ("session too old") or access that ended ("access removed", "access changed", "project deleted") | `initiator` (`server` or `client`), `code`, `reason` (server closes only), `durationMs`, `framesIn`, `bytesIn`, `framesOut`, `bytesOut` |
| `connection.rejected` | info | `code` (4404: not a room path) |
| `connection.error` | warn | `error`: the `ws` error code, such as `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH` |
| `upgrade.refused` | debug | `reason`: `draining` |
| `grants.ended` | info | `source` (`notice`, `check` or `startup`), `reason` (`removed`, `changed` or `deleted`), `count` |
| `grants.check_failed` | warn | `error`: a Postgres or network error code. Logged once per outage, then `grants.check_recovered` |
| `notice.refused` | warn | `reason`, as for a token. Someone is sending junk, or `web` has a key this server doesn't know |
| `room.loaded` | info | `docId`, `lastSeq`, `rows`, `bytes`, `durationMs` |
| `room.load_failed` | warn | `docId`, `error`: a Postgres or network error code. The room's clients get 1013 and retry |
| `room.evicted` | info | `docId`, `rooms` (how many are left). Nobody was in it for `SYNC_ROOM_IDLE_MS` (10 min) and everything was stored |
| `room.compacted` | info | `docId`, `seq`, `rows` (updates deleted), `bytes` (snapshot size), `durationMs` |
| `room.compaction_failed` | warn | `docId`, `seq`, `error`. Nothing is lost; the room tries again after a minute or more |
| `room.snapshot_invalid` | **error** | `docId`, `seq`, `stage`: `encoded` (the snapshot didn't rebuild the document, so it wasn't saved) or `stored` (Postgres holds different bytes, so it was removed). Every update is kept. It should never happen: report it as a bug |
| `room.damaged` | **error** | `docId`, `seq`, `problem`: a stored update is missing or can't be read. See [A document is damaged](#a-document-is-damaged--implemented-61) |
| `room.write_failed` | warn | `docId`, `attempt`, `bytes`, `error` (a Postgres or network error code; `42P01` means the migrations haven't run). The write is retried after up to 10 s, and nobody gets an `ack` until it succeeds |
| `room.buffer_dropped` | warn | `docId`, `bytes`. Postgres has been failing long enough for `SYNC_MAX_UNSAVED_BYTES` (1 MiB) to pile up. Nothing is lost: the document in memory has the edits, and the next write takes them from there |
| `room.write_recovered` | info | `docId`, `attempts` |
| `room.write_refused` | warn | `docId`, `reason`: `superseded` (another server took the document over) or `deleted`. The room's clients are closed |
| `db.connection_lost` | warn | `error`: an idle database connection failed. The next write opens a new one |
| `storage.memory_only` | warn | `SYNC_STORAGE=memory`: documents are lost on restart. Never expected in production |
| `draining`, `drained` | info (`drained` is warn if a room wasn't saved) | see [Drain a sync instance](#drain-a-sync-instance--implemented-in-the-server-38-deploy-drill-in-m35-53) |

**What's never logged** (AGENTS.md rule 1): document or message contents, presence states, tokens, the request path, and a client's own close reason. Each of those is text or bytes a client chose. The logger only accepts strings, numbers, booleans and null, replaces anything else with `[dropped …]`, and caps strings at 256 characters. `apps/sync/src/logging.test.ts` sends a marker through every client-controlled field and checks it never shows up in any encoding.

## Access isn't ending at once · _implemented (#77)_

When an owner removes someone, `web` tells the sync server, which closes that person's sockets ([ADR 0019](adr/0019-end-access-with-a-signed-notice-and-a-check.md)). If the page says "Documents they have open close within a minute", the sync server didn't answer in 2 s. The removal itself is done.

1. Look for `the sync server missed that access ended` in `web`'s log. It carries the cause: `HTTP 401` means the sync server doesn't have `web`'s public key (see [Rotate room-token signing keys](#rotate-room-token-signing-keys--implemented-72)), and then no room token works either. A `TimeoutError` or `ECONNREFUSED` means it can't be reached at `SYNC_PUBLIC_URL`.
2. Check that the fallback works: `lockstep_sync_grant_check_age_seconds` stays under about 60 while people are connected. If it keeps rising, the sync server can't read Postgres. `grants.check_failed` has the error code; `42P01` means the migrations haven't run.
3. To end access right now, restart the sync server. It opens no document until it has read what ended.

**No document opens after an update, and every client says "Reconnecting":** the database is missing `ended_grants`. Run the migrations.

## A document is damaged · _implemented (#61)_

`room.damaged` in the log means update `seq` of `docId` is missing or can't be read. The server refuses the room with 1013 on every attempt, because opening it would let people build on a damaged document. Other rooms aren't affected. `lockstep_sync_load_failures_total` counts each attempt, with the reason `missing` or `unreadable`. Either one above 0 needs attention.

1. **Don't delete rows or lower `last_seq` to make it open.** That hides the loss and makes it permanent.
2. See what is stored (IDs and sizes only):

```sql
SELECT seq, length(update), created_at FROM doc_updates WHERE doc_id = '<docId>' ORDER BY seq;
```

3. Restore the missing rows from a backup. Backups come with the hosted database (#50); until then there's nothing to restore from.
4. The document opens on the next attempt, with no restart.

Anyone who had it open still has their copy in the browser.

## Postgres is down · _implemented (#65)_

**How to tell:** `lockstep_sync_oldest_unsaved_edit_seconds > 15` for a minute. Retries are at most 10 s apart, so a short blip stays below that. `lockstep_sync_flush_failures_total` rises with each failed write, and `lockstep_sync_unsaved_bytes` shows how much is waiting. The log shows `room.write_failed` with the error code. Alerting itself arrives in M7; until then, look at the metric.

**What users see:** open documents keep working between everyone in them, but say "Saving". Opening any other document fails and retries by itself (`rejects_total{reason="room-unavailable"}`). Someone who reconnects to an open document sees it, but their own edits wait.

1. **Don't restart or deploy the sync server.** It holds the unsaved edits. Clients keep their own copies, so a restart loses nothing by itself, but an edit from someone who has since closed their browser may exist only here.
2. Fix Postgres. `42P01` means the migrations haven't run; `53300` means too many connections.
3. Nothing else to do: each room saves everything in one write within 10 s of Postgres answering. Check that `lockstep_sync_unsaved_rooms` goes back to 0.

## Read sync server metrics · _implemented (#41)_

The sync server serves Prometheus `/metrics` on **its own listener**: `SYNC_METRICS_PORT` (9464), bound to `SYNC_METRICS_HOST` (127.0.0.1). The public sync port answers `/metrics` with 404, so metrics never face the internet.

**Locally:** `pnpm infra:up`, then `pnpm --filter @lockstep/sync dev`. Prometheus (http://localhost:9090) scrapes `host.docker.internal:9464` every 5 s. On Docker Desktop that reaches a listener on 127.0.0.1. On Linux, the container reaches the host through the Docker bridge, so set `SYNC_METRICS_HOST=0.0.0.0` (tested on Docker Desktop for Mac only).

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `lockstep_sync_connections` | gauge | — | Open WebSockets |
| `lockstep_sync_connections_opened_total` | counter | — | WebSockets accepted on a room path |
| `lockstep_sync_connections_authenticated_total` | counter | — | Of those, how many authenticated. Authenticated ÷ opened is the connection success SLI |
| `lockstep_sync_rooms` | gauge | — | Rooms in memory. Drops 10 minutes after rooms empty. If it only ever rises while connections come and go, look for `room.write_failed`: a room with unsaved edits is never freed |
| `lockstep_sync_unsaved_rooms` | gauge | — | Rooms with edits that aren't in Postgres yet |
| `lockstep_sync_oldest_unsaved_edit_seconds` | gauge | — | How long the oldest unsaved edit has waited. Under a second when Postgres is healthy. **The one to alert on**: see [Postgres is down](#postgres-is-down--implemented-65) |
| `lockstep_sync_unsaved_bytes` | gauge | — | Size of those edits as they arrived. What gets written can be smaller, because edits are merged. It isn't memory use: past `SYNC_MAX_UNSAVED_BYTES` a room drops its buffer, and the edits still count here |
| `lockstep_sync_flush_duration_seconds` | histogram | — | Time to write one batch to Postgres, successful writes only. It leaves out the wait before the write (`SYNC_FLUSH_INTERVAL_MS`) |
| `lockstep_sync_flush_failures_total` | counter | — | Failed writes. Each is retried, so this rises for as long as Postgres is failing |
| `lockstep_sync_load_duration_seconds` | histogram | — | Time to read a document and rebuild it, successful loads only |
| `lockstep_sync_load_rows` | histogram | — | Updates read on top of the snapshot. Compaction starts at 1,000, so more than that means it's falling behind: look for `room.compaction_failed` |
| `lockstep_sync_load_failures_total` | counter | `reason` | Failed attempts to open a document. `missing` or `unreadable`: see [A document is damaged](#a-document-is-damaged--implemented-61). `unavailable`: Postgres didn't answer. Everyone waiting for the same load counts once here, and once each in `rejects_total{reason="room-unavailable"}`. `unknown`: there's no such document, usually because it was deleted. Clients get 4404 and stop |
| `lockstep_sync_compaction_duration_seconds` | histogram | — | Time to replace a document's updates with a snapshot, successful compactions only |
| `lockstep_sync_writers_lost_total` | counter | `reason` | Rooms closed because this server may no longer save them. `superseded`: another server opened the document, expected only during a deploy while there's one server. `deleted`: the document was deleted while open |
| `lockstep_sync_grants_ended_total` | counter | `source` | Ended access this server learned of. `notice`: told by `web`. `check`: found in Postgres, so a notice was lost. `startup`: ended before this server started. Any `check`: see [Access isn't ending at once](#access-isnt-ending-at-once--implemented-77) |
| `lockstep_sync_grant_check_age_seconds` | gauge | — | How long ago the last check for ended access worked. 0 while nobody is connected. Up to 60 is normal; M7 alerts at 5 minutes |
| `lockstep_sync_draining` | gauge | — | 1 while draining |
| `lockstep_sync_messages_received_total`, `lockstep_sync_received_bytes_total` | counter | `type` | Frames and bytes in, by message type. `unparsed`: rejected before decoding (too large, rate-limited, text, malformed) |
| `lockstep_sync_messages_sent_total`, `lockstep_sync_sent_bytes_total` | counter | `type` | Frames and bytes out, including broadcasts |
| `lockstep_sync_rejects_total` | counter | `reason` | `malformed`, `unauthenticated`, `forbidden`, `room-not-found`, `too-large`, `unsupported-version`, `rate-limited`, `slow-consumer`, `room-unavailable` (the document couldn't be loaded), `awareness-rejected` (socket kept), `draining` (upgrade refused) |
| `lockstep_sync_auth_failures_total` | counter | `reason` | The token check's reason, `wrong-room`, `access-ended` (a token from before the person was removed or got another role) or `timeout` |
| `lockstep_sync_closes_total` | counter | `initiator`, `code` | Every close. The hourly check and ended access close with 4401, 4403 or 4404 too, and aren't in `rejects_total`: watch `unauthenticated` and `forbidden` there for bad clients. A client's own code outside Lockstep's and the standard ones is `other` |
| `lockstep_sync_event_loop_lag_{p50,p99,max}_seconds` | gauge | — | Event-loop delay since the **last scrape** (reset on each scrape, so run one scraper) |
| `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, `process_start_time_seconds` | gauge | — | Process health |

Labels only ever take values from fixed lists. No document ID, user ID or client text becomes a label, so clients can't create series.

Useful queries:

- Message rate by type: `sum by (type) (rate(lockstep_sync_messages_received_total[1m]))`
- Connection success: `rate(lockstep_sync_connections_authenticated_total[5m]) / rate(lockstep_sync_connections_opened_total[5m])`
- Rejects: `sum by (reason) (increase(lockstep_sync_rejects_total[5m])) > 0`
- Write latency, p95: `histogram_quantile(0.95, sum by (le) (rate(lockstep_sync_flush_duration_seconds_bucket[5m])))`. The same works for `load_duration_seconds` and `compaction_duration_seconds`. It's an estimate within a bucket, and nothing above 10 s can be told apart
- Damaged documents: `sum by (reason) (increase(lockstep_sync_load_failures_total{reason=~"missing|unreadable"}[5m])) > 0`

## Restore the database · _not operational yet (M8)_

Neon point-in-time restore, tested once and timed (RTO target: under 1 hour). Record the actual RPO of the chosen plan here.

## Rotate room-token signing keys · _implemented (#72)_

`web` signs with one private key. Sync servers accept every public key in `ROOM_TOKEN_PUBLIC_KEYS`, looked up by key ID (`kid`), so the two never have to change at the same moment. Not done on a real deployment yet; `tokens.test.ts` checks that both keys work while they overlap.

1. **Make a key pair** with a new key ID, on a machine you trust. Don't reuse an ID.
2. **Add the new public key to `sync`**, next to the old one: `ROOM_TOKEN_PUBLIC_KEYS='{"<old id>": "<old PEM>", "<new id>": "<new PEM>"}'`. Restart it. Clients get 1012 and reconnect.
3. **Switch `web`:** set `ROOM_TOKEN_KID` and `ROOM_TOKEN_PRIVATE_KEY` together, and redeploy.
4. **Wait 6 minutes.** Tokens last 5 minutes, and the server allows 30 s for clocks that differ.
5. **Remove the old public key** from `sync` and restart it.

If `connection.auth_failed` appears with `unknown-key` after step 3, `sync` doesn't have the new key: put `web` back on the old one, and repeat step 2.

**If the private key has leaked,** anyone who has it can open any document whose ID they know. Remove the old public key from `sync` **first** and restart it, which closes every socket. Then do steps 1 to 3. Nobody can connect in between, and edits wait in the browser.

## Database roles

Migrations create two roles, and grant each what [RFC 0003](rfcs/0003-auth-and-access.md#database-roles) lists. Neither can log in. For a deployment, make a login for each service, and use those in its `DATABASE_URL`:

```sql
CREATE ROLE web_login LOGIN PASSWORD '…' IN ROLE lockstep_web;
CREATE ROLE sync_login LOGIN PASSWORD '…' IN ROLE lockstep_sync;
```

- The owner of the tables runs migrations, and nothing else uses it.
- Locally both services connect as the owner, which is simpler. The tests use the limited roles.
- **`permission denied for table …`** after adding a table: its migration needs a `GRANT`. `roles.integration.test.ts` lists what each role may do, and fails until the new table is in it.

## Alerts · _none yet (M7)_

Each alert gets a section: what it means, what to check first, and how to mitigate.
