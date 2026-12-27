import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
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

const schema = "test_social";
const igToken = "ig-access-fixture";
const accountId = "17841400000000001";
const POST_SCOPES = ["connections.read", "operations.execute", "operations.execute:publish"];

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: Array<{ url: string; method: string; body: string; headers: Headers }> = [];

function socialConfig() {
  const base = testConfig({
    allowLiveWrites: false,
    appCredentials: {
      google: { clientId: "google-client", clientSecret: "google-app-secret" },
      x: { clientId: "x-client", clientSecret: "x-app-secret" },
      instagram: { clientId: "ig-app", clientSecret: "ig-app-secret" },
      tiktok: { clientId: "tt-key", clientSecret: "tt-secret" },
    },
  });
  return {
    ...base,
    trust: base.trust.map((entry) =>
      entry.serviceId === "marketing"
        ? { ...entry, scopes: [...entry.scopes, "operations.execute:publish"] }
        : entry,
    ),
  };
}

function writerToken(): string {
  const scopes = socialConfig().trust.find((entry) => entry.serviceId === "marketing")?.scopes;
  if (!scopes) throw new Error("missing marketing trust");
  return serviceToken("marketing", { scopes });
}

function postToken(): string {
  return serviceToken("post", { scopes: POST_SCOPES });
}

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  calls = [];
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    config: socialConfig(),
    fetchImpl: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({ user_id: accountId, username: "fixture" });
    },
  });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

async function project(token: string): Promise<string> {
  const created = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: `social-${crypto.randomUUID()}`, displayName: "Social" },
  });
  expect(created.status).toBe(200);
  return String(dataOf(created.json).id);
}

async function adminProject(): Promise<string> {
  const created = await send(app, "/api/v1/projects", {
    token: serviceToken("admin"),
    body: {
      sourceService: "marketing",
      sourceTenant: `social-${crypto.randomUUID()}`,
      displayName: "Social",
    },
  });
  expect(created.status).toBe(200);
  return String(dataOf(created.json).id);
}

async function grant(projectId: string, serviceId: string, scopes: string[]) {
  const granted = await send(app, "/api/v1/grants", {
    token: serviceToken("admin"),
    body: { projectId, serviceId, scopes },
  });
  expect(granted.status).toBe(200);
}

describe("native social transports", () => {
  test("starts Instagram and TikTok authorize URLs without PKCE", async () => {
    const token = serviceToken("marketing");
    const projectId = await project(token);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "instagram", returnUrl: RETURN_URL },
    });
    expect(started.status).toBe(200);
    const url = new URL(String(dataOf(started.json).authorizationUrl));
    expect(url.origin).toBe("https://www.instagram.com");
    expect(url.searchParams.get("enable_fb_login")).toBe("0");
    expect(url.searchParams.get("code_challenge")).toBeNull();
    expect(url.searchParams.get("scope")).toContain("instagram_business_content_publish");
    const tiktok = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "tiktok", returnUrl: RETURN_URL },
    });
    const tiktokUrl = new URL(String(dataOf(tiktok.json).authorizationUrl));
    expect(tiktokUrl.searchParams.get("client_key")).toBe("tt-key");
    expect(tiktokUrl.searchParams.get("client_id")).toBeNull();
    expect(tiktokUrl.searchParams.get("scope")).toBe("user.info.basic,video.publish,video.list");
  });

  test("reads an Instagram profile and blocks publish until the live grant is present", async () => {
    const admin = serviceToken("admin");
    const reader = writerToken();
    const publisher = postToken();
    const projectId = await adminProject();
    const marketingScopes = socialConfig().trust.find(
      (entry) => entry.serviceId === "marketing",
    )?.scopes;
    if (!marketingScopes) throw new Error("missing marketing trust");
    await grant(projectId, "marketing", marketingScopes);
    await grant(projectId, "post", POST_SCOPES);
    const created = await send(app, "/api/v1/connections", {
      token: admin,
      body: {
        projectId,
        provider: "instagram",
        authKind: "oauth",
        boundResources: { accountId },
        credentials: { accessToken: igToken },
        scopes: ["instagram_business_basic", "instagram_business_content_publish"],
      },
    });
    expect(created.status).toBe(200);
    const connectionId = String(dataOf(created.json).id);
    const profile = await send(app, "/api/v1/operations", {
      token: reader,
      body: {
        projectId,
        connectionId,
        operation: "instagram.profile",
        payload: {},
      },
    });
    expect(profile.status).toBe(200);
    expect(calls[0]?.url).toBe("https://graph.instagram.com/v22.0/me?fields=user_id,username");
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${igToken}`);
    assertSecretFree(profile.text, [igToken]);
    calls = [];
    const blocked = await send(app, "/api/v1/operations", {
      token: publisher,
      body: {
        projectId,
        connectionId,
        operation: "instagram.publish",
        payload: { caption: "hello", mediaUrl: "https://cdn.example/a.jpg" },
      },
    });
    expect(blocked.status).toBe(403);
    expect(asRecord(asRecord(blocked.json).error).code).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
    deps.config.allowLiveWrites = true;
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      await database.sql`
        update service_grants
        set scopes = ${["operations.execute", "connections.read"]}
        where project_id = ${projectId} and service_id = 'post'
      `;
      return Response.json({ id: "555" });
    };
    const narrowed = await send(app, "/api/v1/operations", {
      token: publisher,
      body: {
        projectId,
        connectionId,
        operation: "instagram.publish",
        payload: { caption: "hello", mediaUrl: "https://8.8.8.8/a.jpg" },
      },
    });
    expect(narrowed.status).toBe(403);
    expect(asRecord(asRecord(narrowed.json).error).code).toBe("insufficient_scope");
    expect(calls).toHaveLength(1);
    calls = [];
    const wrongOwner = await send(app, "/api/v1/operations", {
      token: reader,
      body: {
        projectId,
        connectionId,
        operation: "instagram.publish",
        payload: { caption: "hello", mediaUrl: "https://cdn.example/a.jpg" },
      },
    });
    expect(wrongOwner.status).toBe(403);
    expect(asRecord(asRecord(wrongOwner.json).error).code).toBe("product_owner_denied");
    expect(calls).toHaveLength(0);
    const mismatch = await send(app, "/api/v1/operations", {
      token: serviceToken("marketing"),
      body: {
        projectId,
        connectionId,
        operation: "chatgpt_ads.ad_account",
        payload: {},
      },
    });
    expect(mismatch.status).toBe(403);
    expect(asRecord(asRecord(mismatch.json).error).code).toBe("provider_mismatch");
  });

  test("rejects a private media URL before any provider request", async () => {
    const admin = serviceToken("admin");
    const projectId = await adminProject();
    await grant(projectId, "post", POST_SCOPES);
    deps.config.allowLiveWrites = true;
    const created = await send(app, "/api/v1/connections", {
      token: admin,
      body: {
        projectId,
        provider: "facebook",
        authKind: "oauth",
        boundResources: { accountId: "99887766" },
        credentials: { accessToken: "fb-access-fixture" },
      },
    });
    expect(created.status).toBe(200);
    const connectionId = String(dataOf(created.json).id);
    const rejected = await send(app, "/api/v1/operations", {
      token: postToken(),
      body: {
        projectId,
        connectionId,
        operation: "facebook.publish_feed",
        payload: { message: "hello", link: "https://127.0.0.1/private" },
      },
    });
    expect(rejected.status).toBe(400);
    expect(asRecord(asRecord(rejected.json).error).code).toBe("upstream_host_rejected");
    expect(calls).toHaveLength(0);
    assertSecretFree(rejected.text, ["fb-access-fixture"]);
  });

  test("reads source metrics without putting the token in the query", async () => {
    const token = serviceToken("marketing");
    const projectId = await project(token);
    const created = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "instagram",
        authKind: "oauth",
        boundResources: { accountId },
        credentials: { accessToken: igToken },
        scopes: ["instagram_business_basic"],
      },
    });
    const connectionId = String(dataOf(created.json).id);
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({
        data: [{ name: "impressions", values: [{ value: 3 }] }],
      });
    };
    const insights = await send(app, "/api/v1/operations", {
      token,
      body: {
        projectId,
        connectionId,
        operation: "instagram.media_insights",
        payload: { mediaId: "1789001" },
      },
    });
    expect(insights.status).toBe(200);
    expect(calls[0]?.url).toBe(
      "https://graph.facebook.com/v19.0/1789001/insights?metric=impressions,reach,engagement,likes,comments,shares,saved",
    );
    expect(calls[0]?.url.includes(igToken)).toBe(false);
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${igToken}`);
    expect(JSON.stringify(dataOf(insights.json).body)).not.toContain("engagementRate");
    assertSecretFree(insights.text, [igToken]);
    const linkedin = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "linkedin",
        authKind: "oauth",
        boundResources: { accountId: "urn:li:person:fixture" },
        credentials: { accessToken: "li-access-fixture" },
        scopes: ["w_member_social"],
      },
    });
    calls = [];
    const actions = await send(app, "/api/v1/operations", {
      token,
      body: {
        projectId,
        connectionId: String(dataOf(linkedin.json).id),
        operation: "linkedin.social_actions",
        payload: { shareUrn: "urn:li:share:1" },
      },
    });
    expect(actions.status).toBe(200);
    expect(calls[0]?.url).toBe("https://api.linkedin.com/v2/socialActions/urn%3Ali%3Ashare%3A1");
    expect(calls[0]?.headers.get("x-restli-protocol-version")).toBe("2.0.0");
    expect(calls[0]?.url.includes("li-access-fixture")).toBe(false);
    const youtube = await send(app, "/api/v1/connections", {
      token,
      body: {
        projectId,
        provider: "youtube",
        authKind: "oauth",
        boundResources: { accountId: "channel-1" },
        credentials: { accessToken: "yt-access-fixture" },
        scopes: ["https://www.googleapis.com/auth/youtube.readonly"],
      },
    });
    calls = [];
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({
        items: [
          {
            id: "video1234567",
            snippet: { channelId: "other-channel" },
            status: { privacyStatus: "private", uploadStatus: "processed" },
          },
        ],
      });
    };
    const foreign = await send(app, "/api/v1/operations", {
      token,
      body: {
        projectId,
        connectionId: String(dataOf(youtube.json).id),
        operation: "youtube.upload_status",
        payload: { videoId: "video1234567" },
      },
    });
    expect(foreign.status).toBe(403);
    expect(asRecord(asRecord(foreign.json).error).code).toBe("resource_not_granted");
    expect(calls[0]?.url).toContain("https://www.googleapis.com/youtube/v3/videos?id=video1234567");
    expect(calls[0]?.url.includes("yt-access-fixture")).toBe(false);
  });
});
