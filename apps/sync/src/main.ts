import { loadConfig } from "./config.ts";
import { startSyncServer } from "./server.ts";
import { createTokenVerifier } from "./tokens.ts";

const config = loadConfig(process.env);
const server = await startSyncServer({
  ...config,
  verifier: createTokenVerifier(config.publicKeys),
});
// Structured logging arrives with #40; these lines are what scripts wait for.
const log = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));
log({ msg: "listening", port: server.port });

// A deploy sends SIGTERM: drain, then exit before the platform's kill timeout (#38).
const stop = async (signal: NodeJS.Signals) => {
  if (server.isDraining()) return;
  log({ msg: "draining", signal, budgetMs: config.drainBudgetMs });
  const result = await server.drain(config.drainBudgetMs);
  log({ msg: "drained", ...result });
  process.exit(0);
};
process.on("SIGTERM", (signal) => void stop(signal));
process.on("SIGINT", (signal) => void stop(signal));
