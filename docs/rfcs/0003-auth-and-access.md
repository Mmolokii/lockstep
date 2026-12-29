# RFC 0003: Auth and access model, with threat model v1

- **Status:** Accepted
- **Date:** 2026-12-28
- **Issue:** #69
- **Epic / milestone:** E5 / M5

## Summary

This RFC defines who can do what in Lockstep, how the sync server knows, and how access is taken away.

The main decisions:

1. **Everyone signs in with GitHub.** A share link also needs a sign-in.
2. **Three roles per project:** owner, editor and viewer.
3. **Each person's access has an ID, the *grant*.** Room tokens carry it. Ending access kills that ID for good, so a token issued earlier stops working too.
4. **`web` tells the sync server directly** when access ends, with a signed HTTP request. The same fact is stored in Postgres, and the sync server checks there every 60 s in case the request was lost. Redis isn't needed for this.
5. **Every socket re-authenticates at least once an hour.** Today a socket never does.
6. **Share links carry their secret after the `#`,** which browsers don't send to servers.

It also contains the first STRIDE threat model.

## Motivation

M5 is done when a viewer link is read-only because the *server* enforces it, and revoking a link disconnects that person at once (BUILD_PROMPT §0, item 4).

[ADR 0006](../adr/0006-room-token-auth-for-sockets.md) proposed the outline: a 5-minute signed token, sent in the first message, and pushed revocation. Checking it against what's built turned up three gaps:

- **A closed socket can come straight back.** Revocation closes it with 4403, but the token it used stays valid for up to 5 more minutes (plus 30 s of tolerated clock difference). An honest client stops at 4403. A modified one reconnects.
- **A socket outlives its token.** The token is checked once. I tested this on the current server: a socket opened just before its token expired kept editing afterwards. So if a revocation notice is lost, access lasts as long as the socket.
- **`web` can't reach Redis.** ADR 0006 pushes revocations through a Redis channel, but [ADR 0010](../adr/0010-hosting-fly-johannesburg.md) keeps Redis on Fly's private network, and `web` runs on Vercel.

## Goals and non-goals

**Goals:**
- One place that decides a person's role, and one test that covers every role and action.
- Access ends within 1 s normally, and within a known time when something fails.
- A stolen database copy, log or old token gives as little as possible.

**Non-goals:**
- Guests without an account, organisations, teams, and per-file permissions.
- Email invitations.
- Hiding what someone already saw. A person who had access may have copied everything.
- Protection from the hosting providers, or end-to-end encryption.

## Design

### Trust boundaries

```
 Browser (untrusted) ──HTTPS + session cookie──▶ web (Vercel) ──▶ Postgres (as lockstep_web)
     │                                             │
     │ WebSocket, room token                       │ HTTPS, signed "access ended" notice
     ▼                                             ▼
   sync (Fly) ◀────────────────────────────────────┘ ──▶ Postgres (as lockstep_sync)
```

- **The browser** is never trusted for a role, an ID or a document's state.
- **`web`** decides access. It holds the signing key and the session secret.
- **`sync`** enforces it. It holds only public keys, and can't read users, sessions or share links.
- **GitHub** is trusted to say who someone is, and for nothing else.

### Signing in

better-auth 1.7 with GitHub as the only method, and sessions in Postgres. I ran 1.7.32 against a fake GitHub to see what it does by default:

| | Default | Lockstep |
|---|---|---|
| Session cookie | `__Secure-` prefix, `HttpOnly`, `Secure`, `SameSite=Lax`, 7 days | Keep |
| OAuth | PKCE (S256), and a `state` cookie | Keep |
| POST with a cookie and a foreign or missing `Origin` | 403 | Keep |
| GitHub's access token | Stored in plain text | **Never stored.** Lockstep has no use for it after sign-in |
| IP address and user agent | Stored with each session | **Not stored** |
| Session cache in a cookie | Off | Keep off. With it, a deleted session would still work for a while |
| Email and password | Off | Keep off |
| Email address | Stored | **Not asked for.** better-auth needs one, so it gets a made-up one from the GitHub ID that can't receive mail |
| Renewing the session | Once a day | Off. A session ends 7 days after signing in |
| Matching accounts by email | On | **Off.** One GitHub account is one user, so a reused email address can't open someone else's account |
| Other routes, such as editing a profile | Reachable | **404.** Only starting a sign-in, GitHub's callback and signing out are |

Dropping the token and the IP address uses better-auth's `databaseHooks`. The tables also have a `CHECK` that those columns stay empty, so a mistake makes sign-in fail instead of storing them.

The session token is in the database as it is, not hashed. The cookie also needs an HMAC made with `BETTER_AUTH_SECRET`, so a stolen database copy alone can't be used to sign in.

**Scopes:** none. Lockstep reads only what's public on a GitHub profile: the ID, username, name and picture address. (This RFC first planned `read:user` and `user:email`; #70 found that neither is needed.)

**Keep it patched.** Better Auth had [a security release with 12 advisories in November 2026](https://vercel.com/kb/bulletin/better-auth-november-2026-security-release), fixed in 1.7.16. Lockstep uses no plugins, which keeps the exposed surface small. `pnpm audit` and Dependabot already run on every PR.

### Roles

| Action | Viewer | Editor | Owner |
|---|:---:|:---:|:---:|
| Read files, presence and history; download the zip | ✓ | ✓ | ✓ |
| Show their own cursor | ✓ | ✓ | ✓ |
| Edit, create, rename, move and delete files | | ✓ | ✓ |
| Restore a version | | ✓ | ✓ |
| Leave the project | ✓ | ✓ | ✓ ¹ |
| See the member list | ✓ | ✓ | ✓ |
| Create and revoke share links | | | ✓ |
| Change roles, remove members | | | ✓ |
| Rename or delete the project; read the audit log | | | ✓ |

¹ Not the last owner. A project always has at least one. The check locks the project's row, so two owners can't leave at the same moment.

- **Room tokens only know `editor` and `viewer`.** An owner gets `editor`: every other owner right is used through `web`.
- **`web` has one function that answers "may this person do this?",** `can(role, action)`. Every route uses it, and a test goes through the whole table.
- **No access looks the same as not existing.** Both are 404, so IDs can't be tested.

### Data model

```sql
projects        (id, name, created_at)
project_members (grant_id primary key, project_id, user_id, role, link_id null, created_at,
                 unique (project_id, user_id))
project_blocks  (project_id, user_id, created_at, primary key (project_id, user_id))
share_links     (id, project_id, role, token_hash unique, created_by, created_at, expires_at null)
ended_grants    (grant_id primary key, reason, ended_at)
audit_log       (id, project_id, actor_id, action, target_type, target_id, details, created_at)
documents       + project_id null, kind null ('tree' | 'file')
```

- Everything with a `project_id` is deleted with the project, except `audit_log`, which has no foreign key.
- **`ended_grants` has no foreign key either.** It has to outlive the project whose access it ended. Rows are deleted after a day.
- `documents.project_id` starts nullable, because migrations only add. A document without a project gets no token. better-auth adds its own tables.
- `share_links` differs from BUILD_PROMPT §5.6: a revoked link is deleted instead of marked, and the audit log records it.

### Grants

A grant is one person's current access to one project. Its ID changes whenever that access does:

| What happens | Members table | `ended_grants` reason | Open sockets close with | Then the client |
|---|---|---|---|---|
| Removed, left, or their link was revoked | Row deleted | `removed` | 4403 | Stops, shows "access removed" |
| Role changed | Same row, new `grant_id` and role | `changed` | 4401 | Fetches a new token and carries on in the new role |
| Project deleted | Rows deleted | `deleted` | 4404 | Stops |

The change, the `ended_grants` rows and the audit entry are written in one transaction.

This is what closes the first gap. A token names a grant, and an ended grant never comes back: someone who is added again gets a new ID. So the sync server doesn't have to compare times from two clocks to know whether a token is older than a removal.

### Room tokens

`POST /api/rooms/:docId/token` returns `{ token, url }`. It needs a session, finds the document's project, and reads the caller's role. It replaces the anonymous endpoint (#149).

```json
{ "sub": "<user id>", "doc": "<document id>", "role": "editor", "grant": "<grant id>",
  "exp": 1798442000, "jti": "<uuid>" }
```

- **Format:** JWS with EdDSA, as in [ADR 0015](../adr/0015-room-tokens-jws-eddsa.md). The threat model found nothing it can't do, so this RFC confirms it. **`grant` is new and required.** The wire protocol doesn't change: a token is an opaque string to it.
- **`typ` is checked.** Room tokens say `JWT`, and notices (below) say `lockstep-ended+jwt`. Both are signed with the same key, so neither may pass for the other.
- **Lifetime:** 5 minutes, only for connecting. The client already fetches a token for each attempt.
- **No replay list for `jti`.** Someone who can steal a token within its 5 minutes can also use it first. The token travels only over TLS, in a body or a message, and its grant can be ended. `jti` stays for the logs.
- **Rotation:** give `sync` the new public key, switch `web` to the new private key, wait 6 minutes, then remove the old key from `sync`. #72 writes the runbook steps.

### On the sync server

1. **Connecting:** verify the token, check that it's for this room, then check that its grant hasn't ended. If it has, close with the code for its reason. A document may still be loading when a notice arrives, so the check runs again when the socket enters the room.
2. **Every message:** the role is checked as it is today. A viewer who sends an update, or a step 2 with content, is closed with 4403, and nothing is applied. This is already built (#33); #74 and #103 test it as an attacker would.
3. **Once an hour:** close the socket with 4401 (`SYNC_MAX_SESSION_MS`, 1 hour, with up to 10% taken off at random so clients don't all reconnect together). The client fetches a new token and reconnects, and `web` checks the session and role again. The server first saves what the room holds, so an outage of Postgres doesn't cut people off. It doesn't wait for edits made after that, or someone who never stops typing would never be checked. They stay pending in the browser and go out when it reconnects.
4. **Unknown documents:** close with 4404. Loading no longer creates a document, so a deleted one can't come back.

**Creating documents:** `PUT /api/projects/:id/documents/:docId`, for editors. The client picks the UUID, so a file can be created offline and registered later. Repeating the request is harmless. An ID that belongs to another project is refused (409). Naming another project's document in a file tree gives nothing, because the token endpoint uses the document's own project.

### Ending access

```
 owner        web                         Postgres                 sync
   │ remove    │                             │                       │
   ├──────────▶│ delete member, add          │                       │
   │           │ ended_grants, audit ───────▶│ commit                │
   │           │ signed notice: grant IDs, reason ──────────────────▶│ remember the grants,
   │           │◀──────────────────────────────────────────── 204 ───┤ close their sockets
   │◀── done ──┤                             │                       │
   │           │                             │◀── every 60 s: what ended recently? ──┤
```

**The notice:** `POST /internal/ended-grants` on the sync server's public port. The body is a JWS holding grant IDs, a reason, and a 60 s expiry. It is signed with the room-token key, so no new secret is needed. Repeating one does nothing new, so replay isn't a risk. The body is limited to 64 KiB, checked before anything else; `web` splits a larger change into several notices.

`web` sends it after the commit and waits for up to 2 s. If that fails, the removal still stands. The page says "Access removed. Open sessions close within a minute."

**The check every 60 s** reads `ended_grants` from a minute before the last successful check. At startup it reads the last 10 minutes. The server refuses to open rooms (1013) until that first read works, but a new server can't load a document without Postgres anyway.

**Remembering:** ended grants stay in memory for 10 minutes. Every token that names them has expired by then.

| What fails | Access ends within |
|---|---|
| Nothing | 1 s (tested in #77) |
| The notice is lost | About 60 s |
| The sync server restarts | At once: sockets are gone, and the first read has the grant |
| The sync server can't reach Postgres either | The hour, unless rooms have unsaved edits |
| Postgres is down for everyone | The removal itself fails, and the owner sees an error |

**Ending a session** (signing out, or deleting it) isn't a grant change. The browser closes its own sockets when it signs out. A socket opened elsewhere with a stolen session lasts until the hourly check.

**With several servers (M7),** a notice reaches one of them, which passes it to the others over Redis. The 60 s check runs on each, so a lost message costs a minute at most.

### Share links

`https://<web>/join#<secret>`, where the secret is 128 random bits in base64url.

- **After the `#`:** browsers don't send that part to servers, so it can't end up in access logs or `Referer` headers. The page reads it, removes it from the address bar, and posts it in a body. It also keeps it in `sessionStorage` while the person signs in, because the trip to GitHub would lose it.
- **Stored as SHA-256.** A slow password hash protects guessable secrets, and 128 random bits aren't guessable. The link is shown once; an owner who loses it makes a new one.
- **Joining needs a click.** The page first shows the project's name and the role. Otherwise, any page could add a visitor to a project.
- **Roles:** editor or viewer, never owner. **Expiry** is optional. It stops new people from joining, and doesn't remove those who did.
- **Joining creates a member,** with `link_id` saying which link. **Revoking the link removes everyone still tied to it.**
- **An owner's choice wins.** Once an owner sets someone's role, the row loses its `link_id`: no link can change that role, and revoking the link doesn't remove them. For others, opening a second link can raise their role but not lower it.
- **A removed person can't use a link to come back.** Removing someone adds a row to `project_blocks`, and joining checks it. An owner can lift it. This stops an account, not a person: someone with a second GitHub account and the link can return, so the remove dialog offers to revoke the link too.

**A link that doesn't work gives one answer,** a 404, whether it's wrong, expired, revoked or not for this person. Creating, joining and revoking lock the project's row, so nobody can join by a link while it's being revoked (#76).

There are no email invitations, so nobody can use Lockstep to find out who has an account.

### Requests that change something

Every such route in `web` goes through one wrapper, which:

1. refuses an `Origin` other than its own, or none;
2. requires `application/json`;
3. finds the session, or answers 401;
4. applies the rate limit;
5. parses the body with Zod;
6. checks `can(role, action)`.

A test lists the route files and fails for one that doesn't use it.

**Rate limits** are counted in Postgres, since Vercel functions share no memory:

| | Limit |
|---|---|
| Room tokens | 120 a minute per user |
| Joining by link | 10 a minute per user, and 10 for looking at one first |
| Revoking links | 30 a minute per user |
| Creating projects, links and documents | 60 an hour per user |
| Renaming a project | 30 a minute per user |
| Sign-in | better-auth's own (3 every 10 seconds per IP address), counted in Postgres. The address is stored only as an HMAC |

**Size limits:** 20 projects per owner, 200 documents and 20 share links per project. All these numbers are design choices, not measurements.

### Audit log

| Recorded | Actions |
|---|---|
| Projects | created, renamed, deleted |
| Members | joined (and by which link), left, removed, role changed, unblocked |
| Links | created, revoked |
| History | version restored (from M6b) |

Each entry has the actor, action, target and time. `details` holds only roles and IDs: **no names, document contents, IP addresses or link secrets.** Sign-ins and edits aren't recorded. Only `INSERT` and `SELECT` are granted to `web`, so a bug there can't rewrite history. Entries are kept for a year, which the privacy notice (M8) has to state.

### Database roles

| Role | May |
|---|---|
| `lockstep_migrator` | Change the schema. Used only by the deploy |
| `lockstep_web` | Read and write users, sessions, projects, members, links, blocks and `ended_grants`; add to and read `audit_log`; create, read and delete documents |
| `lockstep_sync` | Read and update `documents`; read, add and delete updates and snapshots; read `ended_grants`. **Nothing else** |

A compromised sync server could read and change documents. It couldn't read sessions or emails, sign tokens, or give anyone access.

### Copies in the browser

Every browser keeps a full copy of the documents it opened, in IndexedDB.

- **Signing out deletes them.** If some edits aren't saved yet, the page says so first. Otherwise the next person at a shared computer could read them.
- **Losing access** (4403) makes the page read-only and offers a download of that person's unsaved edits, then deletes the copy.
- Neither works against someone who wants to keep a copy.

## Threat model (STRIDE)

**What we protect:** document contents (people paste secrets into code), sessions, room tokens, share links, the signing key, the audit log, and availability.

**Who we protect it from:** a stranger; someone with a link; a viewer or editor who goes further than their role; a former member; another website open in the same browser; someone with a copy of the logs or the database; a compromised sync server.

| # | Threat | Defence | Verified by |
|---|---|---|---|
| **S1** | Forged room token | EdDSA, fixed algorithm, `typ` checked | `tokens.test.ts`; #73 |
| **S2** | Token for one room used in another | `doc` must match the room → 4403 | #73 |
| **S3** | Stolen session cookie | `HttpOnly`, `Secure`, strict CSP; sessions can be deleted | #70, #78 |
| **S4** | Another site acts as the user | `Origin` check, `SameSite=Lax`, JSON only. A WebSocket carries no cookie rights, so another site gains nothing by opening one | #78 |
| **S5** | Fake "access ended" notice | Signed, own `typ`, 60 s expiry | #77 |
| **T1** | Viewer sends raw edits, or edits inside a sync step 2 | Checked on every message, before anything is applied | #74, `verify viewer-rejected` (#103) |
| **T2** | Editor writes into another project's document | Token per document; role from the document's own project | #72 |
| **T3** | Removed member keeps editing | Notice, 60 s check, ended grants refused, hourly re-authentication | #77 |
| **T4** | File name such as `../../x` escapes the zip, or runs as HTML | Validated on input, checked again when read from the tree (other browsers write it) and when the zip is made, escaped on output | #78 (the check), #84 (the file tree) |
| **R1** | "I didn't remove her" | Audit entry in the same transaction as the change; `web` can't edit entries | #80 |
| **I1** | Guessed or leaked share link | 128 random bits, after the `#`, hashed, revocable | #76 |
| **I2** | Secrets in logs | IDs and sizes only; tokens never in a query string or path | Log tests in `apps/sync`; #76 |
| **I3** | Stolen database copy | Link secrets hashed; GitHub tokens never stored; sessions need a separate secret. **Documents are readable** | #70, #76 |
| **I4** | Finding out which projects or people exist | 404 for both cases; no invitations by email or name | #71, #72 |
| **I5** | Next person at a shared computer | Signing out deletes local copies | #70 |
| **I6** | Error reports that contain contents or link secrets | Sentry gets no bodies or document text, and loads after the `#` part is removed | #54 |
| **D1** | Flood of messages, huge documents, slow readers | Limits from RFC 0001, on every socket | Built (#35, #36) |
| **D2** | Flood of sockets that never authenticate | Closed after 5 s. **No limit per address yet** | M7 load test |
| **D3** | Filling the database | Sign-in needed, limits on projects, documents and size. **A determined user can still fill it** | #71 |
| **E1** | Viewer or editor calls an owner's API | `can(role, action)` in every route | #71 |
| **E2** | Editor link turned into an owner, or a lowered role raised by a link | Links never give owner; an owner's choice wins over links | #76 |
| **E3** | Compromised sync server | Public keys only, and a database role that can't see accounts | #72 |

### Risks we accept for v1

1. **A former member keeps what they already had.** No design prevents it.
2. **A stolen session can keep a socket open for up to an hour** after the session is deleted.
3. **A determined user can fill the database.** 20 projects × 200 documents × 4 MiB is far more than the free plan's 1 GB. Billing alerts (#55) are the warning. This has to be looked at again before launch (M8).
4. **No limit on sockets per address.** Offices and universities share addresses, so the number has to come from the M7 load test.
5. **An editor can delete every file's contents.** Version history (M6b) is the remedy.

## Alternatives considered

### Checking access in Postgres on every connection

Nothing to push for new connections, and no token could be too old. But it adds a round trip to Frankfurt to every connection, and during a Postgres outage nobody could rejoin an open room, which works today (#65). Sockets that are already open would still need a push.

### `LISTEN` / `NOTIFY` in Postgres

No HTTP request between the two services, and the message is sent exactly when the change commits. But Neon [ends all listeners when it scales to zero](https://neon.com/guides/pub-sub-listen-notify), and its free plan always does that after 5 idle minutes. The sync server would have to keep reconnecting and catching up, which wakes the database each time.

### Redis from `web`

ADR 0006's plan. It means putting Redis on the public internet, or adding a relay on Fly. A relay is what the sync server's endpoint already is.

### Very short tokens, and closing sockets when they expire

Needs no revocation channel. But it reconnects everyone every few minutes, and access would still last minutes after a removal, where the spec wants it ended at once.

### Comparing the token's issue time with the time of removal

Needs no grant IDs. But the two times come from different machines, so someone removed and added again within the allowed clock difference would be locked out, or a fresh token would slip through.

### Guests who open a link without signing in

Easier for someone who only wants a look, such as a reviewer. But presence and the audit log would have no name to show, blocking someone would mean nothing, and anonymous sign-up opens the door to abuse. Almost everyone who would open a code editor has a GitHub account. Grants leave room for guests later.

### Auth.js, or writing our own sign-in

BUILD_PROMPT chose better-auth. It passed the checks above with two settings changed. Writing OAuth and sessions by hand would teach a lot, but it isn't what Lockstep is about, and mistakes there are costly.

## Failure modes and operability

| Failure | What people see | Recovery |
|---|---|---|
| `web` is down | Open rooms work. New connections, and sockets at their hour, wait as "Offline" and keep local edits | Clients retry |
| GitHub is down | No new sign-ins; existing sessions work | None needed |
| `sync` doesn't answer the notice | "Open sessions close within a minute" | The 60 s check |
| Signing key leaked | Anyone holding it can open any document whose ID they know | Rotate at once: remove the old public key from `sync` first, then restart it to close every socket |

**New metrics:** `lockstep_sync_grants_ended_total{source="notice"|"check"|"startup"}`, the age of the last successful check (`lockstep_sync_grant_check_age_seconds`), and sockets closed at their hour. A rising `check` count means notices are being lost. **Alert (M7):** no successful check for 5 minutes.

## Testing and verification

| Claim | Test | Issue |
|---|---|---|
| Missing, expired, wrong-room, forged and wrong-`typ` tokens are refused | Real sockets | #73 |
| A viewer can't change a character | Raw update and step 2 frames: 4403, and the state vector and deletions are unchanged | #74, #103 |
| Every role and action | The whole roles table in one test; each route also tests every role as it's added | #71 onwards |
| Revoked → closed within 1 s | Real `web` route, real sync server | #77 |
| **An old token doesn't get back in** | Reconnect with the same token after 4403. Must fail with the grant check removed | #77 |
| Lost notice → closed by the 60 s check | Block the endpoint, with a short interval | #77 |
| A role change carries on without losing edits | Demote and promote someone who is typing | #77 |
| A session longer than an hour | Short `SYNC_MAX_SESSION_MS`; nothing lost, no error shown | #75 |
| A removed person can't rejoin by link | API test | #76 |
| Deleting a project leaves nothing | No rows remain, with a room open during the delete | #79 |
| `lockstep_sync` can't read sessions | Connect with that role and try | #72 |

## Rollout and compatibility

- **Database:** new tables and nullable columns only. Nothing is deployed yet, so no real documents lack a project. Local ones without a project can't be opened any more.
- **Tokens:** `sync` and `web` change together, because `grant` is required and the anonymous endpoint goes away in the same step (#72, #149). `/scratch` stays as it is for one browser. "New shared document" there needs a sign-in, and creates a project with one file.
- **The protocol version stays 1.** 4401 gains two reasons ("access changed" and "session too old") with the same client behaviour. #77 and #75 add them to `docs/protocol.md`.
- **The sync client needs one change** (#75): a failed token request used to mean "retry", always. Now a 404 means "stop, access removed", and a 401 "stop, signed out".
- **Rollback:** going back to the previous version needs the anonymous endpoint, so it's only safe before real users arrive.

**Order:** #70 → #71 → #72 with #149 and #73 → #74 with #103 → #75 → #76 → #77 → #78, #79 and #80. The staging environment (#81) and the preview-deploy spike (#82) need the hosting accounts from M3.5.

## Open questions

1. **Is one hour right for re-authentication?** It bounds the damage of a stolen session, and costs each open tab one short reconnect. **Answered in #75: yes.** Over 492 reconnects to a local server with Postgres, the gap was 245 ms at the median and 504 ms at most (Apple M4, 20 clients, documents of 50 KB, tokens signed locally, so without a network or `web`). Up to 500 ms of it is the client's random wait; connecting and syncing took 10 ms at most. Typing carries on meanwhile.
2. **Does the 60 s check keep Neon awake?** Yes, whenever anyone is connected. **Built that way in #77:** it checks only while there are open sockets, so an idle system still sleeps. Watch the cost with #55.

## Decisions to record

- **ADR 0006,** revised to match this RFC and accepted once built (#72).
- **ADR 0015** is confirmed.
- **[ADR 0019](../adr/0019-end-access-with-a-signed-notice-and-a-check.md)** for ending access: grants, the signed notice, and the check in Postgres (#77).
