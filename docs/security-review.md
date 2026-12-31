# Security review

> **Not reviewed yet.** The full OWASP Top 10 review happens before launch (M8). This file records what's in place today, and the structure the review will follow. Report vulnerabilities privately: see [SECURITY.md](../SECURITY.md).

## Controls in place now

| Control | Status | Where |
|---|---|---|
| CodeQL (security-extended) on every PR and weekly | ✅ | `security.yml` |
| Dependency review on PRs (fail on high) | ✅ | `security.yml` |
| `pnpm audit --audit-level high` on every PR | ✅ | `security.yml` |
| Secret scanning with push protection | ✅ | Repository settings |
| Dependabot alerts and update PRs | ✅ | `.github/dependabot.yml` |
| Actions pinned to SHAs; no untrusted data in `run:`; least-privilege permissions | ✅ | `scripts/workflows.test.mjs` |
| Branch protection (required checks, admins included) | ✅ | [branch-protection.md](branch-protection.md) |
| Raw-message authorisation test (viewer → 4403) | ✅ #103 | `pnpm verify viewer-rejected`, required on every PR by `security.yml` |
| GitHub sign-in: `HttpOnly`, `Secure`, `SameSite` cookies, sessions that can be deleted, no GitHub tokens or IP addresses stored | ✅ #70 | `apps/web/src/lib/auth.integration.test.ts` |
| Signing out deletes shared documents from the browser | ✅ #70 | `e2e/tests/sign-in.spec.ts` |
| Every changing route in `web` checks origin, JSON, session, rate limit, input and role | ✅ #71 | `apps/web/src/lib/change.ts`; `routes.test.ts` fails for a route that skips it |
| Room tokens: signed, five minutes, one document, one role, members only | ✅ #72, #73 | `rooms.integration.test.ts` (web and sync together); `server.integration.test.ts` (bad tokens over real sockets) |
| Each service's database role can do only what it needs; `sync` can't read accounts or sessions | ✅ #72 | `packages/db/src/roles.integration.test.ts`. Deployments must use them ([runbook](runbook.md#database-roles)) |
| Every message checked against the token's role; a viewer can't change a document | ✅ #74 | `viewer.property.test.ts` (random edits and broken frames), `storage.integration.test.ts` (nothing stored) |
| Access checked again every hour, even on an open socket | ✅ #75 | `connection.test.ts` ("the hourly check"); `restart.integration.test.ts` (typing through it) |
| Share links: 128 random bits, stored only as a hash, never sent in a URL; expiry, revoking, and a removed person can't come back by one | ✅ #76 | `links.integration.test.ts` in `packages/db` and `apps/web`; `share-links.spec.ts` checks every address the browser requests |
| Ending access at once: open sockets close, old tokens are refused, and a lost notice is caught within a minute. Notices are signed and can't pass for tokens | ✅ #77 | `members.integration.test.ts` in `apps/web` (real routes, real sync server); `notices.test.ts`; `ended-grants.test.ts`; [ADR 0019](adr/0019-end-access-with-a-signed-notice-and-a-check.md) |
| Only an owner changes roles or removes people, checked again under a lock. A project always keeps an owner | ✅ #77 | `members.integration.test.ts` in `packages/db` (two owners at the same moment) |
| Audit log: every change to a project's members, links and name is recorded in the same transaction, or doesn't happen. `web` can't change or delete entries, and `sync` can't read them | ✅ #80 | `audit.integration.test.ts` and `roles.integration.test.ts` in `packages/db`; `audit-log.spec.ts` (only owners can read it) |
| The deploy's smoke test gets in with GitHub's signed statement, checked for repository, branch, workflow, environment and site. No secret is stored, and its token opens one document that's in no project | ✅ #52 | `smoke.test.ts` and `smoke.integration.test.ts` in `apps/web`; [ADR 0021](adr/0021-let-github-vouch-for-the-smoke-test.md) |
| Strict CSP: a page runs only our own files, and inline code with that response's nonce. Everything else (API answers, files) can load and run nothing | ✅ #78 | `security.spec.ts` injects scripts, handlers, a frame, a link and a style in all three browsers; [ADR 0020](adr/0020-a-nonce-on-every-page-and-no-strict-dynamic.md) |
| CSRF: a request that changes something needs our `Origin` and a JSON body | ✅ #71, checked in #78 | "another site" and "no origin" in `projects.integration.test.ts`; also in `links`, `rooms` and `auth` |
| Input: every body has a strict schema and a size limit. Names from people and from GitHub can't hold invisible or reordering characters | ✅ #71, #78 | `project-input.test.ts`, `names.test.ts`, `auth.integration.test.ts` |
| File paths stay inside the project on Windows, macOS and Linux | 🟡 #78 | The check is built: `file-path.ts`, with a property test. **Nothing takes a path yet**; the file tree (#84) and the zip download must call it |
| STRIDE threat model | ✅ v1 | [RFC 0003](rfcs/0003-auth-and-access.md#threat-model-stride) |

## Review structure (M8)

For each OWASP Top 10 category: what applies to Lockstep, how it's mitigated, how that was verified (test, tool or manual check), findings, and fixes with issue links.

| Category | Applies? | Mitigation | Verified by | Findings |
|---|---|---|---|---|
| A01 Broken access control | | | | |
| A02 Cryptographic failures | | | | |
| A03 Injection | | | | |
| A04 Insecure design | | | | |
| A05 Security misconfiguration | | | | |
| A06 Vulnerable and outdated components | | | | |
| A07 Identification and authentication failures | | | | |
| A08 Software and data integrity failures | | | | |
| A09 Security logging and monitoring failures | | | | |
| A10 Server-side request forgery | | | | |

Use the OWASP list current at review time, and note its version here.
