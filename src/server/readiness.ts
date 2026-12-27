import { missingOptionalProviders } from "./config.js";
import type { AppDeps } from "./deps.js";
import { HttpError } from "./errors.js";

export async function evaluateReadiness(deps: AppDeps): Promise<{
  status: "ready";
  missingOptional: string[];
}> {
  try {
    await deps.database.sql`select 1 as ok`;
  } catch {
    throw new HttpError(503, "not_ready");
  }
  if (!deps.config.kekRing.has(deps.config.kekVersion) || deps.config.trust.length === 0) {
    throw new HttpError(503, "not_ready");
  }
  return {
    status: "ready",
    missingOptional: missingOptionalProviders(deps.config),
  };
}
