import type { AppConfig } from "./config.js";
import type { Database } from "./db/client.js";
import type { FetchImpl } from "./http/transport.js";
import type { LogFn } from "./log.js";
import type { MediaRequest, MediaResolver } from "./operations/media-guard.js";

export type AppDeps = {
  config: AppConfig;
  database: Database;
  fetchImpl: FetchImpl;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: LogFn;
  mediaLookup?: MediaResolver;
  mediaRequest?: MediaRequest;
};
