import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { REST_PROVIDERS } from "../../../src/server/operations/rest.js";
import { RETURN_URL, serviceToken, testConfig } from "../fixtures.js";
import { dataOf, emptySchema, makeDeps, openSchema, send, testApp } from "../helpers.js";

const schema = "test_providers";
const KEY = "synthetic-provider-key";
let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: { url: URL; method: string; headers: Headers; body: string }[] = [];
let answer: (url: URL) => Response | Promise<Response>;
let projectId = "";
let token = "";

beforeAll(async () => {
  database = await openSchema(schema);
});
afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});
beforeEach(async () => {
  await emptySchema(database, schema);
  calls = [];
  answer = () => Response.json({ id: "1" });
  const config = testConfig({ allowLiveWrites: true });
  const post = config.trust.find((item) => item.serviceId === "post");
  if (!post) throw new Error("missing trust");
  post.scopes = [
    "projects.write",
    "connections.read",
    "connections.write",
    "oauth.start",
    "operations.execute",
    "operations.execute:publish",
    "operations.execute:write",
  ];
  const client = { clientId: "client", clientSecret: "client-secret" };
  config.appCredentials = { instagram: client, threads: client, facebook: client };
  deps = makeDeps(database, {
    config,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
      });
      return answer(url);
    },
  });
  app = testApp(deps);
  token = serviceToken("post", { scopes: post.scopes });
  const made = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: "tenant", displayName: "Garden" },
  });
  projectId = String(dataOf(made.json).id);
});

async function connect(provider: string, boundResources: Record<string, string> = {}) {
  return send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider,
      authKind: "api_key",
      credentials: { apiKey: KEY },
      boundResources,
    },
  });
}

const run = (connectionId: string, operation: string, payload: Record<string, unknown> = {}) =>
  send(app, "/api/v1/operations", {
    token,
    body: { projectId, connectionId, operation, payload },
  });

const BOUND: Record<string, string> = {
  github: "octo/garden",
  cloudflare: "0123456789abcdef0123456789abcdef",
  hostinger: "garden.example",
};

test("every key-based provider answers its free check on a fixed host", async () => {
  for (const [provider, item] of Object.entries(REST_PROVIDERS)) {
    const bound = BOUND[provider];
    const made = await connect(provider, bound ? { resource: bound } : {});
    expect(made.status).toBe(200);
    if (!item.check) continue;
    calls = [];
    const result = await run(String(dataOf(made.json).id), item.check);
    expect(result.status).toBe(200);
    expect(result.text).not.toContain(KEY);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.origin).toBe(item.origin);
    expect([...(calls[0]?.headers.values() ?? [])].join(" ")).toContain(KEY);
  }
});

test("a repository, zone or domain must be named and cannot be changed by the input", async () => {
  for (const provider of Object.keys(BOUND)) {
    expect((await connect(provider)).status).toBe(400);
    expect((await connect(provider, { resource: "../x" })).status).toBe(400);
  }
  const id = String(dataOf((await connect("github", { resource: "octo/garden" })).json).id);
  expect((await run(id, "github.repository.read", { resource: "octo/other" })).status).toBe(400);
  expect((await run(id, "github.checks.list", { sha: "main/../../x" })).status).toBe(400);
  expect((await run(id, "exa.search", { query: "x" })).status).toBe(404);
  expect(calls).toHaveLength(0);
});

test("writes and paid calls need their scope and the live switch", async () => {
  const github = String(dataOf((await connect("github", { resource: "octo/garden" })).json).id);
  const openai = String(dataOf((await connect("openai")).json).id);
  const issue = { title: "Water the plants" };
  const model = { model: "example", input: "Hi", maxOutputTokens: 16 };
  deps.config.allowLiveWrites = false;
  expect((await run(github, "github.issue.create", issue)).status).toBe(403);
  expect((await run(openai, "openai.response.create", model)).status).toBe(403);
  expect(calls).toHaveLength(0);
  deps.config.allowLiveWrites = true;
  answer = () => Response.json({ number: 5 }, { status: 201 });
  expect((await run(github, "github.issue.create", issue)).status).toBe(200);
  expect(calls[0]?.method).toBe("POST");
  const narrow = serviceToken("post", { scopes: ["operations.execute"] });
  const denied = await send(app, "/api/v1/operations", {
    token: narrow,
    body: {
      projectId,
      connectionId: github,
      operation: "github.issue.create",
      payload: issue,
    },
  });
  expect(denied.status).toBe(403);
  expect(calls).toHaveLength(1);
});

test("Bluesky checks the account and links the address by bytes", async () => {
  const id = String(dataOf((await connect("bluesky", { accountId: "garden.example" })).json).id);
  let handle = "garden.example";
  answer = (url) =>
    url.pathname.endsWith("createSession")
      ? Response.json({ accessJwt: "session", did: "did:plc:garden", handle })
      : Response.json({ uri: "at://did:plc:garden/app.bsky.feed.post/1" });
  const posted = await run(id, "bluesky.publish", { text: "Сад 🌿", link: "https://a.example/" });
  expect(posted.status).toBe(200);
  const { record } = JSON.parse(calls[1]?.body ?? "{}");
  const { byteStart, byteEnd } = record.facets[0].index;
  expect(Buffer.from(record.text).subarray(byteStart, byteEnd).toString()).toBe(
    "https://a.example/",
  );
  handle = "other.example";
  calls = [];
  expect((await run(id, "bluesky.publish", { text: "Hi" })).status).toBe(403);
  expect(calls).toHaveLength(1);
});

test("LinkedIn posts for a company page through the versioned API", async () => {
  const made = await send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider: "linkedin",
      authKind: "oauth",
      credentials: { accessToken: KEY },
      boundResources: { accountId: "urn:li:organization:42" },
    },
  });
  answer = () => new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:7" } });
  const posted = await run(String(dataOf(made.json).id), "linkedin.ugc_post", { text: "Hello" });
  expect(posted.status).toBe(200);
  expect(posted.text).toContain("urn:li:share:7");
  expect(calls[0]?.url.pathname).toBe("/rest/posts");
  expect(calls[0]?.headers.get("linkedin-version")).toMatch(/^20\d{4}$/);
  expect(JSON.parse(calls[0]?.body ?? "{}").author).toBe("urn:li:organization:42");
});

test("Threads waits for the image before it publishes", async () => {
  const made = await send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider: "threads",
      authKind: "oauth",
      credentials: { accessToken: KEY },
      boundResources: { accountId: "77" },
    },
  });
  deps.mediaLookup = async () => [{ address: "93.184.215.14", family: 4 }];
  let checks = 0;
  answer = (url) => {
    if (!url.searchParams.has("fields")) return Response.json({ id: "9" });
    checks += 1;
    return Response.json({ status: checks < 3 ? "IN_PROGRESS" : "FINISHED" });
  };
  const posted = await run(String(dataOf(made.json).id), "threads.publish", {
    text: "Hello",
    mediaUrl: "https://images.example/a.png",
  });
  expect(posted.status).toBe(200);
  expect(checks).toBe(3);
  expect(calls.at(-1)?.url.pathname).toEndWith("/threads_publish");
});

test("Meta sign-in ends with a token that can be renewed", async () => {
  const cases = [
    ["instagram", "graph.instagram.com", "ig_exchange_token"],
    ["threads", "graph.threads.net", "th_exchange_token"],
    ["facebook", "graph.facebook.com", "fb_exchange_token"],
  ] as const;
  for (const [provider, host, grant] of cases) {
    calls = [];
    answer = (url) =>
      Response.json({
        access_token: url.pathname.endsWith("/77") ? "page-token" : "long-token",
        expires_in: url.search ? 5_000_000 : 3600,
      });
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider, returnUrl: RETURN_URL, boundResources: { accountId: "77" } },
    });
    expect(started.status).toBe(200);
    const state = new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state");
    const back = await send(
      app,
      `/api/v1/oauth/${provider}/callback?state=${state}&code=code-1234`,
    );
    expect(back.status).toBe(302);
    const change = calls.find((item) => item.url.searchParams.get("grant_type") === grant);
    expect(change?.url.host).toBe(host);
    if (provider === "facebook") expect(calls.at(-1)?.url.pathname).toEndWith("/77");
    const renewed = await send(
      app,
      `/api/v1/connections/${dataOf(started.json).connectionId}/refresh`,
      { method: "POST", token },
    );
    expect(renewed.status).toBe(200);
    expect(calls.at(-1)?.url.host).toBe(host);
  }
});
