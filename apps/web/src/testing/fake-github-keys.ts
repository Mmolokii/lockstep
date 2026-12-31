/**
 * Serves a test's own keys where GitHub publishes the ones it signs workflow
 * proofs with. `verify smoke` loads it into `next start` with `node --import`,
 * so the app has no setting that could make it trust another issuer.
 */
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  return url === "https://token.actions.githubusercontent.com/.well-known/jwks"
    ? new Response(process.env.FAKE_GITHUB_JWKS, {
        headers: { "content-type": "application/json" },
      })
    : real(input, init);
};
