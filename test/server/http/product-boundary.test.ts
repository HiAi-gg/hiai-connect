import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import type { ServiceId } from "../../../src/server/providers/catalog.js";
import { RETURN_URL, serviceToken, testConfig } from "../fixtures.js";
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

const schema = "test_product_owner";
const PUBLISH = "operations.execute:publish";
const X_ACCOUNT = "1000000001";
const IG_ACCOUNT = "17841400000000002";
const TG_CHAT = "424242";
const X_SECRET = "x-access-fixture-owner";
const IG_SECRET = "ig-access-fixture-owner";
const TG_SECRET = "telegram-bot-fixture-owner";
const POST_SCOPES = ["connections.read", "operations.execute", PUBLISH];

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: string[] = [];

function boundaryConfig(allowLiveWrites: boolean) {
  const base = testConfig({ allowLiveWrites, publicUrl: "http://127.0.0.1" });
  return {
    ...base,
    trust: base.trust.map((entry) => {
      if (entry.serviceId === "post") return entry;
      return { ...entry, scopes: [...entry.scopes, PUBLISH] };
    }),
  };
}

function scopesFor(serviceId: ServiceId): string[] {
  const trust = boundaryConfig(true).trust.find((entry) => entry.serviceId === serviceId);
  if (!trust) throw new Error(`missing trust for ${serviceId}`);
  return trust.scopes;
}

function codeOf(json: unknown): string {
  return String(asRecord(asRecord(json).error).code ?? "");
}

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  calls = [];
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    config: boundaryConfig(true),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (url.includes("oauth2/token") || url.includes("oauth/token")) {
        return Response.json({
          token_type: "bearer",
          access_token: X_SECRET,
          refresh_token: "x-refresh-fixture-owner",
          expires_in: 3600,
          scope: "tweet.read tweet.write users.read offline.access",
        });
      }
      if (url.includes("/users/me")) {
        return Response.json({ data: { id: X_ACCOUNT, username: "fixture", name: "Fixture" } });
      }
      return Response.json({
        id: "synthetic-tweet",
        user_id: IG_ACCOUNT,
        username: "fixture",
        ok: true,
        data: { id: X_ACCOUNT, username: "fixture" },
      });
    },
  });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

async function openProject(): Promise<{ admin: string; projectId: string }> {
  const admin = serviceToken("admin");
  const created = await send(app, "/api/v1/projects", {
    token: admin,
    body: {
      sourceService: "marketing",
      sourceTenant: `owner-${crypto.randomUUID()}`,
      displayName: "Owner boundary",
    },
  });
  expect(created.status).toBe(200);
  return { admin, projectId: String(dataOf(created.json).id) };
}

async function ensureGrant(projectId: string, serviceId: ServiceId, scopes: string[]) {
  const granted = await send(app, "/api/v1/grants", {
    method: serviceId === "admin" ? "PUT" : "POST",
    token: serviceToken("admin"),
    body: { projectId, serviceId, scopes },
  });
  expect(granted.status).toBe(200);
}

async function connect(projectId: string, body: Record<string, unknown>): Promise<string> {
  const created = await send(app, "/api/v1/connections", {
    token: serviceToken("admin"),
    body: { projectId, ...body },
  });
  expect(created.status).toBe(200);
  return String(dataOf(created.json).id);
}

async function connectX(projectId: string): Promise<string> {
  const admin = serviceToken("admin");
  const started = await send(app, "/api/v1/connections/oauth/start", {
    token: admin,
    body: { projectId, provider: "x", returnUrl: RETURN_URL },
  });
  expect(started.status).toBe(200);
  const authorization = new URL(String(dataOf(started.json).authorizationUrl));
  const state = authorization.searchParams.get("state");
  expect(state).not.toBeNull();
  const finished = await send(
    app,
    `/api/v1/oauth/x/callback?code=fixture-code&state=${encodeURIComponent(state ?? "")}`,
    { method: "GET" },
  );
  const listed = await send(app, `/api/v1/connections?projectId=${projectId}`, { token: admin });
  expect(listed.status).toBe(200);
  const rows = dataOf(listed.json).connections;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error(`x oauth callback ${finished.status} ${finished.text}`);
  }
  const row = asRecord(rows[0]);
  expect(row.provider).toBe("x");
  calls = [];
  return String(row.id);
}

function instagramBody(): Record<string, unknown> {
  return {
    provider: "instagram",
    authKind: "oauth",
    boundResources: { accountId: IG_ACCOUNT },
    credentials: { accessToken: IG_SECRET },
    scopes: ["instagram_business_basic", "instagram_business_content_publish"],
  };
}

function telegramBody(): Record<string, unknown> {
  return {
    provider: "telegram",
    authKind: "api_key",
    boundResources: { accountId: TG_CHAT },
    credentials: { apiKey: TG_SECRET },
  };
}

async function operate(
  token: string,
  projectId: string,
  connectionId: string,
  operation: string,
  payload: Record<string, unknown>,
) {
  return send(app, "/api/v1/operations", {
    token,
    body: { projectId, connectionId, operation, payload },
  });
}

describe("social product owner HTTP boundary", () => {
  test("denies kit, admin, and marketing social writes before any provider fetch", async () => {
    const { projectId } = await openProject();
    const xId = await connectX(projectId);
    const igId = await connect(projectId, instagramBody());
    for (const serviceId of ["kit", "admin", "marketing"] as const) {
      const scopes = scopesFor(serviceId);
      await ensureGrant(projectId, serviceId, scopes);
      const token = serviceToken(serviceId, { scopes });
      calls = [];
      const tweet = await operate(token, projectId, xId, "x.publish_tweet", { text: "fixture" });
      expect(tweet.status).toBe(403);
      expect(codeOf(tweet.json)).toBe("product_owner_denied");
      expect(calls).toHaveLength(0);
      assertSecretFree(tweet.text, [X_SECRET, IG_SECRET]);
      const social = await operate(token, projectId, igId, "instagram.publish", {
        caption: "fixture",
        mediaUrl: "https://cdn.example/a.jpg",
      });
      expect(social.status).toBe(403);
      expect(codeOf(social.json)).toBe("product_owner_denied");
      expect(calls).toHaveLength(0);
      assertSecretFree(social.text, [X_SECRET, IG_SECRET]);
    }
  });

  test("keeps post behind the live-write flag and the publish scope", async () => {
    const { projectId } = await openProject();
    await ensureGrant(projectId, "post", POST_SCOPES);
    const xId = await connectX(projectId);
    const post = serviceToken("post", { scopes: POST_SCOPES });
    deps.config.allowLiveWrites = false;
    const disabled = await operate(post, projectId, xId, "x.publish_tweet", { text: "fixture" });
    expect(disabled.status).toBe(403);
    expect(codeOf(disabled.json)).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
    deps.config.allowLiveWrites = true;
    const narrow = serviceToken("post", { scopes: ["operations.execute"] });
    const missing = await operate(narrow, projectId, xId, "x.publish_tweet", { text: "fixture" });
    expect(missing.status).toBe(403);
    expect(codeOf(missing.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
  });

  test("lets a permitted post caller reach only the synthetic provider", async () => {
    const { projectId } = await openProject();
    await ensureGrant(projectId, "post", POST_SCOPES);
    const xId = await connectX(projectId);
    const post = serviceToken("post", { scopes: POST_SCOPES });
    const published = await operate(post, projectId, xId, "x.publish_tweet", {
      text: "synthetic only",
    });
    expect(published.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.startsWith("POST ")).toBe(true);
    expect(calls[0]?.endsWith("/2/tweets")).toBe(true);
    const data = dataOf(published.json);
    expect(data.provider).toBe("x");
    expect(data.operation).toBe("x.publish_tweet");
    expect(asRecord(data.body).id).toBe("synthetic-tweet");
    assertSecretFree(published.text, [X_SECRET]);
  });

  test("leaves social reads available to a non-post caller", async () => {
    const { projectId } = await openProject();
    const readScopes = ["connections.read", "operations.execute"];
    await ensureGrant(projectId, "kit", readScopes);
    const igId = await connect(projectId, instagramBody());
    const profile = await operate(
      serviceToken("kit", { scopes: readScopes }),
      projectId,
      igId,
      "instagram.profile",
      {},
    );
    expect(profile.status).toBe(200);
    expect(calls).toEqual(["GET https://graph.instagram.com/v22.0/me?fields=user_id,username"]);
    assertSecretFree(profile.text, [IG_SECRET]);
  });

  test("keeps telegram notifications on the existing publish gate for marketing", async () => {
    const { projectId } = await openProject();
    const scopes = scopesFor("marketing");
    await ensureGrant(projectId, "marketing", scopes);
    const tgId = await connect(projectId, telegramBody());
    const marketing = serviceToken("marketing", { scopes });
    deps.config.allowLiveWrites = false;
    const blocked = await operate(marketing, projectId, tgId, "telegram.send_message", {
      text: "fixture notice",
    });
    expect(blocked.status).toBe(403);
    expect(codeOf(blocked.json)).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
    deps.config.allowLiveWrites = true;
    const sent = await operate(marketing, projectId, tgId, "telegram.send_message", {
      text: "fixture notice",
    });
    expect(sent.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/sendMessage");
    expect(dataOf(sent.json).provider).toBe("telegram");
    assertSecretFree(sent.text, [TG_SECRET]);
  });

  test("still denies a project mismatch and a revoked grant or connection", async () => {
    const first = await openProject();
    const second = await openProject();
    await ensureGrant(first.projectId, "post", POST_SCOPES);
    await ensureGrant(second.projectId, "post", POST_SCOPES);
    const xId = await connectX(first.projectId);
    const post = serviceToken("post", { scopes: POST_SCOPES });
    const mismatch = await operate(post, second.projectId, xId, "x.publish_tweet", {
      text: "fixture",
    });
    expect(mismatch.status).toBe(403);
    expect(codeOf(mismatch.json)).toBe("project_mismatch");
    expect(calls).toHaveLength(0);
    const revokedGrant = await send(app, "/api/v1/grants/revoke", {
      method: "POST",
      token: first.admin,
      body: { projectId: first.projectId, serviceId: "post" },
    });
    expect(revokedGrant.status).toBe(200);
    const afterGrant = await operate(post, first.projectId, xId, "x.publish_tweet", {
      text: "fixture",
    });
    expect(afterGrant.status).toBe(403);
    expect(codeOf(afterGrant.json)).toBe("project_not_granted");
    expect(calls).toHaveLength(0);
    await ensureGrant(first.projectId, "post", POST_SCOPES);
    const revoked = await send(app, `/api/v1/connections/${xId}/revoke`, {
      method: "POST",
      token: first.admin,
    });
    expect(revoked.status).toBe(200);
    const afterConnection = await operate(post, first.projectId, xId, "x.publish_tweet", {
      text: "fixture",
    });
    expect(afterConnection.status).toBe(409);
    expect(codeOf(afterConnection.json)).toBe("connection_revoked");
    expect(calls).toEqual(["POST https://api.x.com/2/oauth2/revoke"]);
    assertSecretFree(afterConnection.text, [X_SECRET]);
  });
});
