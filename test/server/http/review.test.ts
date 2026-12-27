import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import postgres from "postgres";

import { revokeLocked } from "../../../src/server/connections/service.js";
import type { Database } from "../../../src/server/db/client.js";
import { databaseUrlForSchema } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { refreshConnection } from "../../../src/server/refresh/refresh.js";
import { refreshDue } from "../../../src/server/worker.js";
import { RETURN_URL, serviceToken } from "../fixtures.js";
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

const schema = "test_review";
let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: Array<{ url: string; body: string; authorization: string }> = [];
let fetchMode = "tokens";

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  calls = [];
  fetchMode = "tokens";
  delete process.env.REVIEW_CONNECTION_ID;
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        body: typeof init?.body === "string" ? init.body : "",
        authorization: headers.get("authorization") ?? "",
      });
      if (fetchMode === "timeout") {
        throw Object.assign(new Error("timeout"), { name: "AbortError" });
      }
      if (fetchMode === "invalid_client") {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      if (fetchMode === "invalid_grant") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (fetchMode === "uncertain") return new Response("not-json", { status: 200 });
      if (fetchMode === "lost") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(Object.assign(new Error("lost response"), { name: "AbortError" }));
            },
          }),
          { status: 200 },
        );
      }
      if (fetchMode === "revoke_during") {
        const connectionId = process.env.REVIEW_CONNECTION_ID ?? "";
        await revokeLocked(deps, connectionId);
        return Response.json({
          access_token: "issued-access-token",
          refresh_token: "issued-refresh-token",
          expires_in: 3600,
          scope: "tweet.read users.read offline.access dm.read",
        });
      }
      return Response.json({
        access_token: "issued-access-token",
        refresh_token: "issued-refresh-token",
        expires_in: 3600,
        scope: "tweet.read offline.access dm.read",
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

async function project(sourceTenant: string, sourceProjectId?: string) {
  const token = serviceToken("marketing");
  const created = await send(app, "/api/v1/projects", {
    token,
    body: {
      sourceTenant,
      displayName: sourceTenant,
      ...(sourceProjectId ? { sourceProjectId } : {}),
    },
  });
  expect(created.status).toBe(200);
  return { token, project: dataOf(created.json) };
}

describe("reviewed corrections", () => {
  test("accepts a google authorization code that contains a slash", async () => {
    const { token, project: created } = await project(`google-${crypto.randomUUID()}`);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId: created.id, provider: "google", returnUrl: RETURN_URL },
    });
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const code = "4/P7q7W91a-oMsCeLvIaQm6bTrgtp7";
    const callback = await send(
      app,
      `/api/v1/oauth/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`,
    );
    expect(callback.status).toBe(302);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    expect(new URLSearchParams(calls[0]?.body ?? "").get("code")).toBe(code);
    expect(calls[0]?.authorization).toBe("");
    const rejected = await send(
      app,
      `/api/v1/oauth/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent("bad code")}`,
    );
    expect(codeOf(rejected.json)).toBe("invalid_payload");
    expect(calls).toHaveLength(1);
  });

  test("keeps two projects in one tenant distinct", async () => {
    const tenant = `tenant-${crypto.randomUUID()}`;
    const first = await project(tenant, "alpha");
    const second = await project(tenant, "beta");
    expect(first.project.id).not.toBe(second.project.id);
    expect(first.project.sourceProjectId).toBe("alpha");
    expect(second.project.sourceTenant).toBe(tenant);
    expect(first.project.sourceProjectId).not.toBe(first.project.sourceTenant);
    const duplicate = await send(app, "/api/v1/projects", {
      token: first.token,
      body: { sourceTenant: tenant, sourceProjectId: "alpha", displayName: "Again" },
    });
    expect(duplicate.status).toBe(409);
    expect(codeOf(duplicate.json)).toBe("source_project_exists");
    const omitted = await project(tenant);
    expect(omitted.project.sourceProjectId).toBe(omitted.project.id);
    const connection = await send(app, "/api/v1/connections", {
      token: first.token,
      body: {
        projectId: first.project.id,
        provider: "chatgpt_ads",
        authKind: "api_key",
        boundResources: { adAccountId: "act_a" },
        credentials: { apiKey: "fixture-api-key" },
      },
    });
    expect(connection.status).toBe(200);
    const listed = await send(app, `/api/v1/connections?projectId=${second.project.id}`, {
      token: second.token,
    });
    expect(dataOf(listed.json).connections).toEqual([]);
  });

  test("delegates an admin actor from the service jwt", async () => {
    const token = serviceToken("admin", { actor: "admin-operator" });
    const created = await send(app, "/api/v1/projects", {
      token,
      headers: { "x-actor-id": "forged-person" },
      body: { sourceTenant: `actor-${crypto.randomUUID()}`, displayName: "Actor" },
    });
    expect(created.status).toBe(200);
    const rows = await database.sql<{ actor_id: string | null }[]>`
      select actor_id from audit_events where action = 'project.create'
    `;
    expect(rows[0]?.actor_id).toBe("admin-operator");
  });

  test("updates and revokes a grant before the next request", async () => {
    const admin = serviceToken("admin");
    const created = await send(app, "/api/v1/projects", {
      token: admin,
      body: { sourceTenant: `grant-${crypto.randomUUID()}`, displayName: "Grant" },
    });
    const projectId = String(dataOf(created.json).id);
    const granted = await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId, serviceId: "post", scopes: ["connections.read"] },
    });
    expect(granted.status).toBe(200);
    const read = await send(app, `/api/v1/connections?projectId=${projectId}`, {
      token: serviceToken("post"),
    });
    expect(read.status).toBe(200);
    const updated = await send(app, "/api/v1/grants", {
      method: "PUT",
      token: admin,
      body: { projectId, serviceId: "post", scopes: ["operations.execute"] },
    });
    expect(updated.status).toBe(200);
    const narrowed = await send(app, `/api/v1/connections?projectId=${projectId}`, {
      token: serviceToken("post"),
    });
    expect(codeOf(narrowed.json)).toBe("insufficient_scope");
    const revoked = await send(app, "/api/v1/grants/revoke", {
      method: "POST",
      token: admin,
      body: { projectId, serviceId: "post" },
    });
    expect(dataOf(revoked.json).status).toBe("revoked");
    const gone = await send(app, `/api/v1/connections?projectId=${projectId}`, {
      token: serviceToken("post"),
    });
    expect(codeOf(gone.json)).toBe("project_not_granted");
  });

  test("reconnect keeps ownership and separates verified scopes from requested metadata", async () => {
    const { token, project: created } = await project(`reconnect-${crypto.randomUUID()}`);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: {
        projectId: created.id,
        provider: "x",
        returnUrl: RETURN_URL,
        scopes: ["tweet.read", "offline.access"],
        legacyExternalId: "legacy-x",
        legacyPostizId: "postiz-x",
        sourceAccountId: "source-x",
        externalAccountId: "caller-account",
      },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(callback.status).toBe(302);
    const stored = await send(app, `/api/v1/connections/${connectionId}`, { token });
    const connection = dataOf(stored.json);
    expect(connection.scopes).toEqual(["tweet.read", "offline.access"]);
    expect(connection.verifiedScopes).toEqual(["tweet.read", "offline.access"]);
    expect(connection.externalAccountId).toBe("caller-account");
    expect(connection.legacyExternalId).toBe("legacy-x");
    const again = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: {
        projectId: created.id,
        provider: "x",
        returnUrl: RETURN_URL,
        connectionId,
        externalAccountId: "replaced-by-caller",
        legacyExternalId: "replaced-legacy",
      },
    });
    expect(dataOf(again.json).connectionId).toBe(connectionId);
    const state2 =
      new URL(String(dataOf(again.json).authorizationUrl)).searchParams.get("state") ?? "";
    const second = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state2)}&code=auth-code-fixture-2`,
    );
    expect(second.status).toBe(302);
    const kept = dataOf((await send(app, `/api/v1/connections/${connectionId}`, { token })).json);
    expect(kept.id).toBe(connectionId);
    expect(kept.legacyExternalId).toBe("legacy-x");
    expect(kept.legacyPostizId).toBe("postiz-x");
    expect(kept.sourceAccountId).toBe("source-x");
    expect(kept.externalAccountId).toBe("caller-account");
    expect(JSON.stringify(kept)).not.toContain("issued-access-token");
  });

  test("a callback that started before revoke cannot restore credentials", async () => {
    const { token, project: created } = await project(`stale-${crypto.randomUUID()}`);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: {
        projectId: created.id,
        provider: "x",
        returnUrl: RETURN_URL,
        legacyExternalId: "legacy-stale",
      },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    process.env.REVIEW_CONNECTION_ID = connectionId;
    fetchMode = "revoke_during";
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const stale = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(codeOf(stale.json)).toBe("authorization_stale");
    const row = await database.sql<{ status: string; has_secret: boolean }[]>`
      select status, ciphertext is not null as has_secret from connections where id = ${connectionId}
    `;
    expect(row[0]).toEqual({ status: "revoked", has_secret: false });
    fetchMode = "tokens";
    const restarted = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId: created.id, provider: "x", returnUrl: RETURN_URL, connectionId },
    });
    expect(dataOf(restarted.json).connectionId).toBe(connectionId);
    const state2 =
      new URL(String(dataOf(restarted.json).authorizationUrl)).searchParams.get("state") ?? "";
    const fresh = await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state2)}&code=fresh-auth-code`,
    );
    expect(fresh.status).toBe(302);
    const restored = dataOf(
      (await send(app, `/api/v1/connections/${connectionId}`, { token })).json,
    );
    expect(restored.status).toBe("active");
    expect(restored.legacyExternalId).toBe("legacy-stale");
    delete process.env.REVIEW_CONNECTION_ID;
  });

  test("drops a callback when the grant was removed", async () => {
    const { token, project: created } = await project(`ungranted-${crypto.randomUUID()}`);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId: created.id, provider: "google", returnUrl: RETURN_URL },
    });
    await database.sql`delete from service_grants where project_id = ${String(created.id)}`;
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const callback = await send(
      app,
      `/api/v1/oauth/google/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    expect(codeOf(callback.json)).toBe("project_not_granted");
    const secret = await database.sql<{ has_secret: boolean }[]>`
      select ciphertext is not null as has_secret from connections
    `;
    expect(secret[0]?.has_secret).toBe(false);
  });

  test("persists refresh uncertainty and blocks the next scheduler and manual call", async () => {
    async function googleConnection(label: string): Promise<{ token: string; id: string }> {
      const { token, project: created } = await project(label);
      const createdConnection = await send(app, "/api/v1/connections", {
        token,
        body: {
          projectId: created.id,
          provider: "google",
          authKind: "authorized_user",
          credentials: {
            clientId: "user-client",
            clientSecret: "google-user-client-secret",
            refreshToken: "google-user-refresh-token",
          },
        },
      });
      const id = String(dataOf(createdConnection.json).id);
      const past = new Date(Date.now() - 60_000).toISOString();
      await database.sql`
        update connections set token_expires_at = ${past}, status = 'active' where id = ${id}
      `;
      return { token, id };
    }
    async function secretOf(id: string): Promise<{
      status: string;
      has_secret: boolean;
      health: string;
      generation: number;
    }> {
      const rows = await database.sql<
        { status: string; has_secret: boolean; health: string; generation: number }[]
      >`
        select status, ciphertext is not null as has_secret, health, refresh_generation as generation
        from connections where id = ${id}
      `;
      const row = rows[0];
      if (!row) throw new Error("missing connection");
      return row;
    }
    const timed = await googleConnection(`timeout-${crypto.randomUUID()}`);
    fetchMode = "timeout";
    calls = [];
    const timedOut = await refreshConnection(deps, timed.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(timedOut).code).toBe("refresh_uncertain");
    expect(calls).toHaveLength(1);
    calls = [];
    expect(await refreshDue(deps)).toBe(0);
    expect(calls).toHaveLength(0);
    expect((await secretOf(timed.id)).health).toBe("refresh_uncertain");
    expect((await secretOf(timed.id)).has_secret).toBe(true);

    const lost = await googleConnection(`lost-${crypto.randomUUID()}`);
    fetchMode = "lost";
    calls = [];
    expect(await refreshDue(deps)).toBe(0);
    expect(calls).toHaveLength(1);
    const before = await secretOf(lost.id);
    expect(before).toEqual({
      status: "active",
      has_secret: true,
      health: "refresh_uncertain",
      generation: before.generation,
    });
    calls = [];
    expect(await refreshDue(deps)).toBe(0);
    const manual = await refreshConnection(deps, lost.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(manual).code).toBe("refresh_uncertain");
    const httpLost = await send(app, `/api/v1/connections/${lost.id}/refresh`, {
      method: "POST",
      token: lost.token,
    });
    expect(httpLost.status).toBe(504);
    expect(codeOf(httpLost.json)).toBe("refresh_uncertain");
    expect(calls).toHaveLength(0);
    expect(await secretOf(lost.id)).toEqual(before);

    const malformed = await googleConnection(`malformed-${crypto.randomUUID()}`);
    fetchMode = "uncertain";
    calls = [];
    const uncertain = await refreshConnection(deps, malformed.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(uncertain).code).toBe("refresh_uncertain");
    expect(calls).toHaveLength(1);
    calls = [];
    expect(await refreshDue(deps)).toBe(0);
    const secondManual = await send(app, `/api/v1/connections/${malformed.id}/refresh`, {
      method: "POST",
      token: malformed.token,
    });
    expect(secondManual.status).toBe(504);
    expect(calls).toHaveLength(0);
    expect((await secretOf(malformed.id)).has_secret).toBe(true);

    const client = await googleConnection(`client-${crypto.randomUUID()}`);
    fetchMode = "invalid_client";
    calls = [];
    const rejectedClient = await refreshConnection(deps, client.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(rejectedClient).code).toBe("upstream_unauthorized");
    expect(calls).toHaveLength(1);
    const keptClient = await secretOf(client.id);
    expect(keptClient.has_secret).toBe(true);
    expect(keptClient.health).not.toBe("refresh_uncertain");
    calls = [];
    const retriedClient = await refreshConnection(deps, client.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(retriedClient).code).toBe("upstream_unauthorized");
    expect(calls).toHaveLength(1);
    expect((await secretOf(client.id)).has_secret).toBe(true);

    const grant = await googleConnection(`grant-${crypto.randomUUID()}`);
    fetchMode = "invalid_grant";
    calls = [];
    const rejected = await refreshConnection(deps, grant.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(rejected).code).toBe("token_rejected");
    expect(calls).toHaveLength(1);
    expect((await secretOf(grant.id)).has_secret).toBe(false);
    calls = [];
    const afterGrant = await refreshConnection(deps, grant.id, { force: true }).catch(
      (error: unknown) => error,
    );
    expect(asRecord(afterGrant).code).not.toBe("refresh_uncertain");
    expect(calls).toHaveLength(0);
    expect((await secretOf(grant.id)).has_secret).toBe(false);
  });

  test("skips a scheduled refresh after another worker already rotated the token", async () => {
    const { token, project: created } = await project(`fresh-${crypto.randomUUID()}`);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId: created.id, provider: "x", returnUrl: RETURN_URL },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    await send(
      app,
      `/api/v1/oauth/x/callback?state=${encodeURIComponent(state)}&code=auth-code-fixture`,
    );
    const soon = new Date(Date.now() + 60 * 1000).toISOString();
    await database.sql`update connections set token_expires_at = ${soon} where id = ${connectionId}`;
    calls = [];
    const first = await refreshConnection(deps, connectionId);
    expect(first.outcome).toBe("rotated");
    expect(calls).toHaveLength(1);
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await database.sql`update connections set token_expires_at = ${later} where id = ${connectionId}`;
    calls = [];
    const second = await refreshConnection(deps, connectionId);
    expect(second.outcome).toBe("fresh");
    expect(calls).toHaveLength(0);
    const forced = await send(app, `/api/v1/connections/${connectionId}/refresh`, {
      method: "POST",
      token,
    });
    expect(forced.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.authorization.startsWith("Basic ")).toBe(true);
    expect(new URLSearchParams(calls[0]?.body ?? "").has("client_secret")).toBe(false);
  });

  test("denies grant writes when the project grant is read-only", async () => {
    const admin = serviceToken("admin");
    const _marketing = serviceToken("marketing");
    const created = await send(app, "/api/v1/projects", {
      token: admin,
      body: {
        sourceService: "marketing",
        sourceTenant: `scoped-${crypto.randomUUID()}`,
        displayName: "scoped",
      },
    });
    const projectId = String(dataOf(created.json).id);
    const granted = await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId, serviceId: "marketing", scopes: ["connections.read"] },
    });
    expect(granted.status).toBe(200);
    await database.sql`
      update service_grants set scopes = ${["connections.read"]}
      where project_id = ${projectId} and service_id = 'admin'
    `;
    const before = await database.sql<{ grants: number }[]>`
      select count(*)::int as grants from service_grants where project_id = ${projectId}
    `;
    const blocked = await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId, serviceId: "post", scopes: ["connections.read"] },
    });
    expect(blocked.status).toBe(403);
    expect(codeOf(blocked.json)).toBe("insufficient_scope");
    const replaced = await send(app, "/api/v1/grants", {
      method: "PUT",
      token: admin,
      body: { projectId, serviceId: "marketing", scopes: ["connections.read"] },
    });
    expect(replaced.status).toBe(403);
    const revoked = await send(app, "/api/v1/grants/revoke", {
      method: "POST",
      token: admin,
      body: { projectId, serviceId: "marketing" },
    });
    expect(revoked.status).toBe(403);
    const after = await database.sql<{ grants: number; scopes: string[] }[]>`
      select count(*)::int as grants,
             (select scopes from service_grants where project_id = ${projectId} and service_id = 'marketing') as scopes
      from service_grants where project_id = ${projectId}
    `;
    expect(before[0]?.grants).toBe(2);
    expect(after[0]?.grants).toBe(2);
    expect(after[0]?.scopes).toEqual(["connections.read"]);
  });

  test("a queued reconnect cannot restore credentials revoked ahead of it", async () => {
    const { token, project: created } = await project(`queue-${crypto.randomUUID()}`);
    const createdConnection = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId: created.id,
        provider: "google",
        authKind: "authorized_user",
        legacyExternalId: "legacy-kept",
        credentials: {
          clientId: "user-client",
          clientSecret: "google-user-client-secret",
          refreshToken: "google-user-refresh-token",
        },
      },
    });
    const connectionId = String(dataOf(createdConnection.json).id);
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
      const revokePromise = send(app, `/api/v1/connections/${connectionId}/revoke`, {
        method: "POST",
        token,
      });
      await waitForAdvisory(database, connectionId, 1);
      const reconnectPromise = send(app, `/api/v1/connections/${connectionId}/reconnect`, {
        method: "POST",
        token,
        body: {
          credentials: {
            clientId: "user-client",
            clientSecret: "google-user-client-secret",
            refreshToken: "replaced-refresh-token",
          },
        },
      });
      await waitForAdvisory(database, connectionId, 2);
      releaseHold();
      const revoked = await revokePromise;
      const reconnect = await reconnectPromise;
      expect(revoked.status).toBe(200);
      expect(dataOf(revoked.json).status).toBe("revoked");
      expect(reconnect.status).toBe(409);
      expect(codeOf(reconnect.json)).toBe("authorization_stale");
      const cleared = await database.sql<{ status: string; has_secret: boolean }[]>`
        select status, ciphertext is not null as has_secret from connections where id = ${connectionId}
      `;
      expect(cleared[0]).toEqual({ status: "revoked", has_secret: false });
    } finally {
      releaseHold();
      await held.catch(() => undefined);
      await holder.end({ timeout: 1 });
    }
    const restored = await send(app, `/api/v1/connections/${connectionId}/reconnect`, {
      method: "POST",
      token,
      body: {
        credentials: {
          clientId: "user-client",
          clientSecret: "google-user-client-secret",
          refreshToken: "fresh-after-revoke",
        },
      },
    });
    expect(restored.status).toBe(200);
    expect(dataOf(restored.json).status).toBe("active");
    expect(dataOf(restored.json).legacyExternalId).toBe("legacy-kept");
    const secret = await database.sql<{ has_secret: boolean }[]>`
      select ciphertext is not null as has_secret from connections where id = ${connectionId}
    `;
    expect(secret[0]?.has_secret).toBe(true);
  });
});

async function waitForAdvisory(
  database: Database,
  connectionId: string,
  count: number,
): Promise<void> {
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
