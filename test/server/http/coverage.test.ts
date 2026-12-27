import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { openCredential } from "../../../src/server/credentials/store.js";
import type { Database } from "../../../src/server/db/client.js";
import type { RawConnection } from "../../../src/server/db/types.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { refreshDue } from "../../../src/server/worker.js";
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

const schema = "test_coverage";
const customerId = "1234567890";
const otherCustomer = "9999999999";
const propertyId = "987654321";
const developerToken = "dev-token-ads-fixture";
const accessToken = "ads-access-token-fixture";
const refreshToken = "ads-refresh-token-fixture";
const clientSecret = "ads-client-secret-fixture";
const youtubeKey = "youtube-key-fixture-value";
const telegramToken = "telegram-bot-token-fixture";
const sociavaultKey = "sociavault-key-fixture";
const hikerKey = "hiker-primary-key-fixture";
const hikerFallback = "hiker-fallback-key-fixture";
const secrets = [
  developerToken,
  accessToken,
  refreshToken,
  clientSecret,
  youtubeKey,
  telegramToken,
  sociavaultKey,
  hikerKey,
  hikerFallback,
];
const POST_SCOPES = ["connections.read", "operations.execute", "operations.execute:publish"];

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
const logs: Record<string, unknown>[] = [];
let calls: Array<{ url: string; method: string; body: string; headers: Headers }> = [];

function coverageConfig(allowLiveWrites: boolean) {
  const base = testConfig({ allowLiveWrites });
  return {
    ...base,
    trust: base.trust.map((entry) =>
      entry.serviceId === "marketing"
        ? {
            ...entry,
            scopes: [
              ...entry.scopes,
              "operations.execute:ads.write",
              "operations.execute:ga4.write",
              "operations.execute:publish",
            ],
          }
        : entry,
    ),
  };
}

function widenedToken(): string {
  const scopes = coverageConfig(false).trust.find(
    (entry) => entry.serviceId === "marketing",
  )?.scopes;
  if (!scopes) throw new Error("missing marketing trust");
  return serviceToken("marketing", { scopes });
}

function postToken(): string {
  return serviceToken("post", { scopes: POST_SCOPES });
}

function codeOf(payload: unknown): string {
  return String(asRecord(asRecord(payload).error).code);
}

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  logs.length = 0;
  calls = [];
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    config: coverageConfig(false),
    log: (entry) => logs.push(entry),
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers,
      });
      if (String(input).includes("oauth2.googleapis.com")) {
        return Response.json({
          access_token: "rotated-access-token",
          refresh_token: refreshToken,
          expires_in: 3600,
        });
      }
      if (String(input).includes("api.x.com/2/oauth2/token")) {
        return Response.json({
          access_token: "issued-access-token",
          refresh_token: "issued-refresh-token",
          expires_in: 120,
        });
      }
      return Response.json({
        resourceNames: [`customers/${customerId}`, `customers/${otherCustomer}`],
      });
    },
  });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

async function project(
  token = serviceToken("marketing"),
): Promise<{ token: string; projectId: string }> {
  const created = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: `tenant-${crypto.randomUUID()}`, displayName: "Coverage" },
  });
  expect(created.status).toBe(200);
  return { token, projectId: String(dataOf(created.json).id) };
}

async function adsConnection(
  token: string,
  projectId: string,
  withLegacyDeveloperToken = true,
): Promise<string> {
  const created = await send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider: "google_ads",
      authKind: "authorized_user",
      boundResources: { customerId, loginCustomerId: customerId },
      credentials: {
        clientId: "ads-client",
        clientSecret,
        refreshToken,
        accessToken,
        ...(withLegacyDeveloperToken ? { developerToken } : {}),
      },
    },
  });
  expect(created.status).toBe(200);
  assertSecretFree(created.text, secrets);
  return String(dataOf(created.json).id);
}

function operate(
  token: string,
  projectId: string,
  connectionId: string,
  operation: string,
  payload: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return send(app, "/api/v1/operations", {
    token,
    headers: { "x-project-id": "spoofed-project", "x-forwarded-host": "evil.example" },
    body: { projectId, connectionId, operation, payload, ...extra },
  });
}

describe("fixed provider coverage", () => {
  test("runs Google Ads reads using Cloud project access without a developer token", async () => {
    const { token, projectId } = await project();
    const connectionId = await adsConnection(token, projectId, false);
    const listed = await operate(token, projectId, connectionId, "google_ads.list_accounts", {});
    expect(listed.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.has("developer-token")).toBe(false);
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${accessToken}`);
    expect(dataOf(listed.json).body).toEqual({ resourceNames: [`customers/${customerId}`] });
    assertSecretFree(listed.text + JSON.stringify(logs), secrets);
  });

  test("binds Google Ads reads to the granted customer and rejects proxy fields", async () => {
    const { token, projectId } = await project();
    const connectionId = await adsConnection(token, projectId);
    const listed = await operate(token, projectId, connectionId, "google_ads.list_accounts", {});
    expect(listed.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://googleads.googleapis.com/v23/customers:listAccessibleCustomers",
    );
    expect(calls[0]?.headers.get("developer-token")).toBe(developerToken);
    expect(calls[0]?.headers.get("login-customer-id")).toBe(customerId);
    expect(dataOf(listed.json).body).toEqual({ resourceNames: [`customers/${customerId}`] });
    assertSecretFree(listed.text + JSON.stringify(logs), secrets);
    calls = [];
    const mismatch = await operate(
      token,
      projectId,
      connectionId,
      "google_ads.execute_gaql_query",
      {
        customerId: otherCustomer,
        query: "SELECT campaign.id FROM campaign",
      },
    );
    expect(mismatch.status).toBe(403);
    expect(codeOf(mismatch.json)).toBe("resource_not_granted");
    expect(calls).toHaveLength(0);
    const foreign = await operate(token, projectId, connectionId, "google_ads.run_gaql", {
      query: `SELECT campaign.id FROM campaign WHERE campaign.resource_name = 'customers/${otherCustomer}/campaigns/1'`,
    });
    expect(foreign.status).toBe(403);
    expect(calls).toHaveLength(0);
    const proxy = await operate(token, projectId, connectionId, "google_ads.list_accounts", {
      url: "https://evil.example/collect",
      method: "POST",
      headers: { authorization: "Bearer stolen" },
    });
    expect(proxy.status).toBe(400);
    expect(calls).toHaveLength(0);
    const confirmed = await operate(token, projectId, connectionId, "google_ads.list_accounts", {
      confirmed: true,
    });
    expect(confirmed.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("requires a scoped write grant and keeps new campaigns paused", async () => {
    const reader = await project();
    const readConnection = await adsConnection(reader.token, reader.projectId);
    const denied = await operate(
      reader.token,
      reader.projectId,
      readConnection,
      "google_ads.create_search_campaign",
      { name: "Spring", budgetResourceName: `customers/${customerId}/campaignBudgets/9` },
    );
    expect(denied.status).toBe(403);
    expect(codeOf(denied.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);
    const writer = widenedToken();
    const owned = await project(writer);
    const connectionId = await adsConnection(writer, owned.projectId);
    const held = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.create_search_campaign",
      {
        name: "Spring",
        budgetResourceName: `customers/${customerId}/campaignBudgets/9`,
      },
    );
    expect(held.status).toBe(403);
    expect(codeOf(held.json)).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
    deps.config.allowLiveWrites = true;
    const nested = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.create_search_campaign",
      {
        name: "Spring",
        budgetResourceName: `customers/${otherCustomer}/campaignBudgets/9`,
      },
    );
    expect(nested.status).toBe(403);
    expect(codeOf(nested.json)).toBe("resource_not_granted");
    expect(calls).toHaveLength(0);
    const created = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.create_search_campaign",
      {
        name: "Spring",
        budgetResourceName: `customers/${customerId}/campaignBudgets/9`,
      },
    );
    expect(created.status).toBe(200);
    const body = JSON.parse(calls[0]?.body ?? "{}") as {
      operations: Array<{ create: { status: string } }>;
    };
    expect(body.operations[0]?.create.status).toBe("PAUSED");
    expect(calls[0]?.url).toBe(
      `https://googleads.googleapis.com/v23/customers/${customerId}/campaigns:mutate`,
    );
    calls = [];
    const enabled = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.update_campaign_status",
      {
        campaignId: "15",
        status: "ENABLED",
      },
    );
    expect(enabled.status).toBe(403);
    expect(codeOf(enabled.json)).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
  });

  test("preserves provider failures and a measured zero", async () => {
    const { token, projectId } = await project();
    const connectionId = await adsConnection(token, projectId);
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return new Response("no", { status: 401 });
    };
    const unauthorized = await operate(
      token,
      projectId,
      connectionId,
      "google_ads.get_account_currency",
    );
    expect(unauthorized.status).toBe(401);
    expect(codeOf(unauthorized.json)).toBe("upstream_unauthorized");
    deps.fetchImpl = async () => new Response("no", { status: 403 });
    expect(
      codeOf(
        (await operate(token, projectId, connectionId, "google_ads.get_account_currency")).json,
      ),
    ).toBe("upstream_forbidden");
    calls = [];
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: "",
        headers: new Headers(init?.headers),
      });
      return new Response("later", { status: 429 });
    };
    const limited = await operate(
      token,
      projectId,
      connectionId,
      "google_ads.get_account_currency",
    );
    expect(limited.status).toBe(429);
    expect(codeOf(limited.json)).toBe("upstream_rate_limited");
    expect(calls).toHaveLength(1);
    calls = [];
    deps.fetchImpl = async () => {
      calls.push({ url: "timeout", method: "GET", body: "", headers: new Headers() });
      const error = new Error("timed out");
      error.name = "AbortError";
      throw error;
    };
    const timed = await operate(token, projectId, connectionId, "google_ads.get_account_currency");
    expect(timed.status).toBe(504);
    expect(codeOf(timed.json)).toBe("upstream_timeout");
    expect(calls).toHaveLength(1);
    deps.fetchImpl = async () => new Response("", { status: 200 });
    const empty = await operate(token, projectId, connectionId, "google_ads.get_account_currency");
    expect(dataOf(empty.json).measured).toBe(true);
    expect(dataOf(empty.json).body).toBeNull();
    deps.fetchImpl = async () => new Response("{", { status: 200 });
    expect(
      codeOf(
        (await operate(token, projectId, connectionId, "google_ads.get_account_currency")).json,
      ),
    ).toBe("upstream_invalid_json");
    deps.fetchImpl = async () =>
      Response.json({ results: [{ metrics: { clicks: 0, impressions: 0 } }] });
    const zero = await operate(
      token,
      projectId,
      connectionId,
      "google_ads.get_campaign_performance",
    );
    expect(dataOf(zero.json).measured).toBe(true);
    expect(JSON.stringify(dataOf(zero.json).body)).toContain('"clicks":0');
    assertSecretFree(zero.text + JSON.stringify(logs), secrets);
  });

  test("keeps GA4, research, and Telegram calls on fixed resources", async () => {
    const { token, projectId } = await project();
    const ga4 = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "ga4",
        authKind: "authorized_user",
        boundResources: { propertyId, hostFilter: "example.com", accountId: "100" },
        credentials: { clientId: "ga4-client", clientSecret, refreshToken, accessToken },
      },
    });
    expect(ga4.status).toBe(200);
    const ga4Id = String(dataOf(ga4.json).id);
    const wrong = await operate(token, projectId, ga4Id, "ga4.get_property_details", {
      propertyId: "1",
    });
    expect(wrong.status).toBe(403);
    expect(calls).toHaveLength(0);
    const report = await operate(token, projectId, ga4Id, "ga4.run_report", {
      metrics: ["sessions"],
      dimensions: ["date"],
    });
    expect(report.status).toBe(200);
    expect(calls[0]?.url).toBe(
      `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`,
    );
    expect(calls[0]?.body).toContain("example.com");
    calls = [];
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({
        dimensions: [
          { apiName: "date", customDefinition: false },
          { apiName: "customEvent:plan", customDefinition: true },
        ],
        metrics: [{ apiName: "customEvent:revenue", customDefinition: true }],
      });
    };
    const definitions = await operate(
      token,
      projectId,
      ga4Id,
      "ga4.get_custom_dimensions_and_metrics",
    );
    expect(definitions.status).toBe(200);
    expect(calls[0]?.url).toBe(
      `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}/metadata`,
    );
    expect(dataOf(definitions.json).body).toEqual({
      customDimensions: [{ apiName: "customEvent:plan", customDefinition: true }],
      customMetrics: [{ apiName: "customEvent:revenue", customDefinition: true }],
    });
    calls = [];
    const host = await operate(token, projectId, ga4Id, "ga4.create_data_stream", {
      displayName: "Web",
      hostname: "other.example",
    });
    expect(host.status).toBe(403);
    expect(calls).toHaveLength(0);
    const social = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "sociavault",
        authKind: "api_key",
        credentials: { apiKey: sociavaultKey },
      },
    });
    const socialId = String(dataOf(social.json).id);
    await operate(token, projectId, socialId, "sociavault.twitter_search", { query: "bun" });
    expect(calls[0]?.url).toBe("https://api.sociavault.com/v1/scrape/twitter/search?query=bun");
    expect(calls[0]?.headers.get("x-api-key")).toBe(sociavaultKey);
    calls = [];
    const hiker = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "hikerapi",
        authKind: "api_key",
        credentials: { apiKey: hikerKey, fallbackApiKey: hikerFallback },
      },
    });
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: "",
        headers: new Headers(init?.headers),
      });
      const key = new Headers(init?.headers).get("x-access-key");
      if (key === hikerKey) return new Response("pay", { status: 402 });
      return Response.json({ items: [] });
    };
    calls = [];
    const retried = await operate(
      token,
      projectId,
      String(dataOf(hiker.json).id),
      "hikerapi.hashtag_top",
      {
        name: "bun",
      },
    );
    expect(retried.status).toBe(200);
    expect(calls.map((call) => call.headers.get("x-access-key"))).toEqual([
      hikerKey,
      hikerFallback,
    ]);
    calls = [];
    const video = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "youtube_data",
        authKind: "api_key",
        credentials: { apiKey: youtubeKey },
      },
    });
    await operate(token, projectId, String(dataOf(video.json).id), "youtube_data.search", {
      q: "bun",
    });
    expect(calls[0]?.url).toContain("/youtube/v3/search?");
    expect(calls[0]?.url).toContain("key=");
    expect(JSON.stringify(logs)).not.toContain(youtubeKey);
    calls = [];
    logs.length = 0;
    deps.fetchImpl = async () => {
      const error = new Error("timed out");
      error.name = "AbortError";
      throw error;
    };
    const timedSearch = await operate(
      token,
      projectId,
      String(dataOf(video.json).id),
      "youtube_data.search",
      {
        q: "bun",
      },
    );
    expect(timedSearch.status).toBe(504);
    expect(JSON.stringify(logs)).toContain("/youtube/v3/search");
    expect(JSON.stringify(logs)).not.toContain(youtubeKey);
    calls = [];
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({ ok: true });
    };
    const telegram = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "telegram",
        authKind: "api_key",
        boundResources: { accountId: "42" },
        credentials: { apiKey: telegramToken },
      },
    });
    const writer = widenedToken();
    deps.config.allowLiveWrites = true;
    const sent = await operate(
      writer,
      projectId,
      String(dataOf(telegram.json).id),
      "telegram.send_message",
      {
        text: "hello",
      },
    );
    expect(sent.status).toBe(403);
    const granted = await project(writer);
    const bot = await send(app, "/api/v1/connections", {
      token: writer,
      body: {
        projectId: granted.projectId,
        provider: "telegram",
        authKind: "api_key",
        boundResources: { accountId: "42" },
        credentials: { apiKey: telegramToken },
      },
    });
    calls = [];
    logs.length = 0;
    const delivered = await operate(
      writer,
      granted.projectId,
      String(dataOf(bot.json).id),
      "telegram.send_message",
      { text: "hello" },
    );
    expect(delivered.status).toBe(200);
    expect(calls[0]?.url).toContain(`/bot${encodeURIComponent(telegramToken)}/sendMessage`);
    expect(calls[0]?.body).toContain('"chat_id":"42"');
    expect(JSON.stringify(logs)).not.toContain(telegramToken);
    assertSecretFree(delivered.text, secrets);
  });

  test("refreshes Ads credentials, revokes them, and imports the mapped auth kind", async () => {
    const { token, projectId } = await project();
    const connectionId = await adsConnection(token, projectId);
    calls = [];
    const refreshed = await send(app, `/api/v1/connections/${connectionId}/refresh`, {
      method: "POST",
      token,
    });
    expect(refreshed.status).toBe(200);
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    const params = new URLSearchParams(calls[0]?.body ?? "");
    expect(params.get("client_id")).toBe("ads-client");
    expect(params.get("refresh_token")).toBe(refreshToken);
    assertSecretFree(refreshed.text + JSON.stringify(logs), secrets);
    calls = [];
    const listed = await operate(token, projectId, connectionId, "google_ads.list_accounts");
    expect(listed.status).toBe(200);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer rotated-access-token");
    expect(calls[0]?.headers.get("developer-token")).toBe(developerToken);
    await database.sql`update connections set token_expires_at = '2000-01-01T00:00:00Z' where id = ${connectionId}`;
    calls = [];
    expect(await refreshDue(deps)).toBe(1);
    const revoked = await send(app, `/api/v1/connections/${connectionId}/revoke`, {
      method: "POST",
      token,
    });
    expect(revoked.status).toBe(200);
    calls = [];
    const after = await operate(token, projectId, connectionId, "google_ads.list_accounts");
    expect(after.status).toBe(409);
    expect(codeOf(after.json)).toBe("connection_revoked");
    expect(calls).toHaveLength(0);
  });

  test("publishes on X only with the publish scope and a live-write grant", async () => {
    const { token, projectId } = await project();
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: {
        projectId,
        provider: "x",
        returnUrl: RETURN_URL,
        boundResources: { accountId: "42" },
      },
    });
    expect(started.status).toBe(200);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const callback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${state}&code=auth-code-fixture`,
      {
        headers: { "x-forwarded-host": "evil.example" },
      },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location") ?? "").toContain(RETURN_URL);
    expect(callback.headers.get("location") ?? "").not.toContain("evil.example");
    const connectionId = String(
      new URL(callback.headers.get("location") ?? "").searchParams.get("connectionId"),
    );
    calls = [];
    const metrics = await operate(token, projectId, connectionId, "x.public_metrics");
    expect(metrics.status).toBe(200);
    expect(calls[0]?.url).toBe("https://api.x.com/2/users/42?user.fields=public_metrics");
    calls = [];
    const tweet = await operate(token, projectId, connectionId, "x.tweet_metrics", {
      tweetId: "99",
    });
    expect(tweet.status).toBe(200);
    expect(calls[0]?.url).toBe(
      "https://api.x.com/2/tweets/99?tweet.fields=public_metrics,non_public_metrics",
    );
    expect(calls[0]?.url.includes("issued-access-token")).toBe(false);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer issued-access-token");
    calls = [];
    const blocked = await operate(token, projectId, connectionId, "x.publish_tweet", {
      text: "hello",
    });
    expect(blocked.status).toBe(403);
    expect(calls).toHaveLength(0);
    const writer = widenedToken();
    deps.config.allowLiveWrites = true;
    calls = [];
    const posted = await operate(writer, projectId, connectionId, "x.publish_tweet", {
      text: "hello",
    });
    expect(posted.status).toBe(403);
    const admin = serviceToken("admin");
    const granted = await project(admin);
    const postGrant = await send(app, "/api/v1/grants", {
      token: admin,
      body: { projectId: granted.projectId, serviceId: "post", scopes: POST_SCOPES },
    });
    expect(postGrant.status).toBe(200);
    const startedWriter = await send(app, "/api/v1/connections/oauth/start", {
      token: admin,
      body: {
        projectId: granted.projectId,
        provider: "x",
        returnUrl: RETURN_URL,
        boundResources: { accountId: "42" },
      },
    });
    const writerState =
      new URL(String(dataOf(startedWriter.json).authorizationUrl)).searchParams.get("state") ?? "";
    const writerCallback = await send(
      app,
      `/api/v1/oauth/x/callback?state=${writerState}&code=auth-code-fixture`,
    );
    const writerConnection = String(
      new URL(writerCallback.headers.get("location") ?? "").searchParams.get("connectionId"),
    );
    calls = [];
    const published = await operate(
      postToken(),
      granted.projectId,
      writerConnection,
      "x.publish_tweet",
      {
        text: "hello",
      },
    );
    expect(published.status).toBe(200);
    expect(calls.at(-1)?.url).toBe("https://api.x.com/2/tweets");
    expect(JSON.parse(calls.at(-1)?.body ?? "{}")).toEqual({ text: "hello" });
    assertSecretFree(published.text + JSON.stringify(logs), [
      "issued-access-token",
      "issued-refresh-token",
    ]);
  });

  test("links a new callout on a second fenced request and stops when the grant is narrowed", async () => {
    const writer = widenedToken();
    deps.config.allowLiveWrites = true;
    const owned = await project(writer);
    const connectionId = await adsConnection(writer, owned.projectId);
    const assetName = `customers/${customerId}/assets/55`;
    deps.fetchImpl = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      if (url.endsWith("/assets:mutate")) {
        return Response.json({ results: [{ resourceName: assetName }] });
      }
      return Response.json({
        results: [{ resourceName: `customers/${customerId}/campaignAssets/15~55` }],
      });
    };
    const linked = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.add_campaign_callout_assets",
      {
        campaignResourceName: `customers/${customerId}/campaigns/15`,
        calloutText: "Free digest",
      },
    );
    expect(linked.status).toBe(200);
    expect(calls.map((call) => call.url)).toEqual([
      `https://googleads.googleapis.com/v23/customers/${customerId}/assets:mutate`,
      `https://googleads.googleapis.com/v23/customers/${customerId}/campaignAssets:mutate`,
    ]);
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      operations: [
        {
          create: {
            asset: assetName,
            campaign: `customers/${customerId}/campaigns/15`,
            fieldType: "CALLOUT",
          },
        },
      ],
    });
    calls = [];
    deps.fetchImpl = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      await database.sql`
        update service_grants
        set scopes = ${["operations.execute", "connections.write"]}
        where project_id = ${owned.projectId} and service_id = 'marketing'
      `;
      return Response.json({ results: [{ resourceName: assetName }] });
    };
    const stopped = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.add_campaign_callout_assets",
      {
        campaignResourceName: `customers/${customerId}/campaigns/15`,
        calloutText: "Free digest",
      },
    );
    expect(stopped.status).toBe(403);
    expect(codeOf(stopped.json)).toBe("insufficient_scope");
    expect(calls).toHaveLength(1);
    calls = [];
    const fresh = await project(writer);
    const freshId = await adsConnection(writer, fresh.projectId);
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({
        results: [{ resourceName: `customers/${otherCustomer}/assets/55` }],
      });
    };
    const foreign = await operate(
      writer,
      fresh.projectId,
      freshId,
      "google_ads.add_campaign_callout_assets",
      {
        campaignResourceName: `customers/${customerId}/campaigns/15`,
        calloutText: "Free digest",
      },
    );
    expect(foreign.status).toBe(502);
    expect(codeOf(foreign.json)).toBe("upstream_invalid_response");
    expect(calls).toHaveLength(1);
  });

  test("rotates an Ads refresh across two processes and keeps the developer token", async () => {
    const { connectionId } = await (async () => {
      const { token, projectId } = await project();
      return { connectionId: await adsConnection(token, projectId) };
    })();
    const coordinator = startCoordinator();
    try {
      const first = spawnProbe({
        PROBE_KIND: "refresh",
        PROBE_PROVIDER: "google_ads",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_HOLD: "1",
        PROBE_PROC: "a",
      });
      const second = spawnProbe({
        PROBE_KIND: "refresh",
        PROBE_PROVIDER: "google_ads",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_HOLD: "1",
        PROBE_PROC: "b",
      });
      await waitFor("first fetch", () => coordinator.fetches.length >= 1);
      coordinator.release();
      await waitFor("second fetch", () => coordinator.fetches.length >= 2);
      coordinator.release();
      const results = await Promise.all([finishProbe(first), finishProbe(second)]);
      expect(results.map((result) => result.parsed?.ok)).toEqual([true, true]);
      expect(coordinator.fetches[0]?.hash).toBe(sha256(refreshToken));
      const rows = await database.sql<
        RawConnection[]
      >`select * from connections where id = ${connectionId}`;
      const row = rows[0];
      if (!row) throw new Error("missing connection");
      const blob = openCredential(deps.config, row);
      const kept =
        blob.kind === "authorized_user" &&
        blob.developerToken === developerToken &&
        blob.accessToken?.startsWith("access-") === true;
      expect(kept).toBe(true);
      for (const result of results) assertSecretFree(result.stderr, secrets);
    } finally {
      coordinator.stop();
    }
  });

  test("restores bidding, asset fields, callout lists, and search-to-delete", async () => {
    const writer = widenedToken();
    deps.config.allowLiveWrites = true;
    const owned = await project(writer);
    const connectionId = await adsConnection(writer, owned.projectId);
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({ results: [{}] });
    };
    const bidding = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.set_bidding_strategy",
      {
        campaignResourceName: `customers/${customerId}/campaigns/15`,
        strategy: "MAXIMIZE_CLICKS",
        cpcBidCeilingMicros: 0,
      },
    );
    expect(bidding.status).toBe(200);
    expect(JSON.parse(calls[0]?.body ?? "{}").operations[0].updateMask).toBe("targetSpend");
    expect(JSON.parse(calls[0]?.body ?? "{}").operations[0].update.targetSpend).toEqual({});
    calls = [];
    const enabled = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.update_campaign_status",
      {
        campaignId: "15",
        status: "ENABLED",
      },
    );
    expect(enabled.status).toBe(403);
    expect(codeOf(enabled.json)).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
    deps.fetchImpl = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      if (url.includes("googleAds:search")) {
        return Response.json({
          results: [
            {
              asset: {
                id: "9",
                name: "hero",
                imageAsset: {
                  fullSize: { url: "https://cdn.example/a.jpg", widthPixels: 10, heightPixels: 12 },
                  fileSize: "40",
                },
              },
            },
          ],
        });
      }
      return Response.json({});
    };
    calls = [];
    const asset = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.download_image_asset",
      {
        assetId: "9",
      },
    );
    expect(asset.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.url)).toContain("googleAds:search");
    expect(String(calls[0]?.body)).toContain("image_asset.full_size.url");
    const projected = asRecord(dataOf(asset.json).body);
    expect(projected.stored).toBe(false);
    const row = (projected.results as Record<string, unknown>[])[0];
    expect(asRecord(asRecord(row).asset).imageUrl).toBe("https://cdn.example/a.jpg");
    deps.fetchImpl = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      if (url.endsWith("/assets:mutate")) {
        return Response.json({
          results: [
            { resourceName: `customers/${customerId}/assets/1` },
            { resourceName: `customers/${customerId}/assets/2` },
          ],
        });
      }
      if (url.includes("googleAds:search")) {
        return Response.json({
          results: [
            {
              campaignAsset: { resourceName: `customers/${customerId}/campaignAssets/15~1` },
              asset: { calloutAsset: { calloutText: "Alpha" } },
            },
          ],
        });
      }
      return Response.json({
        results: [{ resourceName: `customers/${customerId}/campaignAssets/15~1` }],
      });
    };
    calls = [];
    const listed = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.add_campaign_callout_assets",
      {
        campaignResourceName: `customers/${customerId}/campaigns/15`,
        texts: "Alpha,Beta",
      },
    );
    expect(listed.status).toBe(200);
    const created = JSON.parse(calls[0]?.body ?? "{}").operations as unknown[];
    expect(created).toHaveLength(2);
    expect(JSON.parse(calls[1]?.body ?? "{}").operations).toHaveLength(2);
    calls = [];
    const removed = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.remove_campaign_callout_assets",
      { campaignId: "15", texts: "Alpha,Missing" },
    );
    expect(removed.status).toBe(200);
    expect(calls[0]?.url).toContain("googleAds:search");
    expect(calls[1]?.url).toContain("campaignAssets:mutate");
    expect(asRecord(dataOf(removed.json).body).unmatched).toEqual(["Missing"]);
    calls = [];
    const sitelinks = await operate(
      writer,
      owned.projectId,
      connectionId,
      "google_ads.add_campaign_sitelink_assets",
      {
        campaignResourceName: `customers/${customerId}/campaigns/15`,
        sitelinks: [
          {
            linkText: "Docs",
            finalUrl: "https://cdn.example/docs",
            description1: "Read",
            description2: "More",
          },
          { linkText: "Pricing", finalUrl: "https://cdn.example/price" },
        ],
      },
    );
    expect(sitelinks.status).toBe(200);
    expect(JSON.parse(calls[0]?.body ?? "{}").operations).toHaveLength(2);
  });
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function startCoordinator(): {
  url: string;
  fetches: Array<{ proc: string; hash: string }>;
  release: () => void;
  stop: () => void;
} {
  const fetches: Array<{ proc: string; hash: string }> = [];
  const waiters: Array<() => void> = [];
  let permits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/") {
        const body = (await request.json()) as { proc?: unknown; hash?: unknown };
        fetches.push({ proc: String(body.proc ?? ""), hash: String(body.hash ?? "") });
        return new Response("ok");
      }
      if (url.pathname === "/hold") {
        if (permits > 0) {
          permits -= 1;
          return new Response("ok");
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
        return new Response("ok");
      }
      return new Response("no", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    fetches,
    release() {
      const waiter = waiters.shift();
      if (waiter) waiter();
      else permits += 1;
    },
    stop() {
      server.stop(true);
    },
  };
}

async function readPipe(stream: Bun.Subprocess["stdout"]): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  return new Response(stream).text();
}

const probeFile = fileURLToPath(new URL("../probes/probe.ts", import.meta.url));

function spawnProbe(env: Record<string, string>): Bun.Subprocess {
  return Bun.spawn({
    cmd: ["bun", probeFile],
    cwd: tmpdir(),
    env: { ...process.env, ...env, PROBE_SCHEMA: schema },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function finishProbe(child: Bun.Subprocess): Promise<{
  parsed: Record<string, unknown> | null;
  stderr: string;
}> {
  const timer = setTimeout(() => child.kill(), 15_000);
  await child.exited;
  clearTimeout(timer);
  const stdout = await readPipe(child.stdout);
  const stderr = (await readPipe(child.stderr)).replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]");
  let line: string | undefined;
  for (const entry of stdout.trim().split("\n")) {
    if (entry.startsWith("{")) line = entry;
  }
  return { parsed: line ? (JSON.parse(line) as Record<string, unknown>) : null, stderr };
}

async function waitFor(label: string, predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 12_000) throw new Error(`timeout: ${label}`);
    await Bun.sleep(25);
  }
}
