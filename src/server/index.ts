import { loadConfig, resolveBuildSha, startupMessage } from "./config.js";
import { createDatabase } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { createApp } from "./http/app.js";
import { createLogger } from "./log.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  config.buildSha = await resolveBuildSha(process.env.CONNECT_BUILD_SHA);
  const database = createDatabase(config.databaseUrl);
  await migrate(database.sql, config.databaseUrl);
  const app = createApp({
    config,
    database,
    fetchImpl: globalThis.fetch,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: createLogger(),
  });
  app.listen(config.port);
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({ level: "error", message: startupMessage(error) }));
  process.exit(1);
});
