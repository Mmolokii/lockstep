import { createPostgresStore } from "@lockstep/db/store";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { startSyncServer } from "./server.ts";
import { createTokenVerifier } from "./tokens.ts";

const config = loadConfig(process.env);
const log = createLogger({ level: config.logLevel });
// It connects when the first document loads, so the server starts and stays ready without Postgres (ADR 0012).
const store =
  config.databaseUrl === undefined
    ? undefined
    : createPostgresStore({
        connectionString: config.databaseUrl,
        onIdleError: (error) =>
          log.warn("db.connection_lost", {
            error: (error as { code?: string }).code ?? error.name,
          }),
      });
const server = await startSyncServer({
  ...config,
  store,
  verifier: createTokenVerifier(config.publicKeys),
  logger: log,
});
// Scripts and tests wait for this line.
log.info("listening", { port: server.port, metricsPort: server.metricsPort });
if (store === undefined) log.warn("storage.memory_only");

// A deploy sends SIGTERM: drain, then exit before the platform's kill timeout (#38).
const stop = async (signal: NodeJS.Signals) => {
  if (server.isDraining()) return;
  log.info("draining", { signal, budgetMs: config.drainBudgetMs });
  const result = await server.drain(config.drainBudgetMs);
  log[result.unsavedRooms > 0 ? "warn" : "info"]("drained", { ...result });
  process.exit(0);
};
process.on("SIGTERM", (signal) => void stop(signal));
process.on("SIGINT", (signal) => void stop(signal));
