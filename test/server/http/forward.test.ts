import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "../../../src/server/db/client.js";
import { insertGrant, insertProject } from "../../../src/server/db/repo.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { refreshDue } from "../../../src/server/worker.js";
import { serviceToken, testConfig } from "../fixtures.js";
import { dataOf, emptySchema, makeDeps, openSchema, send, testApp } from "../helpers.js";

const SCHEMA = "test_forward";
const TOKEN = "synthetic-access-token";
const SCOPES = [
  "connections.write",
  "connections.revoke",
  "operations.execute",
  "operations.execute:publish",
];
const ACCOUNT: Record<string, string> = {
  x: "101",
  linkedin: "urn:li:person:abc",
  instagram: "102",
  threads: "103",
  youtube: "channel-1",
  pinterest: "104",
};
let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let project: string;
let sent: Array<{ url: string; init: RequestInit; headers: Headers }>;
let provider: (url: string) => Response | Promise<Response>;

beforeAll(async () => {
  database = await openSchema(SCHEMA);
});
afterAll(() => database.sql.end({ timeout: 1 }));

beforeEach(async () => {
  await emptySchema(database, SCHEMA);
  sent = [];
  provider = () => Response.json({ data: { id: "7" } }, { status: 201 });
  const config = testConfig({ allowLiveWrites: true });
  for (const entry of config.trust) entry.scopes = [...entry.scopes, ...SCOPES, "control.read"];
  deps = makeDeps(database, {
    config,
    fetchImpl: async (url, init) => {
      sent.push({ url: String(url), init: init ?? {}, headers: new Headers(init?.headers) });
      return provider(String(url));
    },
  });
  app = testApp(deps);
  const row = await insertProject(database, {
    sourceService: "post",
    sourceTenant: "alpha",
    displayName: "Alpha",
  });
  project = row.id;
  for (const serviceId of ["post", "kit"])
    await insertGrant(database, { serviceId, projectId: project, scopes: SCOPES });
});

const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
async function connect(name: string, extra: Record<string, unknown> = {}) {
  const key = name === "exa" || name === "firecrawl";
  const created = await send(app, "/api/v1/connections", {
    token: serviceToken("post", { scopes: SCOPES }),
    body: {
      projectId: project,
      provider: name,
      authKind: key ? "api_key" : "oauth",
      credentials: key ? { apiKey: TOKEN } : { accessToken: TOKEN, refreshToken: "synthetic-r1" },
      ...(key ? {} : { boundResources: { accountId: ACCOUNT[name] }, tokenExpiresAt: later(60) }),
      ...extra,
    },
  });
  if (created.status !== 200) throw new Error(created.text);
  return dataOf(created.json).id as string;
}
const forward = async (
  id: string,
  url: string,
  init: {
    method?: string;
    body?: string | FormData;
    headers?: Record<string, string>;
    as?: "post" | "kit";
    scopes?: string[];
  } = {},
) =>
  app.handle(
    new Request(`http://127.0.0.1/api/v1/connections/${id}/forward`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${serviceToken(init.as ?? "post", { scopes: init.scopes ?? SCOPES })}`,
        "x-connect-url": url,
        "x-connect-method": init.method ?? "GET",
        ...init.headers,
      },
      body: init.body,
    }),
  );
const code = async (response: Response) =>
  ((await response.json()) as { error: { code: string } }).error.code;

test("adds the credential and returns the provider's own answer", async () => {
  const id = await connect("x");
  provider = () =>
    Response.json(
      { data: { id: "7" } },
      { status: 201, headers: { "x-rate-limit-remaining": "3", "set-cookie": "a=b" } },
    );
  const answer = await forward(id, "https://api.x.com/2/tweets", {
    method: "POST",
    body: '{"text":"Fixture"}',
    headers: { "content-type": "application/json", cookie: "secret=1" },
  });
  expect(answer.status).toBe(201);
  expect(answer.headers.get("x-connect-forwarded")).toBe("1");
  expect(answer.headers.get("x-rate-limit-remaining")).toBe("3");
  expect(answer.headers.get("set-cookie")).toBeNull();
  expect(await answer.json()).toEqual({ data: { id: "7" } });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(sent[0]?.headers.get("cookie")).toBeNull();
  expect(sent[0]?.headers.get("x-connect-url")).toBeNull();
  expect(Buffer.from(sent[0]?.init.body as Uint8Array).toString()).toBe('{"text":"Fixture"}');
  const rows = await database.sql`SELECT action, classification FROM audit_events`;
  expect(rows).toContainEqual({ action: "operation.execute", classification: "x.publish_tweet" });
});

test("passes multipart bytes and provider errors through", async () => {
  const id = await connect("x");
  provider = () => Response.json({ title: "Too Many Requests" }, { status: 429 });
  const form = new FormData();
  form.append("media", new Blob([new Uint8Array([0, 255, 128, 7])]), "a.bin");
  const answer = await forward(id, "https://api.x.com/2/media/upload", {
    method: "POST",
    body: form,
  });
  expect(answer.status).toBe(429);
  expect(answer.headers.get("x-connect-forwarded")).toBe("1");
  expect(sent[0]?.headers.get("content-type")).toStartWith("multipart/form-data; boundary=");
  expect(
    Buffer.from(sent[0]?.init.body as Uint8Array).includes(Buffer.from([0, 255, 128, 7])),
  ).toBe(true);
});

test("the overview calls a moved account working after its first accepted request", async () => {
  const id = await connect("threads", { sourceService: "post", tokenExpiresAt: later(60 * 24) });
  const token = serviceToken("admin", { scopes: ["control.read"], actor: "owner-1" });
  const state = async () => {
    const answer = await send(app, "/api/v1/control/overview", { token, method: "GET" });
    return (dataOf(answer.json) as { connections: Array<Record<string, unknown>> }).connections[0];
  };
  const url = "https://graph.threads.net/v1.0/me";
  provider = () => new Response("no", { status: 401 });
  await forward(id, url);
  expect(await state()).toMatchObject({ state: "needs_attention", ownedBy: "post" });
  provider = () => Response.json({ id: "103" });
  await forward(id, url);
  expect(await state()).toMatchObject({
    state: "working",
    problems: [],
    revoke: "Disconnect the account in post",
  });
});

test("reaches only the API of the connected provider", async () => {
  const x = await connect("x");
  const instagram = await connect("instagram");
  const pinterest = await connect("pinterest");
  const refused: Array<[string, string]> = [
    [x, "https://evil.example/2/tweets"],
    [x, "http://api.x.com/2/tweets"],
    [x, "https://api.x.com:8443/2/tweets"],
    [x, "https://user@api.x.com/2/tweets"],
    [x, "https://api.x.com/2/oauth2/token"],
    [x, "https://api.x.com/2/tweets/../oauth2/token"],
    [x, "https://api.x.com/2/tweets/%2e%2e%2foauth2/token"],
    [x, "https://graph.instagram.com/me"],
    [instagram, "https://graph.instagram.com/refresh_access_token"],
    [instagram, "https://graph.facebook.com/me/accounts?fields=id,access_token"],
    [instagram, "https://graph.instagram.com/me?access_token=other"],
    [pinterest, "https://api.pinterest.com/v5/oauth/token"],
    [pinterest, "https://api.pinterest.com/v5/ad_accounts"],
  ];
  for (const [id, url] of refused) {
    const answer = await forward(id, url);
    expect([url, answer.status, await code(answer)]).toEqual([url, 403, "upstream_host_rejected"]);
  }
  expect(sent).toHaveLength(0);
});

test("only the publishing service may write, and only while writes are on", async () => {
  const id = await connect("threads");
  const url = "https://graph.threads.net/v1.0/103/threads";
  const write = { method: "POST", body: "text=a" };
  expect(await code(await forward(id, url, { ...write, as: "kit" }))).toBe("product_owner_denied");
  expect(await code(await forward(id, url, { ...write, scopes: ["operations.execute"] }))).toBe(
    "insufficient_scope",
  );
  deps.config.allowLiveWrites = false;
  expect(await code(await forward(id, url, write))).toBe("policy_write_disabled");
  expect(sent).toHaveLength(0);
  expect((await forward(id, url)).status).toBe(201);
  await database.sql`DELETE FROM service_grants WHERE service_id = 'post'`;
  expect((await forward(id, url)).status).toBe(403);
  expect(sent).toHaveLength(1);
});

test("removes the credential from an answer that repeats it", async () => {
  const id = await connect("linkedin");
  provider = () =>
    new Response(`{"echo":"${TOKEN}"}`, { headers: { location: `https://a.example/${TOKEN}` } });
  const answer = await forward(id, "https://api.linkedin.com/v2/userinfo");
  expect(await answer.text()).toBe('{"echo":"[removed]"}');
  expect(answer.headers.get("location")).toBeNull();
});

test("tells a lost answer from a refusal and never sends twice", async () => {
  const id = await connect("x");
  provider = () => Promise.reject(new TypeError("reset"));
  const lost = await forward(id, "https://api.x.com/2/tweets", { method: "POST", body: "{}" });
  expect(lost.status).toBe(502);
  expect(lost.headers.get("x-connect-forwarded")).toBeNull();
  provider = () => new Response(null, { status: 302, headers: { location: "https://a.example" } });
  expect((await forward(id, "https://api.x.com/2/users/me")).status).toBe(502);
  expect(sent).toHaveLength(2);
});

test("renews a moved token before use and keeps the new one", async () => {
  const id = await connect("x", { tokenExpiresAt: later(2) });
  provider = (url) =>
    url.includes("oauth2/token")
      ? Response.json({
          access_token: "synthetic-a2",
          refresh_token: "synthetic-r2",
          expires_in: 7200,
        })
      : Response.json({ data: {} });
  expect((await forward(id, "https://api.x.com/2/users/me")).status).toBe(200);
  expect((await forward(id, "https://api.x.com/2/users/me")).status).toBe(200);
  expect(sent.map((item) => new URL(item.url).pathname)).toEqual([
    "/2/oauth2/token",
    "/2/users/me",
    "/2/users/me",
  ]);
  expect(sent[2]?.headers.get("authorization")).toBe("Bearer synthetic-a2");
});

test("publishes a Pin and keeps the renewal key when Pinterest does not send a new one", async () => {
  deps.config.appCredentials.pinterest = { clientId: "p-app", clientSecret: "synthetic-s" };
  const id = await connect("pinterest", { tokenExpiresAt: later(2) });
  provider = (url) =>
    url.endsWith("/oauth/token")
      ? Response.json({ access_token: "synthetic-p2", expires_in: 120 })
      : Response.json({ id: "7" }, { status: 201 });
  const pins = "https://api.pinterest.com/v5/pins";
  for (let turn = 0; turn < 2; turn += 1)
    expect((await forward(id, pins, { method: "POST", body: "{}" })).status).toBe(201);
  const renewals = sent.filter((item) => item.url.endsWith("/oauth/token"));
  expect(renewals).toHaveLength(2);
  for (const item of renewals) {
    expect(item.headers.get("authorization")).toMatch(/^Basic /);
    expect(new URLSearchParams(String(item.init.body)).get("refresh_token")).toBe("synthetic-r1");
    expect(String(item.init.body)).not.toContain("synthetic-s");
  }
  expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer synthetic-p2");
});

test("does not renew a token that has time left, and the background job renews the rest", async () => {
  await connect("threads", { tokenExpiresAt: later(60 * 24 * 20) });
  const soon = await connect("instagram", { tokenExpiresAt: later(3) });
  provider = () => Response.json({ access_token: "synthetic-i2", expires_in: 5_000_000 });
  expect(await refreshDue(deps)).toBe(1);
  expect(sent.map((item) => new URL(item.url).host)).toEqual(["graph.instagram.com"]);
  const [row] = await database.sql`SELECT token_expires_at FROM connections WHERE id = ${soon}`;
  expect(new Date(row?.token_expires_at).getTime()).toBeGreaterThan(Date.now() + 1e9);
});

test("a key goes in the header of its service, without a publishing right", async () => {
  const id = await connect("exa");
  const answer = await forward(id, "https://api.exa.ai/search", {
    method: "POST",
    body: '{"query":"a"}',
    as: "kit",
    scopes: ["operations.execute"],
  });
  expect(answer.status).toBe(201);
  expect(sent[0]?.headers.get("x-api-key")).toBe(TOKEN);
  expect(sent[0]?.headers.get("authorization")).toBeNull();
});

test("a bad expiry is refused", async () => {
  await expect(connect("x", { tokenExpiresAt: "soon" })).rejects.toThrow("invalid_payload");
});

test("revoking X also ends the access at X, and a failure there still deletes the token", async () => {
  for (const [status, expected] of [
    [200, "revoked"],
    [500, "failed"],
  ] as const) {
    const id = await connect("x");
    provider = () => Response.json({}, { status });
    const token = serviceToken("post", { scopes: SCOPES });
    const answer = await send(app, `/api/v1/connections/${id}/revoke`, { token, body: {} });
    expect(dataOf(answer.json).providerRevocation).toBe(expected);
    expect(answer.text).not.toContain(TOKEN);
    expect(new URL(sent.at(-1)?.url ?? "").pathname).toBe("/2/oauth2/revoke");
    expect(await code(await forward(id, "https://api.x.com/2/users/me"))).toBe(
      "connection_revoked",
    );
  }
});
