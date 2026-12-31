# 0021. Let GitHub vouch for the deploy's smoke test

- **Status:** Accepted
- **Date:** 2026-12-31
- **Milestone:** M3.5 (#52; #81 depends on it)

## Context

A smoke test runs between staging and production, and again after production. It has to open a document on the deployed sync server, edit it and see the edit saved. The sync server lets in only room tokens signed by `web` ([ADR 0006](0006-room-token-auth-for-sockets.md)), and `web` gives those only to signed-in project members.

The setup mistake most likely to break a deployment is `web` signing with a key the sync server doesn't have. Then no document opens for anyone, while every health check stays green. The smoke test has to catch that.

## Options considered

### `web`'s signing key as a GitHub secret

- **Pros:** nothing to build. It checks that the keys match.
- **Cons:** the key opens every document whose ID is known, and it would sit in a second place, readable by anything that runs in the deploy job.

### A separate key that the sync server accepts for one document

- **Pros:** a leak exposes only a test document.
- **Cons:** `web`'s key isn't used, so a mismatch passes the test. The sync server gets a second way in, and there's a long-lived secret to rotate.

### The session of a test user

- **Pros:** the closest to what a person does.
- **Cons:** sessions end after 7 days, and a new one needs a sign-in on GitHub by hand. It's a login, stored in CI.

### GitHub's ID token, exchanged for a room token

GitHub Actions signs a short statement of which repository, branch, workflow and environment is running (OpenID Connect).

- **Pros:** nothing stored. `web` signs the token as it does for people, so a key mismatch fails the test. The sync server doesn't change.
- **Cons:** a public endpoint that gives out a token, so what it checks has to be right. A deploy needs GitHub's keys to be reachable.

## Decision

**`POST /api/smoke/token` on `web` takes GitHub's ID token and returns a room token for one test document.** It's off (404) unless `SMOKE_ENVIRONMENT` and `SMOKE_REPOSITORY_ID` are set.

- **What has to match:** GitHub's signature (RS256 only), issuer and dates; the audience, which is this site's own origin, so a proof for staging is worth nothing at production; the repository's numeric ID, which survives a rename and can't be taken over; `refs/heads/main`; `deploy.yml`; the environment; and a push or a manual run. The `sub` claim isn't used: its format depends on when a repository was made.
- **The document** is in no project, so no person can open it. Its ID comes from `web`'s secret, because someone who could guess it could make a document with that ID first.
- **`jose` checks the signature.** better-auth already brings it in. Doing it by hand would mean writing the key fetching, caching and refetch limit ourselves.
- **Both apps say which commit they run** (`LOCKSTEP_RELEASE`), so the test also catches a deploy that didn't take. Sync says it in `/healthz`; the repository is public, so a commit ID gives nothing away.

## Consequences

- **`verify smoke` needs no secret,** only `id-token: write`. Any step in the deploy jobs could ask GitHub for the same statement, and would get access to the test document.
- **Locally and on pull requests** `verify smoke` runs the production build of `web` and a real sync server, with test keys in place of GitHub's. They're put there from outside the app, which has no setting for another issuer.
- **A missing setting fails the deploy.** If any `SMOKE_` variable is there, even empty, the test never falls back to a local copy.
- **If GitHub's keys can't be fetched, the deploy stops** before production.
- **Renaming `deploy.yml` or `main` needs a change in `web` first.** A test fails if the workflow `web` names doesn't exist.
- **Not covered:** signing in with GitHub, and pages behind a sign-in. Changes to those need a check by hand on staging.
- **The document keeps a little history from each run.** Compaction (#62) keeps it small.
- **How we'd know this was wrong:** a deployment passes the smoke test while people can't open documents, or deploys often stop because of GitHub's keys.
