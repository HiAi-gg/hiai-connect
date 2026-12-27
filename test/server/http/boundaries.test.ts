import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import postgres from "postgres";

import type { Database } from "../../../src/server/db/client.js";
import { databaseUrlForSchema } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { refreshConnection } from "../../../src/server/refresh/refresh.js";
import { refreshDue } from "../../../src/server/worker.js";
import { RETURN_URL, serviceToken, testConfig } from "../fixtures.js";
import {
  asRecord,
  dataOf,
  emptySchema,
  makeDeps,
  openSchema,
  requireDatabaseUrl,
  send,
  testApp,
} from "../helpers.js";

const schema = "test_r2_boundary";
const FULL = [
  "connections.read",
  "connections.write",
  "connections.revoke",
  "operations.execute",
  "oauth.start",
  "import.plan",
  "import.execute",
];

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: string[] = [];
let fetchMode = "json";
let pauseGate: { seen: () => void; wait: Promise<void> } | null = null;

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  calls = [];
  fetchMode = "json";
  pauseGate = null;
  delete process.env.BOUNDARY_PROJECT_ID;
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    fetchImpl: async () => {
      calls.push(fetchMode);
      if (fetchMode === "reset") {
        throw new TypeError("fixture accepted upstream then connection reset");
      }
      if (fetchMode === "body-reset") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("fixture accepted upstream then body reset"));
            },
          }),
          { status: 200 },
        );
      }
      if (fetchMode === "invalid_client") {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      if (fetchMode === "invalid_grant") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (fetchMode === "narrow-during") {
        const projectId = process.env.BOUNDARY_PROJECT_ID ?? "";
        await database.sql`
          update service_grants
          set scopes = ${["connections.read"]}
          where project_id = ${projectId} and service_id = 'marketing'
        `;
        return Response.json({
          access_token: "issued-access-token",
          refresh_token: "issued-refresh-token",
          expires_in: 3600,
          scope: "tweet.read offline.access",
        });
      }
      if (fetchMode === "drop-marketing") {
        const projectId = process.env.BOUNDARY_PROJECT_ID ?? "";
        await database.sql`
          delete from service_grants
          where project_id = ${projectId} and service_id = 'marketing'
        `;
        return Response.json({
          access_token: "issued-access-token",
          refresh_token: "issued-refresh-token",
          expires_in: 3600,
          scope: "tweet.read offline.access",
        });
      }
      if (fetchMode === "pause-second") {
        const nth = calls.filter((call) => call === "pause-second").length;
        if (nth === 1) {
          pauseGate?.seen();
          await pauseGate?.wait;
        }
        return Response.json({
          access_token: "issued-access-token",
          refresh_token: "issued-refresh-token",
          expires_in: 3600,
          scope: "tweet.read offline.access",
        });
      }
      return Response.json({
        id: "fixture-account",
        access_token: "issued-access-token",
        refresh_token: "issued-refresh-token",
        expires_in: 3600,
        scope: "tweet.read offline.access",
      });
    },
  });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

function codeOf(json: unknown): string {
  return String(asRecord(asRecord(json).error).code ?? "");
}

async function openedProject(label: string) {
  const admin = serviceToken("admin");
  const marketing = serviceToken("marketing");
  const created = await send(app, "/api/v1/projects", {
    token: admin,
    body: {
      sourceService: "marketing",
      sourceTenant: label,
      sourceProjectId: label,
      displayName: label,
    },
  });
  expect(created.status).toBe(200);
  const projectId = String(dataOf(created.json).id);
  const granted = await send(app, "/api/v1/grants", {
    token: admin,
    body: { projectId, serviceId: "marketing", scopes: FULL },
  });
  expect(granted.status).toBe(200);
  return { admin, marketing, projectId };
}

async function replaceGrant(admin: string, projectId: string, scopes: string[]) {
  const response = await send(app, "/api/v1/grants", {
    method: "PUT",
    token: admin,
    body: { projectId, serviceId: "marketing", scopes },
  });
  expect(response.status).toBe(200);
  return response;
}

async function revokeMarketing(admin: string, projectId: string) {
  return send(app, "/api/v1/grants/revoke", {
    method: "POST",
    token: admin,
    body: { projectId, serviceId: "marketing" },
  });
}

async function connectionState(id: string) {
  const rows = await database.sql<
    {
      status: string;
      has_secret: boolean;
      health: string;
      generation: number;
      legacy_external_id: string | null;
      source_account_id: string | null;
    }[]
  >`
    select status, ciphertext is not null as has_secret, health,
           refresh_generation as generation, legacy_external_id, source_account_id
    from connections where id = ${id}
  `;
  const row = rows[0];
  if (!row) throw new Error("missing connection");
  return row;
}

async function queued<T>(
  connectionId: string,
  mutate: () => Promise<unknown>,
  request: () => Promise<T>,
): Promise<T> {
  const holder = postgres(databaseUrlForSchema(requireDatabaseUrl(), schema), {
    max: 1,
    onnotice: () => undefined,
  });
  let releaseHold = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let markHeld = (): void => undefined;
  const heldSignal = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const held = holder.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${connectionId}, 0))`;
    markHeld();
    await released;
  });
  try {
    await heldSignal;
    const pending = request();
    await waitForAdvisory(connectionId, 1);
    await mutate();
    releaseHold();
    return await pending;
  } finally {
    releaseHold();
    await held.catch(() => undefined);
    await holder.end({ timeout: 1 });
  }
}

async function waitForAdvisory(connectionId: string, count: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 5_000) {
    const rows = await database.sql<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND granted = false
        AND objsubid = 1
        AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${connectionId}, 0)
    `;
    if ((rows[0]?.waiting ?? 0) >= count) return;
    await Bun.sleep(20);
  }
  throw new Error(`expected ${count} advisory waiters`);
}

describe("callback authority", () => {
  test("narrowing oauth.start before callback skips exchange and keeps the row", async () => {
    const { admin, marketing, projectId } = await openedProject(
      `oauth-narrow-${crypto.randomUUID()}`,
    );
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: {
        projectId,
        provider: "x",
        returnUrl: RETURN_URL,
        legacyExternalId: "legacy-kept",
        sourceAccountId: "source-kept",
      },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    await replaceGrant(admin, projectId, ["connections.read"]);
    calls = [];
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(callback.status).toBe(403);
    expect(codeOf(callback.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
    expect(await connectionState(connectionId)).toEqual({
      status: "pending",
      has_secret: false,
      health: "unknown",
      generation: 0,
      legacy_external_id: "legacy-kept",
      source_account_id: "source-kept",
    });
    const replay = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(codeOf(replay.json)).toBe("state_replayed");
    expect(calls).toHaveLength(0);
  });

  test("a removed grant or untrusted actor skips exchange", async () => {
    const { admin, marketing, projectId } = await openedProject(
      `oauth-remove-${crypto.randomUUID()}`,
    );
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: { projectId, provider: "google", returnUrl: RETURN_URL },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const removed = await revokeMarketing(admin, projectId);
    expect(removed.status).toBe(200);
    calls = [];
    const callback = await send(
      app,
      `/api/v1/oauth/google/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(codeOf(callback.json)).toBe("project_not_granted");
    expect(calls).toHaveLength(0);
    expect((await connectionState(connectionId)).has_secret).toBe(false);

    const again = await openedProject(`oauth-trust-${crypto.randomUUID()}`);
    const second = await send(app, "/api/v1/connections/oauth/start", {
      token: again.marketing,
      body: { projectId: again.projectId, provider: "x", returnUrl: RETURN_URL },
    });
    const secondId = String(dataOf(second.json).connectionId);
    const secondState =
      new URL(String(dataOf(second.json).authorizationUrl)).searchParams.get("state") ?? "";
    deps.config.trust = deps.config.trust.filter((entry) => entry.serviceId !== "marketing");
    calls = [];
    const untrusted = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(secondState)}&code=auth-code-fixture`,
    );
    expect(untrusted.status).toBe(403);
    expect(codeOf(untrusted.json)).toBe("unknown_caller");
    expect(calls).toHaveLength(0);
    expect((await connectionState(secondId)).generation).toBe(0);
  });

  test("an exchange already sent discards the new token and leaves the pending row", async () => {
    const label = `oauth-sent-${crypto.randomUUID()}`;
    const { admin, marketing, projectId } = await openedProject(label);
    process.env.BOUNDARY_PROJECT_ID = projectId;
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: {
        projectId,
        provider: "x",
        returnUrl: RETURN_URL,
        legacyExternalId: "legacy-sent",
        sourceAccountId: "source-sent",
      },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    fetchMode = "narrow-during";
    calls = [];
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(callback.status).toBe(403);
    expect(codeOf(callback.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(1);
    expect(await connectionState(connectionId)).toEqual({
      status: "pending",
      has_secret: false,
      health: "unknown",
      generation: 0,
      legacy_external_id: "legacy-sent",
      source_account_id: "source-sent",
    });
    fetchMode = "json";
    await replaceGrant(admin, projectId, FULL);
    const restarted = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: { projectId, provider: "x", returnUrl: RETURN_URL, connectionId },
    });
    expect(dataOf(restarted.json).connectionId).toBe(connectionId);
    const state2 =
      new URL(String(dataOf(restarted.json).authorizationUrl)).searchParams.get("state") ?? "";
    calls = [];
    const fresh = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state2)}&code=fresh-auth-code`,
    );
    expect(fresh.status).toBe(302);
    expect(calls).toHaveLength(1);
    const restored = await connectionState(connectionId);
    expect(restored.status).toBe("active");
    expect(restored.has_secret).toBe(true);
    expect(restored.legacy_external_id).toBe("legacy-sent");
    delete process.env.BOUNDARY_PROJECT_ID;
  });

  test("trust without oauth.start is insufficient before exchange", async () => {
    const { marketing, projectId } = await openedProject(
      `oauth-trust-scope-${crypto.randomUUID()}`,
    );
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: { projectId, provider: "x", returnUrl: RETURN_URL },
    });
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const config = testConfig();
    deps.config.trust = config.trust.map((entry) =>
      entry.serviceId === "marketing"
        ? { ...entry, scopes: entry.scopes.filter((scope) => scope !== "oauth.start") }
        : entry,
    );
    calls = [];
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(codeOf(callback.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
  });
});

describe("serialized grant boundary", () => {
  test("queued operation, refresh, and revoke stop after removal or narrowing", async () => {
    const { admin, marketing, projectId } = await openedProject(`queue-${crypto.randomUUID()}`);
    const operation = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "chatgpt_ads",
        authKind: "api_key",
        boundResources: { adAccountId: "fixture-account" },
        credentials: { apiKey: "fixture-api-key" },
      },
    });
    const operationId = String(dataOf(operation.json).id);
    const beforeOperation = await connectionState(operationId);
    calls = [];
    const removedOperation = await queued(
      operationId,
      async () => {
        const revoke = await revokeMarketing(admin, projectId);
        expect(revoke.status).toBe(200);
      },
      () =>
        send(app, "/api/v1/operations", {
          token: marketing,
          body: {
            projectId,
            connectionId: operationId,
            operation: "chatgpt_ads.ad_account",
            payload: {},
          },
        }),
    );
    expect(removedOperation.status).toBe(403);
    expect(codeOf(removedOperation.json)).toBe("project_not_granted");
    expect(calls).toHaveLength(0);
    expect(await connectionState(operationId)).toEqual(beforeOperation);

    await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId, serviceId: "marketing", scopes: FULL },
    });
    calls = [];
    const narrowedOperation = await queued(
      operationId,
      () => replaceGrant(admin, projectId, ["connections.read"]),
      () =>
        send(app, "/api/v1/operations", {
          token: marketing,
          body: {
            projectId,
            connectionId: operationId,
            operation: "chatgpt_ads.ad_account",
            payload: {},
          },
        }),
    );
    expect(narrowedOperation.status).toBe(403);
    expect(codeOf(narrowedOperation.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
    expect((await connectionState(operationId)).generation).toBe(beforeOperation.generation);

    await replaceGrant(admin, projectId, FULL);
    const refresh = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        credentials: {
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          refreshToken: "fixture-old-refresh",
        },
      },
    });
    const refreshId = String(dataOf(refresh.json).id);
    const beforeRefresh = await connectionState(refreshId);
    calls = [];
    const removedRefresh = await queued(
      refreshId,
      async () => {
        const revoke = await revokeMarketing(admin, projectId);
        expect(revoke.status).toBe(200);
      },
      () =>
        send(app, `/api/v1/connections/${refreshId}/refresh`, {
          method: "POST",
          token: marketing,
        }),
    );
    expect(removedRefresh.status).toBe(403);
    expect(codeOf(removedRefresh.json)).toBe("project_not_granted");
    expect(calls).toHaveLength(0);
    expect(await connectionState(refreshId)).toEqual(beforeRefresh);

    await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId, serviceId: "marketing", scopes: FULL },
    });
    calls = [];
    const narrowedRefresh = await queued(
      refreshId,
      () => replaceGrant(admin, projectId, ["connections.read"]),
      () =>
        send(app, `/api/v1/connections/${refreshId}/refresh`, {
          method: "POST",
          token: marketing,
        }),
    );
    expect(narrowedRefresh.status).toBe(403);
    expect(codeOf(narrowedRefresh.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
    expect(await connectionState(refreshId)).toEqual(beforeRefresh);

    await replaceGrant(admin, projectId, FULL);
    calls = [];
    const narrowedRevoke = await queued(
      refreshId,
      () => replaceGrant(admin, projectId, ["connections.read"]),
      () =>
        send(app, `/api/v1/connections/${refreshId}/revoke`, {
          method: "POST",
          token: marketing,
        }),
    );
    expect(narrowedRevoke.status).toBe(403);
    expect(codeOf(narrowedRevoke.json)).toBe("insufficient_scope");
    expect((await connectionState(refreshId)).has_secret).toBe(true);
    expect((await connectionState(refreshId)).generation).toBe(beforeRefresh.generation);

    await replaceGrant(admin, projectId, FULL);
    const removedRevoke = await queued(
      refreshId,
      async () => {
        const revoke = await revokeMarketing(admin, projectId);
        expect(revoke.status).toBe(200);
      },
      () =>
        send(app, `/api/v1/connections/${refreshId}/revoke`, {
          method: "POST",
          token: marketing,
        }),
    );
    expect(removedRevoke.status).toBe(403);
    expect(codeOf(removedRevoke.json)).toBe("project_not_granted");
    expect((await connectionState(refreshId)).has_secret).toBe(true);

    await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId, serviceId: "marketing", scopes: FULL },
    });
    calls = [];
    const reconnect = await queued(
      refreshId,
      () => revokeMarketing(admin, projectId),
      () =>
        send(app, `/api/v1/connections/${refreshId}/reconnect`, {
          method: "POST",
          token: marketing,
          body: {
            credentials: {
              clientId: "fixture-client",
              clientSecret: "fixture-secret",
              refreshToken: "fixture-reconnected",
            },
          },
        }),
    );
    expect(reconnect.status).toBe(403);
    expect(codeOf(reconnect.json)).toBe("project_not_granted");
    expect(calls).toHaveLength(0);
    const afterReconnect = await connectionState(refreshId);
    expect(afterReconnect.generation).toBe(beforeRefresh.generation);
    expect(afterReconnect.has_secret).toBe(true);
  });

  test("an already sent read finishes, and the scheduler stays internal", async () => {
    const { admin, marketing, projectId } = await openedProject(`inflight-${crypto.randomUUID()}`);
    process.env.BOUNDARY_PROJECT_ID = projectId;
    const created = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "chatgpt_ads",
        authKind: "api_key",
        boundResources: { adAccountId: "fixture-account" },
        credentials: { apiKey: "fixture-api-key" },
      },
    });
    const connectionId = String(dataOf(created.json).id);
    fetchMode = "narrow-during";
    calls = [];
    const finished = await send(app, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    expect(finished.status).toBe(200);
    expect(calls).toHaveLength(1);
    delete process.env.BOUNDARY_PROJECT_ID;

    fetchMode = "json";
    await replaceGrant(admin, projectId, FULL);
    const google = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        credentials: {
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          refreshToken: "fixture-old-refresh",
        },
      },
    });
    const refreshId = String(dataOf(google.json).id);
    process.env.BOUNDARY_PROJECT_ID = projectId;
    fetchMode = "narrow-during";
    calls = [];
    const rotated = await send(app, `/api/v1/connections/${refreshId}/refresh`, {
      method: "POST",
      token: marketing,
    });
    expect(rotated.status).toBe(200);
    expect(dataOf(rotated.json).outcome).toBe("rotated");
    expect(calls).toHaveLength(1);
    expect((await connectionState(refreshId)).generation).toBe(1);
    calls = [];
    const afterNarrow = await send(app, `/api/v1/connections/${refreshId}/refresh`, {
      method: "POST",
      token: marketing,
    });
    expect(afterNarrow.status).toBe(403);
    expect(codeOf(afterNarrow.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
    delete process.env.BOUNDARY_PROJECT_ID;
    fetchMode = "json";
    const past = new Date(Date.now() - 60_000).toISOString();
    await database.sql`
      update connections set token_expires_at = ${past} where id = ${refreshId}
    `;
    const removed = await revokeMarketing(admin, projectId);
    expect(removed.status).toBe(200);
    calls = [];
    const manual = await send(app, `/api/v1/connections/${refreshId}/refresh`, {
      method: "POST",
      token: marketing,
    });
    expect(manual.status).toBe(403);
    expect(calls).toHaveLength(0);
    const scheduled = await refreshDue(deps);
    expect(scheduled).toBe(1);
    expect(calls).toHaveLength(1);
    expect((await connectionState(refreshId)).generation).toBe(2);
  });
});

describe("persistent refresh uncertainty", () => {
  async function googleConnection() {
    const { marketing, projectId } = await openedProject(`reset-${crypto.randomUUID()}`);
    const created = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        credentials: {
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          refreshToken: "fixture-old-rotated-token",
        },
      },
    });
    const id = String(dataOf(created.json).id);
    return { marketing, projectId, id };
  }

  test("a connection reset commits uncertainty and blocks the next refresh", async () => {
    const { marketing, id } = await googleConnection();
    const before = await connectionState(id);
    fetchMode = "reset";
    calls = [];
    const outcomes: string[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await refreshConnection(deps, id, { force: true });
        outcomes.push("ok");
      } catch (error) {
        const code = error instanceof Error ? (error as { code?: string }).code : undefined;
        outcomes.push(code ?? "unknown");
      }
    }
    expect(outcomes).toEqual(["refresh_uncertain", "refresh_uncertain"]);
    expect(calls).toHaveLength(1);
    const stored = await connectionState(id);
    expect(stored.has_secret).toBe(true);
    expect(stored.health).toBe("refresh_uncertain");
    expect(stored.generation).toBe(before.generation);
    expect(stored.status).toBe("active");
    calls = [];
    expect(await refreshDue(deps)).toBe(0);
    const manual = await send(app, `/api/v1/connections/${id}/refresh`, {
      method: "POST",
      token: marketing,
    });
    expect(manual.status).toBe(504);
    expect(codeOf(manual.json)).toBe("refresh_uncertain");
    expect(calls).toHaveLength(0);
    expect((await connectionState(id)).generation).toBe(before.generation);

    const reconnected = await send(app, `/api/v1/connections/${id}/reconnect`, {
      method: "POST",
      token: marketing,
      body: {
        credentials: {
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          refreshToken: "fixture-recovered",
        },
      },
    });
    expect(reconnected.status).toBe(200);
    fetchMode = "json";
    calls = [];
    const recovered = await refreshConnection(deps, id, {
      force: true,
      actor: {
        serviceId: "marketing",
        issuer: "https://issuer.example/marketing",
        scopes: FULL,
        actorId: null,
      },
    });
    expect(recovered.outcome).toBe("rotated");
    expect(calls).toHaveLength(1);
  });

  test("an unreadable success body is uncertain, while confirmed outcomes stay distinct", async () => {
    const lost = await googleConnection();
    fetchMode = "body-reset";
    calls = [];
    const bodyFailure = await refreshConnection(deps, lost.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(bodyFailure).code).toBe("refresh_uncertain");
    expect(calls).toHaveLength(1);
    expect((await connectionState(lost.id)).health).toBe("refresh_uncertain");
    expect((await connectionState(lost.id)).has_secret).toBe(true);
    calls = [];
    const second = await refreshConnection(deps, lost.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(second).code).toBe("refresh_uncertain");
    expect(calls).toHaveLength(0);

    const client = await googleConnection();
    fetchMode = "invalid_client";
    calls = [];
    const rejected = await refreshConnection(deps, client.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(rejected).code).toBe("upstream_unauthorized");
    expect((await connectionState(client.id)).health).not.toBe("refresh_uncertain");
    expect((await connectionState(client.id)).has_secret).toBe(true);
    calls = [];
    const retried = await refreshConnection(deps, client.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(retried).code).toBe("upstream_unauthorized");
    expect(calls).toHaveLength(1);

    const grant = await googleConnection();
    fetchMode = "invalid_grant";
    calls = [];
    const terminal = await refreshConnection(deps, grant.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(terminal).code).toBe("token_rejected");
    expect((await connectionState(grant.id)).has_secret).toBe(false);
    expect((await connectionState(grant.id)).health).not.toBe("refresh_uncertain");
    calls = [];
    await refreshConnection(deps, grant.id, { force: true }).catch(() => undefined);
    expect(calls).toHaveLength(0);

    const { marketing, projectId } = await openedProject(`get-reset-${crypto.randomUUID()}`);
    const created = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "chatgpt_ads",
        authKind: "api_key",
        boundResources: { adAccountId: "fixture-account" },
        credentials: { apiKey: "fixture-api-key" },
      },
    });
    const connectionId = String(dataOf(created.json).id);
    fetchMode = "reset";
    calls = [];
    const read = await send(app, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    expect(read.status).toBe(502);
    expect(codeOf(read.json)).toBe("upstream_unreachable");
    expect(calls).toHaveLength(1);
    expect((await connectionState(connectionId)).health).not.toBe("refresh_uncertain");
  });
});

function pauseGrantRead(base: Database["sql"], which: number) {
  let releaseHold = (): void => undefined;
  const releaseP = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let markSeen = (): void => undefined;
  const seenP = new Promise<void>((resolve) => {
    markSeen = resolve;
  });
  let matches = 0;
  const wrapTx = (tx: (...args: never[]) => unknown) =>
    new Proxy(tx, {
      apply(target, thisArg, args: unknown[]) {
        const query = Reflect.apply(target, thisArg, args) as Promise<unknown>;
        const strings = args[0];
        const text = Array.isArray(strings) ? strings.join(" ") : "";
        if (/SELECT\s+scopes\s+FROM\s+service_grants/i.test(text)) {
          matches += 1;
          if (matches === which) {
            return Promise.resolve(query).then(async (rows) => {
              markSeen();
              await releaseP;
              return rows;
            });
          }
        }
        return query;
      },
    });
  const sql = new Proxy(base, {
    get(target, key, receiver) {
      if (key === "begin") {
        return (...args: unknown[]) => {
          const callback = args.pop() as (tx: (...args: never[]) => unknown) => unknown;
          const begin = target.begin as (...beginArgs: unknown[]) => Promise<unknown>;
          return begin(...args, async (tx: (...args: never[]) => unknown) => callback(wrapTx(tx)));
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return { sql: sql as Database["sql"], seenP, release: () => releaseHold() };
}

async function waitForSeen(seen: Promise<void>): Promise<void> {
  const reached = await Promise.race([seen.then(() => true), Bun.sleep(3000).then(() => false)]);
  if (!reached) throw new Error("fixture authority query not reached");
}

async function marketingScopes(projectId: string): Promise<string[] | null> {
  const rows = await database.sql<{ scopes: string[] }[]>`
    select scopes from service_grants
    where project_id = ${projectId} and service_id = 'marketing'
  `;
  return rows[0]?.scopes ?? null;
}

describe("shared credential preservation", () => {
  test("a reconnect denial keeps the credential shared with post", async () => {
    const { admin, marketing, projectId } = await openedProject(`shared-${crypto.randomUUID()}`);
    process.env.BOUNDARY_PROJECT_ID = projectId;
    const posted = await send(app, "/api/v1/grants", {
      token: admin,
      body: {
        projectId,
        serviceId: "post",
        scopes: ["connections.read", "operations.execute"],
      },
    });
    expect(posted.status).toBe(200);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: {
        projectId,
        provider: "x",
        returnUrl: RETURN_URL,
        legacyExternalId: "legacy-shared",
        sourceAccountId: "source-shared",
      },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const first = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(first.status).toBe(302);
    const before = await connectionState(connectionId);
    expect(before).toEqual({
      status: "active",
      has_secret: true,
      health: "unknown",
      generation: 1,
      legacy_external_id: "legacy-shared",
      source_account_id: "source-shared",
    });
    const again = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: { projectId, provider: "x", returnUrl: RETURN_URL, connectionId },
    });
    const state2 =
      new URL(String(dataOf(again.json).authorizationUrl)).searchParams.get("state") ?? "";
    fetchMode = "drop-marketing";
    calls = [];
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state2)}&code=auth-code-fixture-2`,
    );
    expect(callback.status).toBe(403);
    expect(codeOf(callback.json)).toBe("project_not_granted");
    expect(calls).toHaveLength(1);
    expect(await connectionState(connectionId)).toEqual(before);
    const postRead = await send(app, `/api/v1/connections/${connectionId}`, {
      token: serviceToken("post"),
    });
    expect(postRead.status).toBe(200);
    expect(dataOf(postRead.json).status).toBe("active");
    const marketingRead = await send(app, `/api/v1/connections/${connectionId}`, {
      token: marketing,
    });
    expect(marketingRead.status).toBe(403);
    delete process.env.BOUNDARY_PROJECT_ID;
  });

  test("a refresh that commits during reconnect stays authoritative", async () => {
    const { marketing, projectId } = await openedProject(`generation-${crypto.randomUUID()}`);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: { projectId, provider: "x", returnUrl: RETURN_URL },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const first = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(first.status).toBe(302);
    expect((await connectionState(connectionId)).generation).toBe(1);
    let releaseHold = (): void => undefined;
    const wait = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let markSeen = (): void => undefined;
    const seenP = new Promise<void>((resolve) => {
      markSeen = resolve;
    });
    pauseGate = { seen: markSeen, wait };
    fetchMode = "pause-second";
    calls = [];
    const again = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: { projectId, provider: "x", returnUrl: RETURN_URL, connectionId },
    });
    const state2 =
      new URL(String(dataOf(again.json).authorizationUrl)).searchParams.get("state") ?? "";
    const pending = send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state2)}&code=auth-code-fixture-2`,
    );
    const reached = await Promise.race([seenP.then(() => true), Bun.sleep(3000).then(() => false)]);
    if (!reached) {
      releaseHold();
      throw new Error("fixture exchange not reached");
    }
    const rotated = await send(app, `/api/v1/connections/${connectionId}/refresh`, {
      method: "POST",
      token: marketing,
    });
    expect(rotated.status).toBe(200);
    expect(dataOf(rotated.json).outcome).toBe("rotated");
    const during = await connectionState(connectionId);
    expect(during.generation).toBe(2);
    expect(during.has_secret).toBe(true);
    expect(during.status).toBe("active");
    releaseHold();
    const callback = await pending;
    expect(callback.status).toBe(409);
    expect(codeOf(callback.json)).toBe("authorization_stale");
    expect(await connectionState(connectionId)).toEqual(during);
    expect(calls).toHaveLength(2);
  });
});

describe("authority fence", () => {
  async function chatgpt(projectId: string, marketing: string): Promise<string> {
    const created = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "chatgpt_ads",
        authKind: "api_key",
        boundResources: { adAccountId: "fixture-account" },
        credentials: { apiKey: "fixture-api-key" },
      },
    });
    expect(created.status).toBe(200);
    return String(dataOf(created.json).id);
  }

  test("grant removal and narrowing after the operation query commit behind dispatch", async () => {
    const { admin, marketing, projectId } = await openedProject(`fence-op-${crypto.randomUUID()}`);
    const connectionId = await chatgpt(projectId, marketing);
    const order: string[] = [];
    const removed = pauseGrantRead(database.sql, 1);
    let removedDone = false;
    const removedApp = testApp(
      makeDeps(
        { sql: removed.sql, db: database.db },
        {
          fetchImpl: async () => {
            order.push("dispatch");
            return Response.json({ id: "fixture-account" });
          },
        },
      ),
    );
    const operation = send(removedApp, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    await waitForSeen(removed.seenP);
    const revoke = revokeMarketing(admin, projectId).then((response) => {
      removedDone = true;
      order.push("revoke");
      return response;
    });
    await Bun.sleep(200);
    expect(removedDone).toBe(false);
    expect(order).toEqual([]);
    expect(await marketingScopes(projectId)).toContain("operations.execute");
    removed.release();
    const opResult = await operation;
    const revokeResult = await revoke;
    expect(opResult.status).toBe(200);
    expect(revokeResult.status).toBe(200);
    expect(order).toEqual(["dispatch", "revoke"]);
    const again = await send(app, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    expect(again.status).toBe(403);
    expect(codeOf(again.json)).toBe("project_not_granted");

    await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId, serviceId: "marketing", scopes: FULL },
    });
    const narrowedOrder: string[] = [];
    const narrowed = pauseGrantRead(database.sql, 1);
    let narrowedDone = false;
    const narrowedApp = testApp(
      makeDeps(
        { sql: narrowed.sql, db: database.db },
        {
          fetchImpl: async () => {
            narrowedOrder.push("dispatch");
            return Response.json({ id: "fixture-account" });
          },
        },
      ),
    );
    const second = send(narrowedApp, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    await waitForSeen(narrowed.seenP);
    const narrow = replaceGrant(admin, projectId, ["connections.read"]).then((response) => {
      narrowedDone = true;
      narrowedOrder.push("narrow");
      return response;
    });
    await Bun.sleep(200);
    expect(narrowedDone).toBe(false);
    expect(await marketingScopes(projectId)).toContain("operations.execute");
    narrowed.release();
    const narrowResult = await second;
    const grantResult = await narrow;
    expect(narrowResult.status).toBe(200);
    expect(grantResult.status).toBe(200);
    expect(narrowedOrder).toEqual(["dispatch", "narrow"]);
    const after = await send(app, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    expect(after.status).toBe(403);
    expect(codeOf(after.json)).toBe("insufficient_scope");
  });

  test("a grant delete after the refresh query commits behind the authorized refresh", async () => {
    const { admin, marketing, projectId } = await openedProject(
      `fence-refresh-${crypto.randomUUID()}`,
    );
    const created = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        credentials: {
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          refreshToken: "fixture-old-refresh",
        },
      },
    });
    const connectionId = String(dataOf(created.json).id);
    const order: string[] = [];
    const paused = pauseGrantRead(database.sql, 1);
    let done = false;
    const raced = testApp(
      makeDeps(
        { sql: paused.sql, db: database.db },
        {
          fetchImpl: async () => {
            order.push("dispatch");
            return Response.json({
              access_token: "issued-access-token",
              refresh_token: "issued-refresh-token",
              expires_in: 3600,
            });
          },
        },
      ),
    );
    const refresh = send(raced, `/api/v1/connections/${connectionId}/refresh`, {
      method: "POST",
      token: marketing,
    });
    await waitForSeen(paused.seenP);
    const revoke = revokeMarketing(admin, projectId).then((response) => {
      done = true;
      order.push("revoke");
      return response;
    });
    await Bun.sleep(200);
    expect(done).toBe(false);
    expect((await connectionState(connectionId)).generation).toBe(0);
    paused.release();
    const refreshed = await refresh;
    const revoked = await revoke;
    expect(refreshed.status).toBe(200);
    expect(dataOf(refreshed.json).outcome).toBe("rotated");
    expect(revoked.status).toBe(200);
    expect(order).toEqual(["dispatch", "revoke"]);
    expect((await connectionState(connectionId)).generation).toBe(1);
    expect((await connectionState(connectionId)).has_secret).toBe(true);
  });

  test("a reconnect write holds the grant lock until that write commits", async () => {
    const { admin, marketing, projectId } = await openedProject(
      `fence-reconnect-${crypto.randomUUID()}`,
    );
    const created = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        credentials: {
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          refreshToken: "fixture-old-refresh",
        },
      },
    });
    const connectionId = String(dataOf(created.json).id);
    const before = await connectionState(connectionId);
    const paused = pauseGrantRead(database.sql, 1);
    let done = false;
    const raced = testApp(makeDeps({ sql: paused.sql, db: database.db }));
    const reconnect = send(raced, `/api/v1/connections/${connectionId}/reconnect`, {
      method: "POST",
      token: marketing,
      body: {
        credentials: {
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          refreshToken: "fixture-reconnected",
        },
      },
    });
    await waitForSeen(paused.seenP);
    const revoke = revokeMarketing(admin, projectId).then((response) => {
      done = true;
      return response;
    });
    await Bun.sleep(200);
    expect(done).toBe(false);
    expect(await marketingScopes(projectId)).toContain("connections.write");
    expect((await connectionState(connectionId)).generation).toBe(before.generation);
    paused.release();
    const reconnected = await reconnect;
    const revoked = await revoke;
    expect(reconnected.status).toBe(200);
    expect(revoked.status).toBe(200);
    expect((await connectionState(connectionId)).generation).toBe(before.generation + 1);
    expect((await connectionState(connectionId)).has_secret).toBe(true);
    expect(await marketingScopes(projectId)).toBeNull();
  });

  test("oauth dispatch starts under the grant lock and a later revoke drops only the new token", async () => {
    const { admin, marketing, projectId } = await openedProject(
      `fence-oauth-${crypto.randomUUID()}`,
    );
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: {
        projectId,
        provider: "x",
        returnUrl: RETURN_URL,
        legacyExternalId: "legacy-fence",
        sourceAccountId: "source-fence",
      },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const order: string[] = [];
    let releaseFetch = (): void => undefined;
    const holdFetch = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const paused = pauseGrantRead(database.sql, 1);
    let revokeDone = false;
    const raced = testApp(
      makeDeps(
        { sql: paused.sql, db: database.db },
        {
          fetchImpl: async () => {
            order.push("dispatch");
            await holdFetch;
            return Response.json({
              access_token: "issued-access-token",
              refresh_token: "issued-refresh-token",
              expires_in: 3600,
              scope: "tweet.read offline.access",
            });
          },
        },
      ),
    );
    const callback = send(
      raced,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    await waitForSeen(paused.seenP);
    const revoke = revokeMarketing(admin, projectId).then((response) => {
      revokeDone = true;
      order.push("revoke");
      return response;
    });
    await Bun.sleep(200);
    expect(revokeDone).toBe(false);
    expect(order).toEqual([]);
    expect(await marketingScopes(projectId)).toContain("oauth.start");
    paused.release();
    const startedDispatch = await Promise.race([
      new Promise<boolean>((resolve) => {
        const timer = setInterval(() => {
          if (order.includes("dispatch")) {
            clearInterval(timer);
            resolve(true);
          }
        }, 20);
      }),
      Bun.sleep(3000).then(() => false),
    ]);
    if (!startedDispatch) {
      releaseFetch();
      paused.release();
      throw new Error("fixture dispatch did not start");
    }
    const revokeFinished = await Promise.race([
      revoke.then(() => true),
      Bun.sleep(3000).then(() => false),
    ]);
    if (!revokeFinished) {
      releaseFetch();
      throw new Error("grant revoke did not commit after dispatch started");
    }
    expect(order).toEqual(["dispatch", "revoke"]);
    releaseFetch();
    const result = await callback;
    expect(result.status).toBe(403);
    expect(codeOf(result.json)).toBe("project_not_granted");
    expect(await connectionState(connectionId)).toEqual({
      status: "pending",
      has_secret: false,
      health: "unknown",
      generation: 0,
      legacy_external_id: "legacy-fence",
      source_account_id: "source-fence",
    });
  });

  test("an authorized oauth commit finishes before a waiting grant revoke", async () => {
    const { admin, marketing, projectId } = await openedProject(
      `fence-commit-${crypto.randomUUID()}`,
    );
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: marketing,
      body: { projectId, provider: "x", returnUrl: RETURN_URL },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const paused = pauseGrantRead(database.sql, 2);
    let revokeDone = false;
    let callsSeen = 0;
    const raced = testApp(
      makeDeps(
        { sql: paused.sql, db: database.db },
        {
          fetchImpl: async () => {
            callsSeen += 1;
            return Response.json({
              access_token: "issued-access-token",
              refresh_token: "issued-refresh-token",
              expires_in: 3600,
              scope: "tweet.read offline.access",
            });
          },
        },
      ),
    );
    const callback = send(
      raced,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    await waitForSeen(paused.seenP);
    expect(callsSeen).toBe(1);
    const revoke = revokeMarketing(admin, projectId).then((response) => {
      revokeDone = true;
      return response;
    });
    await Bun.sleep(200);
    expect(revokeDone).toBe(false);
    expect(await marketingScopes(projectId)).toContain("oauth.start");
    expect((await connectionState(connectionId)).has_secret).toBe(false);
    paused.release();
    const result = await callback;
    const revoked = await revoke;
    expect(result.status).toBe(302);
    expect(revoked.status).toBe(200);
    expect((await connectionState(connectionId)).has_secret).toBe(true);
    expect((await connectionState(connectionId)).generation).toBe(1);
    expect(await marketingScopes(projectId)).toBeNull();
  });
});

describe("retry authority fence", () => {
  function aborted(): Error {
    const error = new Error("aborted");
    error.name = "AbortError";
    return error;
  }

  async function chatgpt(projectId: string, marketing: string): Promise<string> {
    const created = await send(app, "/api/v1/connections", {
      token: marketing,
      body: {
        projectId,
        provider: "chatgpt_ads",
        authKind: "api_key",
        boundResources: { adAccountId: "fixture-account" },
        credentials: { apiKey: "fixture-api-key" },
      },
    });
    expect(created.status).toBe(200);
    return String(dataOf(created.json).id);
  }

  async function denyDuringBackoff(kind: "429" | "timeout", deny: "revoke" | "narrow") {
    const { admin, marketing, projectId } = await openedProject(
      `retry-${kind}-${deny}-${crypto.randomUUID()}`,
    );
    const connectionId = await chatgpt(projectId, marketing);
    const before = await connectionState(connectionId);
    let calls = 0;
    let releaseSleep = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });
    let markSleep = (): void => undefined;
    const seen = new Promise<void>((resolve) => {
      markSleep = resolve;
    });
    const raced = testApp(
      makeDeps(database, {
        fetchImpl: async () => {
          calls += 1;
          if (calls > 1) return Response.json({ id: "fixture-account" });
          if (kind === "429") return new Response("{}", { status: 429 });
          throw aborted();
        },
        sleep: async () => {
          markSleep();
          await hold;
        },
      }),
    );
    const pending = send(raced, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    try {
      await waitForSeen(seen);
      expect(calls).toBe(1);
      const changed = await Promise.race([
        deny === "revoke"
          ? revokeMarketing(admin, projectId)
          : replaceGrant(admin, projectId, ["connections.read"]),
        Bun.sleep(3000).then(() => {
          throw new Error("grant change did not commit during backoff");
        }),
      ]);
      expect(changed.status).toBe(200);
      expect(calls).toBe(1);
      releaseSleep();
      const result = await pending;
      expect(result.status).toBe(403);
      expect(codeOf(result.json)).toBe(
        deny === "revoke" ? "project_not_granted" : "insufficient_scope",
      );
      expect(calls).toBe(1);
      expect(await connectionState(connectionId)).toEqual(before);
      if (deny === "revoke") expect(await marketingScopes(projectId)).toBeNull();
      else expect(await marketingScopes(projectId)).toEqual(["connections.read"]);
    } finally {
      releaseSleep();
      await pending.catch(() => undefined);
    }
  }

  test("a revoked grant during 429 backoff sends no further request", async () => {
    await denyDuringBackoff("429", "revoke");
  });

  test("a narrowed grant during 429 backoff sends no further request", async () => {
    await denyDuringBackoff("429", "narrow");
  });

  test("a revoked grant during timeout backoff sends no further request", async () => {
    await denyDuringBackoff("timeout", "revoke");
  });

  test("a narrowed grant during timeout backoff sends no further request", async () => {
    await denyDuringBackoff("timeout", "narrow");
  });

  test("an authorized 429 or timeout retry still completes", async () => {
    const { marketing, projectId } = await openedProject(`retry-ok-${crypto.randomUUID()}`);
    const connectionId = await chatgpt(projectId, marketing);
    const before = await connectionState(connectionId);
    let rateCalls = 0;
    const limited = testApp(
      makeDeps(database, {
        fetchImpl: async () => {
          rateCalls += 1;
          if (rateCalls === 1) return new Response("{}", { status: 429 });
          return Response.json({ id: "fixture-account" });
        },
      }),
    );
    const retried = await send(limited, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    expect(retried.status).toBe(200);
    expect(rateCalls).toBe(2);
    expect(dataOf(retried.json).provider).toBe("chatgpt_ads");

    let timeoutCalls = 0;
    const timed = testApp(
      makeDeps(database, {
        fetchImpl: async () => {
          timeoutCalls += 1;
          if (timeoutCalls === 1) throw aborted();
          return Response.json({ id: "fixture-account" });
        },
      }),
    );
    const afterTimeout = await send(timed, "/api/v1/operations", {
      token: marketing,
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    expect(afterTimeout.status).toBe(200);
    expect(timeoutCalls).toBe(2);
    expect(await connectionState(connectionId)).toEqual(before);
    expect(await marketingScopes(projectId)).toContain("operations.execute");
  });
});
