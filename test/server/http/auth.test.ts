import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Database } from "../../../src/server/db/client.js";
import { insertGrant, insertProject } from "../../../src/server/db/repo.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { ACTIVE_OAUTH_PROVIDERS } from "../../../src/server/providers/catalog.js";
import { serviceToken, testConfig } from "../fixtures.js";
import {
  asRecord,
  assertSecretFree,
  dataOf,
  emptySchema,
  makeDeps,
  openSchema,
  send,
  testApp,
} from "../helpers.js";

const schema = "test_auth";
let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
const logs: Record<string, unknown>[] = [];

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  logs.length = 0;
  await emptySchema(database, schema);
  deps = makeDeps(database, { log: (entry) => logs.push(entry) });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

describe("authenticated project access", () => {
  test("rejects unknown callers, wrong audience, and spoofed actor headers", async () => {
    const version = await send(app, "/version");
    expect(asRecord(version.json).sha).toBe("test-sha");
    const health = await send(app, "/health");
    expect(health.status).toBe(200);
    const missing = await send(app, "/api/v1/projects");
    expect(asRecord(asRecord(missing.json).error).code).toBe("missing_token");
    const forged = await send(app, "/api/v1/projects", {
      token: serviceToken("marketing", { audience: "marketing" }),
      headers: { "x-actor-id": "admin", "x-project-id": "project-b", "x-service-id": "admin" },
    });
    expect(forged.status).toBe(401);
    expect(asRecord(asRecord(forged.json).error).code).toBe("wrong_audience");

    const token = serviceToken("marketing");
    const created = await send(app, "/api/v1/projects", {
      token,
      body: { sourceTenant: "tenant-a", displayName: "A" },
    });
    expect(created.status).toBe(200);
    const projectId = String(dataOf(created.json).id);
    const other = await insertProject(database, {
      sourceService: "marketing",
      sourceTenant: "tenant-b",
      sourceProjectId: "tenant-b-project",
      displayName: "B",
    });
    const spoofed = await send(app, `/api/v1/connections?projectId=${other.id}`, {
      token,
      headers: { "x-project-id": projectId, "x-actor-id": "admin" },
    });
    expect(spoofed.status).toBe(403);
    expect(asRecord(asRecord(spoofed.json).error).code).toBe("project_not_granted");
    const allowed = await send(app, `/api/v1/connections?projectId=${projectId}`, {
      token,
      headers: { "x-project-id": other.id, "x-service-id": "post" },
    });
    expect(allowed.status).toBe(200);
    assertSecretFree(JSON.stringify(logs), ["admin-test-secret-value"]);
  });

  test("an explicit cross-service grant allows access and a missing grant does not", async () => {
    const project = await insertProject(database, {
      sourceService: "marketing",
      sourceTenant: "shared",
      sourceProjectId: "shared-project",
      displayName: "Shared",
    });
    const denied = await send(app, `/api/v1/connections?projectId=${project.id}`, {
      token: serviceToken("post"),
    });
    expect(denied.status).toBe(403);
    expect(asRecord(asRecord(denied.json).error).code).toBe("project_not_granted");
    await insertGrant(database, {
      serviceId: "post",
      projectId: project.id,
      scopes: ["connections.read", "operations.execute", "operations.execute:publish"],
    });
    const allowed = await send(app, `/api/v1/connections?projectId=${project.id}`, {
      token: serviceToken("post"),
    });
    expect(allowed.status).toBe(200);
    const marketingOnly = await send(app, "/api/v1/projects", {
      token: serviceToken("marketing"),
      body: { sourceTenant: "other-service", displayName: "Nope", sourceService: "post" },
    });
    expect(marketingOnly.status).toBe(403);
    expect(asRecord(asRecord(marketingOnly.json).error).code).toBe("source_service_mismatch");
  });

  test("expired tokens and scopes above trust are rejected", async () => {
    const expired = await send(app, "/api/v1/projects", {
      token: serviceToken("marketing", { exp: Math.floor(Date.now() / 1000) - 30 }),
      headers: { "x-actor-id": "admin" },
    });
    expect(expired.status).toBe(401);
    expect(asRecord(asRecord(expired.json).error).code).toBe("token_expired");
    const extra = await send(app, "/api/v1/projects", {
      token: serviceToken("marketing", {
        scopes: ["projects.read", "operations.execute:ads.write"],
      }),
    });
    expect(extra.status).toBe(403);
    expect(asRecord(asRecord(extra.json).error).code).toBe("scope_exceeds_trust");
  });

  test("readiness stays up when optional provider apps are absent", async () => {
    deps.config = testConfig({ appCredentials: {} });
    app = testApp(deps);
    const ready = await send(app, "/ready");
    expect(ready.status).toBe(200);
    expect(dataOf(ready.json).status).toBe("ready");
    expect(dataOf(ready.json).missingOptional).toEqual([...ACTIVE_OAUTH_PROVIDERS]);
    expect(ready.text.includes("postgres://")).toBe(false);
  });
});
