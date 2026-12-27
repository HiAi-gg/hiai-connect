import { loadConfig, resolveBuildSha, startupMessage } from "./config.js";
import { createDatabase } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import type { AppDeps } from "./deps.js";
import { HttpError } from "./errors.js";
import { createLogger } from "./log.js";
import { refreshConnection } from "./refresh/refresh.js";

export async function refreshDue(deps: AppDeps): Promise<number> {
  const soon = new Date(deps.now().getTime() + 5 * 60 * 1000);
  const rows = await deps.database.sql<{ id: string }[]>`
    SELECT id FROM connections
    WHERE status = 'active'
      AND health <> 'refresh_uncertain'
      AND provider IN (
        'google', 'x', 'google_ads', 'ga4', 'instagram', 'facebook', 'linkedin',
        'threads', 'pinterest', 'tiktok', 'youtube'
      )
      AND token_expires_at IS NOT NULL
      AND token_expires_at <= ${soon.toISOString()}
    LIMIT 20
  `;
  let refreshed = 0;
  for (const row of rows) {
    try {
      const result = await refreshConnection(deps, row.id);
      if (result.outcome === "rotated") refreshed += 1;
    } catch (error) {
      deps.log({
        level: "warn",
        action: "refresh",
        connectionId: row.id,
        code: error instanceof HttpError ? error.code : "internal_error",
      });
    }
  }
  return refreshed;
}

/** Renews tokens that end soon. Locks make it safe to run in several processes. */
export async function refreshLoop(deps: AppDeps): Promise<never> {
  for (;;) {
    await refreshDue(deps).catch(() =>
      deps.log({ level: "error", action: "refresh", code: "internal_error" }),
    );
    await deps.sleep(60_000);
  }
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  config.buildSha = await resolveBuildSha(process.env.CONNECT_BUILD_SHA);
  if (!config.refreshWorker) {
    console.log(JSON.stringify({ level: "info", message: "refresh worker disabled" }));
    return;
  }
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
  await refreshLoop(deps);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(JSON.stringify({ level: "error", message: startupMessage(error) }));
    process.exit(1);
  });
}
