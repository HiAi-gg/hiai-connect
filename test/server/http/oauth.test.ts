import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { openString } from "../../../src/server/crypto/envelope.js";
import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { RETURN_URL, reportIssuer, serviceToken } from "../fixtures.js";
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

const schema = "test_oauth";
const refreshToken = "google-user-refresh-token";
const clientSecret = "google-user-client-secret";
let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
const logs: Record<string, unknown>[] = [];
let calls: Array<{ url: string; body: string; authorization: string }> = [];

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  logs.length = 0;
  calls = [];
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    log: (entry) => logs.push(entry),
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        body: typeof init?.body === "string" ? init.body : "",
        authorization: headers.get("authorization") ?? "",
      });
      return Response.json({
        access_token: "issued-access-token",
        refresh_token: "issued-refresh-token",
        expires_in: 120,
      });
    },
  });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

async function project(): Promise<{ token: string; projectId: string }> {
  const token = serviceToken("marketing");
  const created = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: `tenant-${crypto.randomUUID()}`, displayName: "OAuth" },
  });
  expect(created.status).toBe(200);
  return { token, projectId: String(dataOf(created.json).id) };
}

describe("google authorized user and x oauth", () => {
  test("stores an authorized user without returning the refresh token and refreshes at the google token url", async () => {
    const { token, projectId } = await project();
    const created = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        legacyExternalId: "legacy-1",
        legacyPostizId: "postiz-1",
        sourceAccountId: "source-1",
        boundResources: { customerId: "1234567890" },
        credentials: { clientId: "user-client", clientSecret, refreshToken },
      },
    });
    expect(created.status).toBe(200);
    const connection = dataOf(created.json);
    expect(connection.legacyExternalId).toBe("legacy-1");
    assertSecretFree(created.text, [refreshToken, clientSecret]);
    const stored = await database.sql<{ ciphertext: string | null }[]>`
      select ciphertext from connections where id = ${String(connection.id)}
    `;
    expect(stored[0]?.ciphertext?.includes(refreshToken)).toBe(false);
    calls = [];
    const refreshed = await send(app, `/api/v1/connections/${connection.id}/refresh`, {
      method: "POST",
      token,
    });
    expect(refreshed.status).toBe(200);
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0]?.authorization).toBe("");
    const body = new URLSearchParams(calls[0]?.body ?? "");
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe(refreshToken);
    expect(body.get("client_id")).toBe("user-client");
    assertSecretFree(refreshed.text, [refreshToken, clientSecret, "issued-access-token"]);
    assertSecretFree(JSON.stringify(logs), [refreshToken, clientSecret]);
    const reconnected = await send(app, `/api/v1/connections/${connection.id}/reconnect`, {
      token,
      body: {
        credentials: { clientId: "user-client", clientSecret, refreshToken: "next-refresh-token" },
      },
    });
    expect(dataOf(reconnected.json).legacyExternalId).toBe("legacy-1");
    expect(dataOf(reconnected.json).legacyPostizId).toBe("postiz-1");
    expect(dataOf(reconnected.json).sourceAccountId).toBe("source-1");
    assertSecretFree(reconnected.text, ["next-refresh-token", clientSecret]);
  });

  test("binds x callback identity to state, pkce, and the exact return url", async () => {
    const { token, projectId } = await project();
    const denied = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "x", returnUrl: "https://evil.example/return" },
    });
    expect(asRecord(asRecord(denied.json).error).code).toBe("return_url_not_allowed");
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "x", returnUrl: RETURN_URL },
    });
    expect(started.status).toBe(200);
    const authorizationUrl = new URL(String(dataOf(started.json).authorizationUrl));
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
      "https://x.com/i/oauth2/authorize",
    );
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.search).not.toContain("x-app-secret");
    const state = authorizationUrl.searchParams.get("state") ?? "";
    const mismatch = await send(
      app,
      `/api/v1/oauth/google/callback?state=${state}&code=auth-code-fixture`,
    );
    expect(asRecord(asRecord(mismatch.json).error).code).toBe("state_mismatch");
    expect(calls.length).toBe(0);
    const replay = await send(
      app,
      `/api/v1/oauth/x/callback?state=${state}&code=auth-code-fixture&returnUrl=https://evil.example/phish`,
      { headers: { "x-actor-id": "admin", authorization: `Bearer ${serviceToken("admin")}` } },
    );
    expect(asRecord(asRecord(replay.json).error).code).toBe("state_replayed");
  });

  test("exchanges an x code once and redirects only to the stored return url", async () => {
    const { token, projectId } = await project();
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "x", returnUrl: RETURN_URL },
    });
    const authorizationUrl = new URL(String(dataOf(started.json).authorizationUrl));
    const state = authorizationUrl.searchParams.get("state") ?? "";
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${state}&code=auth-code-fixture&returnUrl=https://evil.example/phish`,
      { headers: { "x-project-id": "spoofed" } },
    );
    expect(callback.status).toBe(302);
    const location = callback.headers.get("location") ?? "";
    const redirected = new URL(location);
    expect(`${redirected.origin}${redirected.pathname}`).toBe(RETURN_URL);
    expect(redirected.searchParams.get("status")).toBe("connected");
    expect(location.includes("issued-access-token")).toBe(false);
    expect(location.includes("auth-code-fixture")).toBe(false);
    const params = new URLSearchParams(calls[0]?.body ?? "");
    const verifier = params.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    expect(authorizationUrl.searchParams.get("code_challenge")).toBe(challenge);
    expect(calls[0]?.url).toBe("https://api.x.com/2/oauth2/token");
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.has("client_secret")).toBe(false);
    expect(params.has("client_id")).toBe(false);
    expect(calls[0]?.authorization).toBe(
      `Basic ${Buffer.from("x-client:x-app-secret", "utf8").toString("base64")}`,
    );
    const again = await send(app, `/api/v1/oauth/x/callback?state=${state}&code=auth-code-fixture`);
    expect(asRecord(asRecord(again.json).error).code).toBe("state_replayed");
    expect(calls.length).toBe(1);
    assertSecretFree(callback.text + again.text + JSON.stringify(logs), [
      "issued-access-token",
      "issued-refresh-token",
      verifier,
    ]);
    calls = [];
    const connectionId = String(redirected.searchParams.get("connectionId"));
    const refreshed = await send(app, `/api/v1/connections/${connectionId}/refresh`, {
      method: "POST",
      token,
    });
    expect(refreshed.status).toBe(200);
    const refreshBody = new URLSearchParams(calls[0]?.body ?? "");
    expect(calls[0]?.url).toBe("https://api.x.com/2/oauth2/token");
    expect(refreshBody.get("grant_type")).toBe("refresh_token");
    expect(refreshBody.has("client_id")).toBe(false);
    expect(refreshBody.has("client_secret")).toBe(false);
    expect(calls[0]?.authorization.startsWith("Basic ")).toBe(true);
    expect(calls).toHaveLength(1);
    assertSecretFree(refreshed.text, [
      "issued-refresh-token",
      "issued-access-token",
      "x-app-secret",
    ]);
  });

  test("rejects expired state and corrupted pkce before token exchange", async () => {
    const { token, projectId } = await project();
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "google", returnUrl: RETURN_URL },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    await database.sql`update oauth_states set expires_at = '2000-01-01T00:00:00Z' where connection_id = ${connectionId}`;
    const expired = await send(
      app,
      `/api/v1/oauth/google/callback?state=${state}&code=auth-code-fixture`,
    );
    expect(asRecord(asRecord(expired.json).error).code).toBe("state_expired");
    expect(calls.length).toBe(0);
    await database.sql`update oauth_states set expires_at = '2999-01-01T00:00:00Z', consumed_at = null where connection_id = ${connectionId}`;
    await deps.database.sql`
      UPDATE oauth_states SET pkce_ciphertext = ${"corrupt"} WHERE connection_id = ${connectionId}`;
    const broken = await send(
      app,
      `/api/v1/oauth/google/callback?state=${state}&code=auth-code-fixture`,
    );
    expect(asRecord(asRecord(broken.json).error).code).toBe("ciphertext_invalid");
    expect(calls.length).toBe(0);
    const row = await database.sql<{ project_id: string; ciphertext: string | null }[]>`
      select project_id, ciphertext from connections where id = ${connectionId}
    `;
    expect(row[0]?.ciphertext).toBeNull();
    expect(row[0]?.project_id).toBe(projectId);
  });

  test("a pending provider cannot be registered as active", async () => {
    const { token, projectId } = await project();
    const response = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "tradedoubler",
        authKind: "oauth",
        credentials: { apiKey: "tradedoubler-should-not-store" },
      },
    });
    expect(asRecord(asRecord(response.json).error).code).toBe("provider_pending");
    const count = await database.sql<
      { count: number }[]
    >`select count(*)::int as count from connections`;
    expect(count[0]?.count).toBe(0);
    assertSecretFree(response.text, ["tradedoubler-should-not-store"]);
  });
});

describe("ciphertext ownership", () => {
  test("opening a stored secret with another project binding fails", async () => {
    const { token, projectId } = await project();
    const created = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        credentials: { clientId: "user-client", clientSecret, refreshToken },
        boundResources: { customerId: "1234567890" },
      },
    });
    const connectionId = String(dataOf(created.json).id);
    const rows = await database.sql<
      {
        ciphertext: string;
        iv: string;
        wrapped_dek: string;
        wrap_iv: string;
        key_version: number;
      }[]
    >`select ciphertext, iv, wrapped_dek, wrap_iv, key_version from connections where id = ${connectionId}`;
    const row = rows[0];
    if (!row) throw new Error("missing connection");
    const kek = deps.config.kekRing.get(row.key_version);
    if (!kek) throw new Error("missing kek");
    expect(() =>
      openString(
        {
          keyVersion: row.key_version,
          iv: row.iv,
          ciphertext: row.ciphertext,
          wrappedDek: row.wrapped_dek,
          wrapIv: row.wrap_iv,
          algorithm: "aes-256-gcm",
        },
        kek,
        {
          keyVersion: row.key_version,
          projectId: "other-project",
          connectionId,
          purpose: "credential",
        },
      ),
    ).toThrow();
  });
});

test("Google OAuth allows only an explicitly bound GA4 report with verified read scope", async () => {
  const { token, projectId } = await project();
  const scope = "https://www.googleapis.com/auth/analytics.readonly";
  deps.fetchImpl = async (input, init) => {
    calls.push({ url: String(input), body: String(init?.body ?? ""), authorization: "" });
    return String(input).includes("oauth2.googleapis.com")
      ? Response.json({ access_token: "issued-access-token", expires_in: 120, scope })
      : Response.json({ rows: [] });
  };
  app = testApp(deps);
  const started = await send(app, "/api/v1/connections/oauth/start", {
    token,
    body: {
      projectId,
      provider: "google",
      returnUrl: RETURN_URL,
      scopes: [scope],
      boundResources: { propertyId: "123456789", hostFilter: "garden.example" },
    },
  });
  expect(started.status).toBe(200);
  const authUrl = new URL(String(dataOf(started.json).authorizationUrl));
  expect(authUrl.searchParams.get("scope")).toBe(scope);
  expect(authUrl.searchParams.get("include_granted_scopes")).toBe("false");
  const callback = await send(
    app,
    `/api/v1/oauth/google/callback?state=${authUrl.searchParams.get("state")}&code=auth-code-fixture`,
  );
  expect([callback.status, callback.status === 302 ? null : callback.json]).toEqual([302, null]);
  const connectionId = new URL(callback.headers.get("location") ?? "").searchParams.get(
    "connectionId",
  );
  const payload = {
    propertyId: "123456789",
    expectedHostname: "garden.example",
    campaign: "november",
    metrics: ["sessions"],
    dateRanges: [{ startDate: "2026-10-30", endDate: "2026-11-05" }],
  };
  const report = (operation: string, args: Record<string, unknown>, project = projectId) =>
    send(app, "/api/v1/operations", {
      token,
      body: { projectId: project, connectionId, operation, payload: args },
    });
  expect((await report("ga4.run_report", payload)).status).toBe(200);
  expect(calls).toHaveLength(2);
  expect(JSON.parse(calls[1]?.body ?? "{}").dimensionFilter.andGroup.expressions).toContainEqual({
    filter: {
      fieldName: "hostName",
      stringFilter: { matchType: "EXACT", value: "garden.example" },
    },
  });
  expect((await report("ga4.run_report", { ...payload, propertyId: "123" })).status).toBe(403);
  expect(
    (await report("ga4.run_report", { ...payload, expectedHostname: "example.com" })).status,
  ).toBe(403);
  expect(
    (
      await report("ga4.run_report", {
        ...payload,
        campaign: undefined,
        expectedHostname: undefined,
      })
    ).status,
  ).toBe(403);
  expect((await report("ga4.run_report", payload, (await project()).projectId)).status).toBe(403);
  expect((await report("ga4.create_data_stream", {})).status).toBe(404);
  expect((await report("google_ads.list_accessible_customers", {})).status).toBe(404);
  const limited = serviceToken("marketing", reportIssuer(deps.config));
  const read = (args: Record<string, unknown>) =>
    send(app, "/api/v1/operations", {
      token: limited,
      body: { projectId, connectionId, operation: "ga4.run_report", payload: args },
    });
  expect((await read(payload)).status).toBe(200);
  expect((await read({ ...payload, propertyId: "123" })).status).toBe(403);
  expect((await read({ ...payload, expectedHostname: "other.example" })).status).toBe(403);
  await database.sql`update connections set verified_scopes = ARRAY[]::text[] where id = ${connectionId}`;
  expect((await report("ga4.run_report", payload)).status).toBe(403);
  expect((await read(payload)).status).toBe(403);
  expect(calls).toHaveLength(3);
}, 20_000);

test("one Google credential refreshes for two granted hosts without weakening the project fence", async () => {
  const anchor = await project();
  const first = await project();
  const second = await project();
  const scope = "https://www.googleapis.com/auth/analytics.readonly";
  deps.fetchImpl = async (input, init) => {
    calls.push({ url: String(input), body: String(init?.body ?? ""), authorization: "" });
    return String(input).includes("oauth2.googleapis.com")
      ? Response.json({
          access_token: "portfolio-access",
          refresh_token: "portfolio-refresh",
          expires_in: 3600,
          scope,
        })
      : Response.json({ rows: [] });
  };
  app = testApp(deps);
  const started = await send(app, "/api/v1/connections/oauth/start", {
    token: anchor.token,
    body: {
      projectId: anchor.projectId,
      provider: "google",
      returnUrl: RETURN_URL,
      scopes: [scope],
    },
  });
  expect(started.status).toBe(200);
  const state = new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state");
  const callback = await send(
    app,
    `/api/v1/oauth/google/callback?state=${state}&code=auth-code-fixture`,
  );
  expect(callback.status).toBe(302);
  const location = callback.headers.get("location") ?? "";
  const connectionId = new URL(location).searchParams.get("connectionId") ?? "";
  deps.config.ga4Portfolio = {
    connectionId,
    ownerId: "fixture-owner",
    bindings: [
      {
        projectId: first.projectId,
        propertyId: "987654321",
        hostname: "meadow.example",
        aliases: ["www.meadow.example"],
      },
      {
        projectId: second.projectId,
        propertyId: "987654321",
        hostname: "orchard.example",
        aliases: [],
      },
    ],
  };
  await database.sql`update connections set token_expires_at = now() - interval '1 minute' where id = ${connectionId}`;
  const report = (token: string, projectId: string, expectedHostname: string) =>
    send(app, "/api/v1/operations", {
      token,
      body: {
        projectId,
        connectionId,
        operation: "ga4.run_report",
        payload: {
          propertyId: "987654321",
          expectedHostname,
          metrics: ["sessions"],
          dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
        },
      },
    });
  const token = serviceToken("marketing");
  expect((await report(token, first.projectId, "orchard.example")).status).toBe(403);
  expect((await report(token, first.projectId, "meadow.example")).status).toBe(200);
  expect((await report(token, second.projectId, "orchard.example")).status).toBe(200);
  expect(calls.filter((call) => call.url.includes("oauth2.googleapis.com"))).toHaveLength(2);
  const reports = calls.filter((call) => call.url.includes(":runReport"));
  expect(reports.map((call) => JSON.parse(call.body).dimensionFilter)).toEqual([
    {
      filter: {
        fieldName: "hostName",
        inListFilter: { values: ["meadow.example", "www.meadow.example"] },
      },
    },
    {
      filter: {
        fieldName: "hostName",
        stringFilter: { value: "orchard.example", matchType: "EXACT" },
      },
    },
  ]);
  await database.sql`delete from service_grants where service_id = 'marketing' and project_id = ${second.projectId}`;
  expect((await report(token, second.projectId, "orchard.example")).status).toBe(403);
  expect(calls).toHaveLength(4);
});

test("rejects an analytics-only authorization when Google returns another raw scope", async () => {
  const { token, projectId } = await project();
  const scope = "https://www.googleapis.com/auth/analytics.readonly";
  deps.fetchImpl = async () =>
    Response.json({
      access_token: "over-scoped-token",
      refresh_token: "over-scoped-refresh",
      expires_in: 3600,
      scope: `${scope} https://www.googleapis.com/auth/drive.readonly`,
    });
  app = testApp(deps);
  const started = await send(app, "/api/v1/connections/oauth/start", {
    token,
    body: { projectId, provider: "google", returnUrl: RETURN_URL, scopes: [scope] },
  });
  expect(started.status).toBe(200);
  const state = new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state");
  const callback = await send(
    app,
    `/api/v1/oauth/google/callback?state=${state}&code=auth-code-fixture`,
  );
  expect(callback.status).toBe(403);
  expect(asRecord(asRecord(callback.json).error).code).toBe("insufficient_scope");
  const id = String(dataOf(started.json).connectionId);
  const row = (await database.sql`select status, ciphertext from connections where id = ${id}`)[0];
  expect(row).toEqual({ status: "pending", ciphertext: null });
});

test("a newer Google OAuth start invalidates an earlier state in either scope order", async () => {
  const { token, projectId } = await project();
  const readOnly = ["https://www.googleapis.com/auth/analytics.readonly"];
  const broader = [...readOnly, "https://www.googleapis.com/auth/analytics.edit"];
  deps.fetchImpl = async () => {
    throw new Error("stale state must not be exchanged with Google");
  };
  app = testApp(deps);
  const start = (scopes: string[], connectionId?: string) =>
    send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "google", returnUrl: RETURN_URL, scopes, connectionId },
    });
  for (const [initial, later] of [
    [readOnly, broader],
    [broader, readOnly],
  ] as const) {
    const first = await start(initial);
    expect(first.status).toBe(200);
    const { authorizationUrl, connectionId } = dataOf(first.json);
    expect((await start(later, String(connectionId))).status).toBe(200);
    const state = new URL(String(authorizationUrl)).searchParams.get("state");
    const callback = await send(
      app,
      `/api/v1/oauth/google/callback?state=${state}&code=auth-code-fixture`,
    );
    expect(callback.status).toBe(409);
    expect(asRecord(asRecord(callback.json).error).code).toBe("authorization_stale");
    const row = (
      await database.sql`select status, ciphertext from connections where id = ${String(connectionId)}`
    )[0];
    expect(row).toEqual({ status: "pending", ciphertext: null });
  }
});
