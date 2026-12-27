import { loadConfig, resolveBuildSha, startupMessage } from "./config.js";
import { createDatabase } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import type { AppDeps } from "./deps.js";
import { createApp } from "./http/app.js";
import { createLogger } from "./log.js";
import { refreshLoop } from "./worker.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  config.buildSha = await resolveBuildSha(process.env.CONNECT_BUILD_SHA);
  const database = createDatabase(config.databaseUrl);
  await migrate(database.sql, config.databaseUrl);
  const deps: AppDeps = {
    config,
    database,
    fetchImpl: globalThis.fetch,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: createLogger(),
  };
  // A forwarded request may wait two minutes for its provider. Bun closes a silent socket after ten seconds.
  createApp(deps).listen({ port: config.port, idleTimeout: 180 });
  if (config.refreshWorker) void refreshLoop(deps);
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({ level: "error", message: startupMessage(error) }));
  process.exit(1);
});
