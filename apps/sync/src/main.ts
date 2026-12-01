import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { startSyncServer } from "./server.ts";
import { createTokenVerifier } from "./tokens.ts";

const config = loadConfig(process.env);
const log = createLogger({ level: config.logLevel });
const server = await startSyncServer({
  ...config,
  verifier: createTokenVerifier(config.publicKeys),
  logger: log,
});
// Scripts and tests wait for this line.
log.info("listening", { port: server.port, metricsPort: server.metricsPort });

// A deploy sends SIGTERM: drain, then exit before the platform's kill timeout (#38).
const stop = async (signal: NodeJS.Signals) => {
  if (server.isDraining()) return;
  log.info("draining", { signal, budgetMs: config.drainBudgetMs });
  const result = await server.drain(config.drainBudgetMs);
  log.info("drained", { ...result });
  process.exit(0);
};
process.on("SIGTERM", (signal) => void stop(signal));
process.on("SIGINT", (signal) => void stop(signal));
