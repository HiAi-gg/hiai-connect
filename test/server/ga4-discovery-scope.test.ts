import { expect, test } from "bun:test";
import type { VerifiedActor } from "../../src/server/auth/jwt.js";
import type { Database } from "../../src/server/db/client.js";
import type { AppDeps } from "../../src/server/deps.js";
import { executeOperation } from "../../src/server/operations/execute.js";
import { GA4_PORTFOLIO_DISCOVER_SCOPE } from "../../src/server/providers/catalog.js";
import { testConfig } from "./fixtures.js";

const projectId = "ga4-anchor";
const connectionId = "shared-google";

function attempt(
  scopes: string[],
  grant: string[] | null,
  operation = "ga4.discover_portfolio",
  actorId = "owner",
) {
  const rows = [[{ id: projectId }], grant ? [{ scopes: grant }] : [], []];
  const query = { from: () => query, where: () => query, limit: async () => rows.shift() };
  const database = { db: { select: () => query } } as unknown as Database;
  const config = testConfig({
    ga4Portfolio: { connectionId, ownerId: "owner", bindings: [] },
  });
  const deps: AppDeps = {
    database,
    config,
    now: () => new Date(),
    sleep: async () => {},
    log: () => {},
    fetchImpl: async () => {
      throw new Error("unexpected provider request");
    },
  };
  return executeOperation(deps, { serviceId: "admin", actorId, scopes } as VerifiedActor, {
    projectId,
    connectionId,
    operation,
    payload: {},
  });
}

test("discovery requires the narrow scope in both trust identity and project grant", async () => {
  const discover = [GA4_PORTFOLIO_DISCOVER_SCOPE];
  const execute = ["operations.execute"];
  await expect(attempt(execute, execute)).rejects.toMatchObject({ code: "insufficient_scope" });
  await expect(attempt(discover, execute)).rejects.toMatchObject({ code: "insufficient_scope" });
  await expect(attempt(execute, discover)).rejects.toMatchObject({ code: "insufficient_scope" });
});

test("discovery scope cannot run a report, cross a project grant, or impersonate the owner", async () => {
  const discover = [GA4_PORTFOLIO_DISCOVER_SCOPE];
  await expect(attempt(discover, discover, "ga4.run_report")).rejects.toMatchObject({
    code: "insufficient_scope",
  });
  await expect(attempt(discover, null)).rejects.toMatchObject({ code: "project_not_granted" });
  await expect(
    attempt(discover, discover, "ga4.discover_portfolio", "other"),
  ).rejects.toMatchObject({
    code: "resource_not_granted",
  });
  await expect(attempt(discover, discover)).rejects.toMatchObject({ code: "connection_not_found" });
});
