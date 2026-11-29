# 0015. Room tokens are JWS compact tokens signed with EdDSA, verified with `node:crypto`

- **Status:** Accepted for M3 and M4. RFC 0003 (#69, M5) confirms this or supersedes it.
- **Date:** 2026-11-29
- **Milestone:** M3

## Context

[ADR 0006](0006-room-token-auth-for-sockets.md) (Proposed) settles the model: short-lived Ed25519-signed tokens sent in the `auth` message, carrying `sub`, `doc`, `role`, `exp` and `jti`, with a `kid` for key rotation. It leaves the token *format* open (JWT or PASETO) for RFC 0003.

The sync server's walking skeleton (#33) has to verify something real now. `verify/README.md` rules out placeholder tokens, because a fake auth path would let `verify viewer-rejected` pass against code production doesn't run.

## Options considered

### JWS compact serialisation with `alg: EdDSA` (RFC 7515, RFC 8037)

- **How:** `base64url(header).base64url(claims).base64url(signature)`.
- **Pros:**
  - The format everyone knows. Tokens can be read with standard tooling.
  - Signing and verifying take about 40 lines with `node:crypto`, and no dependency.
- **Cons:**
  - JWT's history of algorithm-confusion bugs, where a verifier trusts the header's `alg`.

### PASETO `v4.public`

- **Pros:** the algorithm is fixed by the version, so there's no `alg` field to confuse.
- **Cons:**
  - Less tooling.
  - Hand-writing it means implementing its pre-authentication encoding.
  - The library route adds a dependency.

### A library (`jose`)

- **Pros:** well-reviewed, and covers both formats.
- **Cons:** a runtime dependency for two calls that `node:crypto` already provides.

## Decision

JWS compact with EdDSA, implemented in `apps/sync/src/tokens.ts` on `node:crypto` with no dependency.

The verifier never reads the algorithm from the token. It accepts only `alg: "EdDSA"` and rejects everything else, including `none` and HMAC; a test covers the HMAC-with-the-public-key forgery. It also:

- looks keys up by `kid` and accepts only Ed25519 public keys
- checks the signature before it parses any claims
- requires exactly the claim types ADR 0006 lists
- allows 30 s of clock skew on `exp`

Public keys come from `ROOM_TOKEN_PUBLIC_KEYS`, a JSON object mapping key ID to PEM.

## Consequences

- Tests and verify scenarios sign real tokens with a key pair generated per run (`@lockstep/sync/testing`).
- RFC 0003 can switch to PASETO by replacing `tokens.ts`. The protocol treats the token as an opaque string, so nothing on the wire changes.
- `jti` is required but not yet checked against a replay list. ADR 0006 already asks whether a 5-minute lifetime makes one unnecessary.
- **How we'd know this was wrong:** RFC 0003's threat model finds a property JWS can't give us, or `web`'s auth library (M5) makes a different format clearly cheaper to issue.
