import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { openPkce } from "../../../src/server/credentials/store.js";
import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import type { OauthProvider, ServiceId } from "../../../src/server/providers/catalog.js";
import { serviceToken as fixtureServiceToken, RETURN_URL } from "../fixtures.js";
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

const schema = "test_r3_callback";
const postCallback = "http://localhost:50300/api/v1/oauth/x/callback";
const centralX = "http://127.0.0.1:3000/api/v1/oauth/x/callback";
const verifier = "v".repeat(43);
const _postKey = "ab".repeat(32);
const _postToken = "synthetic-post-token";

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let now = new Date();
let calls: Array<{ url: string; body: string }> = [];

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  now = new Date();
  calls = [];
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    now: () => now,
    fetchImpl: async (_input, init) => {
      calls.push({
        url: String(_input),
        body: typeof init?.body === "string" ? init.body : "",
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

function serviceToken(
  serviceId: ServiceId,
  patch?: Parameters<typeof fixtureServiceToken>[1],
): string {
  return fixtureServiceToken(serviceId, {
    ...patch,
    nowSeconds: Math.floor(now.getTime() / 1000),
  });
}

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

function codeOf(payload: unknown): string {
  return String(asRecord(asRecord(payload).error).code);
}

async function project(service: "marketing" | "admin" = "marketing"): Promise<{
  token: string;
  projectId: string;
}> {
  const token = serviceToken(service);
  const created = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: `cb-${crypto.randomUUID()}`, displayName: "Callback" },
  });
  expect(created.status).toBe(200);
  return { token, projectId: String(dataOf(created.json).id) };
}

function allowPostStart(): void {
  deps.config.trust = deps.config.trust.map((entry) =>
    entry.serviceId === "post" ? { ...entry, scopes: [...entry.scopes, "oauth.start"] } : entry,
  );
}

function register(
  serviceId: ServiceId,
  projectId: string,
  provider: OauthProvider,
  callbackUrl: string,
): void {
  deps.config.callbackRegistry = [
    ...deps.config.callbackRegistry,
    { serviceId, projectId, provider, callbackUrl },
  ];
}

async function stateCount(): Promise<number> {
  const rows = await database.sql<
    { count: number }[]
  >`select count(*)::int as count from oauth_states`;
  return rows[0]?.count ?? 0;
}

describe("registered callbacks", () => {
  test("starts and exchanges the registered URI and ignores proxy headers", async () => {
    const { token, projectId } = await project();
    register("marketing", projectId, "x", postCallback);
    const rejected = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "x", returnUrl: RETURN_URL, callbackUrl: postCallback },
    });
    expect(rejected.status).toBe(400);
    expect(codeOf(rejected.json)).toBe("invalid_payload");
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      headers: {
        "x-forwarded-host": "evil.example",
        "x-project-id": "spoof",
        "x-actor-id": "spoof",
      },
      body: { projectId, provider: "x", returnUrl: RETURN_URL },
    });
    expect(started.status).toBe(200);
    const authorizationUrl = new URL(String(dataOf(started.json).authorizationUrl));
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(postCallback);
    const connectionId = String(dataOf(started.json).connectionId);
    const state = authorizationUrl.searchParams.get("state") ?? "";
    const sealedRows = await database.sql<
      {
        id: string;
        project_id: string;
        redirect_uri: string;
        pkce_ciphertext: string | null;
        pkce_iv: string | null;
        pkce_wrapped_dek: string | null;
        pkce_wrap_iv: string | null;
        pkce_key_version: number | null;
      }[]
    >`select id, project_id, redirect_uri, pkce_ciphertext, pkce_iv, pkce_wrapped_dek, pkce_wrap_iv, pkce_key_version
      from oauth_states where connection_id = ${connectionId}`;
    const sealedRow = sealedRows[0];
    if (!sealedRow) throw new Error("missing state");
    expect(sealedRow.redirect_uri).toBe(postCallback);
    expect(openPkce(deps.config, sealedRow).redirectUri).toBe(postCallback);
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${state}&code=auth-code-fixture`,
      {
        headers: {
          "x-forwarded-host": "evil.example",
          "x-project-id": "spoof",
          "x-actor-id": "spoof",
        },
      },
    );
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(RETURN_URL);
    expect(location.searchParams.get("status")).toBe("connected");
    expect(location.searchParams.get("connectionId")).toBe(connectionId);
    expect([...location.searchParams.keys()].sort()).toEqual(["connectionId", "status"]);
    const params = new URLSearchParams(calls[0]?.body ?? "");
    expect(params.get("redirect_uri")).toBe(postCallback);
    expect(calls[0]?.url).toBe("https://api.x.com/2/oauth2/token");
    assertSecretFree(callback.text + started.text, ["issued-access-token", "issued-refresh-token"]);
  });

  test("does not exchange a tampered redirect or a cross-project registry entry", async () => {
    const first = await project();
    const second = await project();
    register("post", first.projectId, "x", postCallback);
    const central = await send(app, "/api/v1/connections/oauth/start", {
      token: first.token,
      body: { projectId: first.projectId, provider: "x", returnUrl: RETURN_URL },
    });
    expect(
      new URL(String(dataOf(central.json).authorizationUrl)).searchParams.get("redirect_uri"),
    ).toBe(centralX);
    register("marketing", first.projectId, "x", postCallback);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token: first.token,
      body: { projectId: first.projectId, provider: "x", returnUrl: RETURN_URL },
    });
    const connectionId = String(dataOf(started.json).connectionId);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    await database.sql`
      update oauth_states set redirect_uri = ${centralX} where connection_id = ${connectionId}
    `;
    const tampered = await send(
      app,
      `/api/v1/oauth/x/callback?state=${state}&code=auth-code-fixture`,
    );
    expect(tampered.status).toBe(409);
    expect(codeOf(tampered.json)).toBe("state_mismatch");
    expect(calls).toHaveLength(0);
    const other = await send(app, "/api/v1/connections/oauth/start", {
      token: second.token,
      body: { projectId: second.projectId, provider: "x", returnUrl: RETURN_URL },
    });
    expect(
      new URL(String(dataOf(other.json).authorizationUrl)).searchParams.get("redirect_uri"),
    ).toBe(centralX);
  });
});

describe("pending legacy state", () => {
  test("imports a bound state and exchanges the caller verifier", async () => {
    const admin = await project("admin");
    allowPostStart();
    const granted = await send(app, "/api/v1/grants", {
      token: admin.token,
      body: { projectId: admin.projectId, serviceId: "post", scopes: ["oauth.start"] },
    });
    expect(granted.status).toBe(200);
    register("post", admin.projectId, "x", postCallback);
    const post = serviceToken("post", { scopes: ["oauth.start"], actor: "post-owner" });
    const imported = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      headers: {
        "x-forwarded-host": "evil.example",
        "x-project-id": "spoof",
        "x-actor-id": "spoof",
      },
      body: {
        projectId: admin.projectId,
        provider: "x",
        state: "legacy-state-one",
        returnUrl: RETURN_URL,
        generation: 0,
        pkceVerifier: verifier,
        owner: "post-owner",
      },
    });
    expect(imported.status).toBe(200);
    const body = dataOf(imported.json);
    expect(body.projectId).toBe(admin.projectId);
    expect(body.callbackUrl).toBe(postCallback);
    expect(body.provider).toBe("x");
    const connectionId = String(body.connectionId);
    const actor = await database.sql<{ actor_id: string | null }[]>`
      select actor_id from oauth_states where connection_id = ${connectionId}
    `;
    expect(actor[0]?.actor_id).toBe("post-owner");
    const callback = await send(
      app,
      "/api/v1/oauth/x/callback?state=legacy-state-one&code=auth-code-fixture",
      { headers: { "x-forwarded-host": "evil.example" } },
    );
    expect(callback.status).toBe(302);
    const params = new URLSearchParams(calls[0]?.body ?? "");
    expect(params.get("redirect_uri")).toBe(postCallback);
    expect(params.get("code_verifier")).toBe(verifier);
    const location = callback.headers.get("location") ?? "";
    expect(location.includes("issued-access-token")).toBe(false);
    assertSecretFree(imported.text + callback.text, [verifier, "issued-access-token"]);
  });

  test("rejects expiry, replay, owner, project, provider, and generation mismatches", async () => {
    const admin = await project("admin");
    const other = await project("marketing");
    allowPostStart();
    await send(app, "/api/v1/grants", {
      token: admin.token,
      body: { projectId: admin.projectId, serviceId: "post", scopes: ["oauth.start"] },
    });
    register("post", admin.projectId, "x", postCallback);
    const post = serviceToken("post", { scopes: ["oauth.start"], actor: "post-owner" });
    const missingActor = await send(app, "/api/v1/oauth/states/import", {
      token: serviceToken("post", { scopes: ["oauth.start"] }),
      body: importBody(admin.projectId, "legacy-state-actor"),
    });
    expect(missingActor.status).toBe(400);
    expect(codeOf(missingActor.json)).toBe("owner_required");
    const wrongOwner = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      body: { ...importBody(admin.projectId, "legacy-state-owner"), owner: "other-owner" },
    });
    expect(wrongOwner.status).toBe(403);
    expect(codeOf(wrongOwner.json)).toBe("owner_mismatch");
    const expired = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      body: {
        ...importBody(admin.projectId, "legacy-state-expired"),
        expiresAt: "2000-01-01T00:00:00.000Z",
      },
    });
    expect(expired.status).toBe(400);
    expect(codeOf(expired.json)).toBe("state_expired");
    const wrongProject = await send(app, "/api/v1/oauth/states/import", {
      token: serviceToken("marketing", { actor: "marketing-owner" }),
      body: importBody(other.projectId, "legacy-state-project"),
    });
    expect(wrongProject.status).toBe(409);
    expect(codeOf(wrongProject.json)).toBe("callback_not_registered");
    expect(await stateCount()).toBe(0);
    const shortLived = new Date(now.getTime() + 1000).toISOString();
    const durable = new Date(now.getTime() + 9 * 60 * 1000).toISOString();
    const first = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      body: { ...importBody(admin.projectId, "legacy-state-short"), expiresAt: shortLived },
    });
    const second = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      body: { ...importBody(admin.projectId, "legacy-state-kept"), expiresAt: durable },
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    now = new Date(now.getTime() + 2000);
    const expiredCallback = await send(
      app,
      "/api/v1/oauth/x/callback?state=legacy-state-short&code=auth-code-fixture",
    );
    expect(codeOf(expiredCallback.json)).toBe("state_expired");
    expect(calls).toHaveLength(0);
    const kept = await send(
      app,
      "/api/v1/oauth/x/callback?state=legacy-state-kept&code=auth-code-fixture",
    );
    expect(kept.status).toBe(302);
    expect(calls).toHaveLength(1);
    const replay = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      body: importBody(admin.projectId, "legacy-state-kept"),
    });
    expect(replay.status).toBe(409);
    expect(codeOf(replay.json)).toBe("state_replayed");
    const mismatch = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      body: importBody(admin.projectId, "legacy-state-path"),
    });
    const mismatchCallback = await send(
      app,
      "/api/v1/oauth/google/callback?state=legacy-state-path&code=auth-code-fixture",
    );
    expect(codeOf(mismatchCallback.json)).toBe("state_mismatch");
    const pending = await database.sql<{ status: string }[]>`
      select status from connections where id = ${String(dataOf(mismatch.json).connectionId)}
    `;
    expect(pending[0]?.status).toBe("pending");
    const beforeRevoke = await stateCount();
    const revoked = await send(
      app,
      `/api/v1/connections/${String(dataOf(mismatch.json).connectionId)}/revoke`,
      {
        method: "POST",
        token: admin.token,
      },
    );
    expect(revoked.status).toBe(200);
    const stale = await send(app, "/api/v1/oauth/states/import", {
      token: post,
      body: {
        ...importBody(admin.projectId, "legacy-state-stale"),
        connectionId: String(dataOf(mismatch.json).connectionId),
        generation: 0,
      },
    });
    expect(stale.status).toBe(409);
    expect(codeOf(stale.json)).toBe("authorization_stale");
    expect(await stateCount()).toBe(beforeRevoke);
  });

  test("rejects a non-pending connection and a duplicate import", async () => {
    const { token, projectId } = await project();
    register(
      "marketing",
      projectId,
      "google",
      "http://localhost:50300/api/v1/oauth/google/callback",
    );
    const created = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "google",
        authKind: "authorized_user",
        credentials: {
          clientId: "user-client",
          clientSecret: "google-user-client-secret",
          refreshToken: "google-user-refresh-token",
        },
      },
    });
    expect(created.status).toBe(200);
    const kind = await send(app, "/api/v1/oauth/states/import", {
      token: serviceToken("marketing", { actor: "marketing-owner" }),
      body: {
        ...importBody(projectId, "legacy-state-kind"),
        provider: "google",
        connectionId: String(dataOf(created.json).id),
      },
    });
    expect(kind.status).toBe(400);
    expect(codeOf(kind.json)).toBe("auth_kind_not_supported");
    register("marketing", projectId, "x", postCallback);
    const [left, right] = await Promise.all([
      send(app, "/api/v1/oauth/states/import", {
        token: serviceToken("marketing", { actor: "marketing-owner" }),
        body: importBody(projectId, "legacy-state-race"),
      }),
      send(app, "/api/v1/oauth/states/import", {
        token: serviceToken("marketing", { actor: "marketing-owner" }),
        body: importBody(projectId, "legacy-state-race"),
      }),
    ]);
    const statuses = [left.status, right.status].sort();
    expect(statuses).toEqual([200, 409]);
    const failed = left.status === 409 ? left : right;
    expect(codeOf(failed.json)).toBe("state_replayed");
    const connections = await database.sql<
      { count: number }[]
    >`select count(*)::int as count from connections`;
    expect(connections[0]?.count).toBe(2);
    expect(await stateCount()).toBe(1);
  });
});

function importBody(projectId: string, state: string): Record<string, unknown> {
  return {
    projectId,
    provider: "x",
    state,
    returnUrl: RETURN_URL,
    generation: 0,
    pkceVerifier: verifier,
  };
}
