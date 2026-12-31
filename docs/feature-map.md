# Feature map

Every v1 feature: how a user reaches it, how to drive it without a browser, its status, and the traps that catch people (and agents). Update this file in the same PR that changes a feature.

**Status key:** ⚪ not built · 🟡 in progress · ✅ built and verified. **Verify:** `pnpm verify <scenario>` (exit 0 pass · 1 fail · 2 pending). Where a feature is browser-only, the Playwright test name is given instead.

## Collaboration core

| Feature | How a user reaches it | Drive it | Status | Known traps |
|---|---|---|---|---|
| **Concurrent editing converges** | Two people open the same file and type | `verify sync-two-clients`; server: `apps/sync` integration tests; e2e `shared-room.spec.ts` | ✅ M3: `/scratch?doc=<uuid>` (#46), for members of its project since M5 (#72), and two scripted clients against a real server process (#100) | Same-line concurrent inserts are where naive implementations diverge; the scenario targets exactly that. Interleaving at character level is correct CRDT behaviour, not a bug. |
| **Offline editing and merge** | Lose the network (or press "Simulate offline"), keep typing, reconnect | `verify offline-merge` (#101); e2e `scratch.spec.ts` for editing with the network off | 🟡 M3: merges in the verify scenario; the "Simulate offline" toggle is M6b | IndexedDB is per origin: `localhost:3000` and `127.0.0.1:3000` are different stores. Private windows (notably WebKit) may evict IndexedDB. "Simulate offline" stops the socket, not local persistence. |
| **Honest sync status** | Status indicator in the editor header | Shown in every scenario's output; e2e `status never lies` *(#88)* | ⚪ M3/M6a | "Synced" requires a server `ack` covering local updates. "Saving" is normal for ~500 ms after typing (batched writes). A green dot without an ack is a bug. |
| **Viewer is read-only (server-enforced)** | Open a viewer share link | `verify viewer-rejected`; `viewer.property.test.ts` | ✅ on the server (#74, #103); ✅ share links and a read-only editor (#76), e2e `share-links.spec.ts` | The editor UI being read-only proves nothing; the server must reject raw `update` **and non-empty sync step 2** messages with 4403. A viewer with stale offline edits triggers step 2. |
| **Malformed input never crashes the server** | Not user-facing | `verify malformed-message` (#102); the decoder alone: `pnpm test:fuzz` (protocol fuzz suite, #32) | ✅ M3 | A text frame is malformed (4400). Oversized frames are 4413, not 4400. |
| **Cross-tab sync without a server** | Same file in two tabs (`/scratch`) | e2e `cross-tab.spec.ts`; unit `tab-sync.test.ts`; exit test `m2-exit.spec.ts` | ✅ M2 | BroadcastChannel only works within one origin and one browser profile: `localhost` and `127.0.0.1` are separate, and so are private windows. Messages never leave the browser. With three or more tabs, an edit can arrive before one it depends on, and Yjs 13.6.33 may leave it pending (#131). A tab still holding pending updates after 500 ms asks the others for a repair (#132), so a brief lag is possible but no reload is needed. |

## Identity, projects, sharing

| Feature | How a user reaches it | Drive it | Status | Known traps |
|---|---|---|---|---|
| Sign in with GitHub, and sign out | "Sign in with GitHub" on the home page | `apps/web` integration tests; e2e `sign-in.spec.ts` | ✅ M5 (#70) | Off until its settings are in `.env` ([runbook](runbook.md#sign-in-with-github-locally)). Signing out deletes shared documents from the browser, but keeps the plain `/scratch` one. One GitHub OAuth app allows one callback URL. Preview deploys need their own approach (#82). |
| Projects and members | Sign in, then create one on the home page | `apps/web` and `packages/db` integration tests; e2e `projects.spec.ts` | 🟡 M5: create, list, open and rename (#71). Inviting is by share link (#76). Roles, removing and leaving (#77). Deleting (#79): `deletion.integration.test.ts` in `packages/db`, `delete-project.integration.test.ts` in `apps/web`, e2e `delete-project.spec.ts` | Membership is checked server-side on every request, not only in the UI. A project you aren't in answers 404, exactly like one that doesn't exist. |
| Opening a project's document | "New shared document" on `/scratch`, or a project's Documents list | `apps/web` `rooms.integration.test.ts` (real routes, real sync server); e2e `shared-room.spec.ts` | ✅ M5 (#72) | The token names one document and one role, decided by the document's own project. A document that was deleted closes with 4404 and can't come back. |
| Share links (editor / viewer) | A project's page → Share links (owners only); the link opens `/join` | `packages/db` and `apps/web` `links.integration.test.ts`; e2e `share-links.spec.ts` | ✅ M5 (#76) | Only a hash is stored, so a lost link can't be looked up, only revoked and replaced. The secret is after the `#`: never move it to a path or query. A link can raise a role that came from a link, but never changes one an owner chose. |
| Revoke access | Share links → Revoke, or remove a member | `members.integration.test.ts` in `packages/db` and `apps/web`; `notices.test.ts`; e2e `members.spec.ts`, `share-links.spec.ts` | ✅ M5 (#76, #77) | Pushed: the socket closes with 4403 immediately, and the old token is refused. If the notice is lost, a check in Postgres closes it within a minute. A new way of ending access must go through `endGrants`. |
| Audit log | A project's page → Audit log (owners only) | `audit.integration.test.ts` in `packages/db` and `apps/web`; e2e `audit-log.spec.ts` | ✅ M5 (#80). Restoring a version is added in M6b | Anything new that changes a project's members, links or name must call `record` in the same transaction, after locking the project, and be added to "stops every change it can't record". `details` takes roles and IDs only. |

## Editing experience

| Feature | How a user reaches it | Drive it | Status | Known traps |
|---|---|---|---|---|
| Code editor (~10 languages, themes, shortcuts) | `/scratch` (files from M6a) | `packages/editor` unit tests; e2e `scratch.spec.ts` | ✅ M2 | Language is chosen by file extension; unknown extensions are plain text. Each grammar is a lazy chunk: offline before it has loaded, the file shows as plain text. Escape then Tab leaves the editor. |
| Local persistence (reload, offline) | `/scratch`: type, reload, or go offline | e2e `scratch.spec.ts` (reload; offline edit then reload) | ✅ M2 | Stored per origin and per browser profile (IndexedDB). An offline *reload* needs a service worker, which isn't planned for v1; editing in an already-open page works offline. |
| Collaborative file tree | Sidebar: new, rename, move, delete | e2e *(M6a)*; property test (#85) | ⚪ M6a | Content is keyed by file ID, not path: a rename touches only the tree doc. Rename-versus-delete races follow ADR 0011. |
| Live cursors and selections | Visible when others are in the file | e2e *(M6a)* | ⚪ M6a | Every cursor shows colour **and** name; never colour alone (accessibility). |
| Presence bar | Avatars in the header | e2e + axe *(M6a)* | ⚪ M6a | Awareness is ephemeral and never persisted; a reload drops and re-adds presence. |
| Follow mode | Click a collaborator's avatar | e2e *(M6b)* | ⚪ M6b | Any local navigation ends follow mode, by design. |

## History and export

| Feature | How a user reaches it | Drive it | Status | Known traps |
|---|---|---|---|---|
| Version history and diff | History panel | e2e *(M6b)* | ⚪ M6b | Yjs garbage-collects deleted content, so versions are explicit snapshots, not replays of the log (ADR 0003). |
| Restore a version | History → Restore (per file) | e2e *(M6b)* | ⚪ M6b | Restore is a **new** update applied on top, never a rewind. It's per file; restoring a whole project isn't atomic. |
| Download as zip | Project menu → Download | e2e *(M6b)* | ⚪ M6b | Built from current document state, not from the last snapshot. |

## Reviewer demo controls

| Feature | How a user reaches it | Drive it | Status | Known traps |
|---|---|---|---|---|
| Simulate offline | Devtools panel toggle | `sync-client.simulateOffline()` (#45): unit tests, and the real-server test in `packages/sync-client` | 🟡 hook built (#45); the toggle is M6b | Closes the socket and blocks reconnects; local edits and IndexedDB keep working. |
| Added-latency slider (0–2,000 ms) | Devtools panel | `sync-client.setArtificialLatency()` (#45): unit tests, and the real-server test in `packages/sync-client` | 🟡 hook built (#45); the slider is M6b | Applied client-side to both directions, frames kept in order. At the 2,000 ms maximum a heartbeat round trip is 4 s, inside its 10 s timeout. It doesn't change server metrics, so don't benchmark with it on. |
| Sync devtools panel | Keyboard shortcut | e2e *(M6b)* | ⚪ M6b | Shows message types and sizes, **never contents**. |

## Operations

| Feature | How it's reached | Drive it | Status | Known traps |
|---|---|---|---|---|
| Documents survive a restart | Not user-facing | Exit test (#184) and crash tests (#66) in `packages/sync-client`; outage test (#65) in `apps/sync` | ✅ M4 | Close every tab first: an open tab, or a browser's own copy (IndexedDB), would refill the document and hide a loss. |
| Environment check | — | `verify doctor` | ✅ | Port checks fail if a dev server is already running. That's correct, not flaky. |
| Deployed environment works | After each deploy, before production | `verify smoke`; its failures in `smoke.test.ts` | 🟡 M3.5: built and required on every PR (#52); nothing is deployed yet | Opens a real document with a token GitHub vouched for ([ADR 0021](adr/0021-let-github-vouch-for-the-smoke-test.md)). Signing in isn't covered. |
| Zero-downtime deploys | Merge to `main` | Drill in #53; drain tested in `apps/sync` (SIGTERM against a real process) | 🟡 M3: drain built (#38); deploy drill M3.5 | Drain closes with 1012 and clients reconnect with jitter. A 1006 during a deploy means the drain didn't run. |
| Horizontal scaling | — | Chaos test *(M7)* | ⚪ M7 | Pub/sub is at-most-once; state-vector reconciliation repairs drift (ADR 0007). |
