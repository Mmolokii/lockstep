import { loadConfig } from "./config.ts";
import { startSyncServer } from "./server.ts";
import { createTokenVerifier } from "./tokens.ts";

const config = loadConfig(process.env);
const server = await startSyncServer({
  ...config,
  verifier: createTokenVerifier(config.publicKeys),
});
// Structured logging arrives with #40; this line is what scripts wait for.
console.log(JSON.stringify({ msg: "listening", port: server.port }));
