import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import {
  ADS_SCOPE,
  parseIntelligenceBindings,
  SEARCH_SCOPE,
} from "../../../src/server/operations/intelligence.js";
import { RETURN_URL, reportIssuer, serviceToken } from "../fixtures.js";
import {
  assertSecretFree,
  dataOf,
  emptySchema,
  makeDeps,
  openSchema,
  send,
  testApp,
} from "../helpers.js";

const schema = "test_market_intelligence";
let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let scope: string;
const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
const logs: Record<string, unknown>[] = [];
const customerId = "1234567890",
  loginCustomerId = "0987654321",
  hostname = "example.com";
let denial: unknown;
const siteUrl = "sc-domain:example.com";
const payload = {
  startDate: "2026-03-01",
  endDate: "2026-03-13",
  expectedHostname: hostname,
  country: "USA",
  query: "Docs",
};
const ads = { customerId, geoTargetId: "2840", languageId: "1000", keywords: ["test"], limit: 1 };
beforeAll(async () => {
  database = await openSchema(schema);
});
beforeEach(async () => {
  denial = undefined;
  calls.length = 0;
  logs.length = 0;
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    log: (e) => logs.push(e),
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token")
        return Response.json({
          scope,
          access_token: "fixture-oauth-access",
          refresh_token: "fixture-oauth-refresh",
          expires_in: 3600,
        });
      calls.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      if (denial)
        return Response.json(
          { error: { message: "private-provider-details", details: [denial] } },
          { status: 403 },
        );
      return Response.json(
        url.includes("/searchAnalytics/")
          ? { rows: [{ keys: ["docs"], clicks: 7 }] }
          : { results: [{ text: "test" }, { text: "another" }], nextPageToken: "do-not-expose" },
      );
    },
  });
  app = testApp(deps);
});
afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});
async function fixture(s: string) {
  scope = s;
  const token = serviceToken("marketing");
  const created = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: "mi-fixture", displayName: "MI" },
  });
  const projectId = String(dataOf(created.json).id);
  const started = await send(app, "/api/v1/connections/oauth/start", {
    token,
    body: { projectId, provider: "google", returnUrl: RETURN_URL, scopes: [s] },
  });
  expect(started.status).toBe(200);
  const data = dataOf(started.json);
  const connectionId = String(data.connectionId);
  const u = new URL(String(data.authorizationUrl));
  expect(u.searchParams.get("include_granted_scopes")).toBe("false");
  const callback = await send(
    app,
    "/api/v1/oauth/google/callback?state=" +
      u.searchParams.get("state") +
      "&code=authorization-test-fixture",
  );
  expect(callback.headers.get("location")).toContain("status=connected");
  const binding =
    s === SEARCH_SCOPE
      ? { projectId, connectionId, siteUrl, hostname }
      : { projectId, connectionId, customerId, loginCustomerId };
  deps.config.intelligenceBindings = parseIntelligenceBindings(JSON.stringify([binding]));
  return async (operation: string, payload: Record<string, unknown>, bearer = token) =>
    send(app, "/api/v1/operations", {
      token: bearer,
      body: { projectId, connectionId, operation, payload },
    });
}
test("Search Console OAuth and read force host and report filters", async () => {
  const run = await fixture(SEARCH_SCOPE);
  expect(
    (await run("search_console.query", { ...payload, expectedHostname: "wrong.com" })).status,
  ).toBe(403);
  expect((await run("search_console.query", { ...payload, siteUrl: "other" })).status).toBe(400);
  expect((await run("search_console.query", { ...payload, endDate: "2026-02-31" })).status).toBe(
    400,
  );
  expect(calls.length).toBe(0);
  const result = await run("search_console.query", payload);
  expect(result.status).toBe(200);
  expect(dataOf(result.json)).toEqual({
    measured: true,
    body: { rows: [{ keys: ["docs"], clicks: 7 }] },
  });
  expect(calls[0]?.url).toBe(
    "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query",
  );
  expect(calls[0]?.body.dimensionFilterGroups).toEqual([
    {
      groupType: "and",
      filters: [
        { dimension: "page", operator: "includingRegex", expression: "^https?://example\\.com/" },
        { dimension: "query", operator: "contains", expression: "Docs" },
        { dimension: "country", operator: "equals", expression: "usa" },
      ],
    },
  ]);
  expect(calls[0]?.headers.has("developer-token")).toBe(false);
});
test("Search includes only the approved www alias for this domain and project", async () => {
  const run = await fixture(SEARCH_SCOPE);
  const search = deps.config.intelligenceBindings?.[0];
  if (!search || !("hostname" in search)) throw new Error("fixture");
  const binding = {
    projectId: search.projectId,
    hostname,
    propertyId: "123",
    aliases: ["www.example.com", "shop.example.com"],
  };
  deps.config.ga4Portfolio = { ownerId: "owner", connectionId: "ga", bindings: [binding] };
  async function filter() {
    expect((await run("search_console.query", payload)).status).toBe(200);
    const groups = calls.at(-1)?.body.dimensionFilterGroups as {
      filters: { expression: string }[];
    }[];
    return new RegExp(groups[0]?.filters[0]?.expression ?? "");
  }
  const both = await filter();
  for (const host of ["example.com", "www.example.com"])
    expect(both.test(`https://${host}/path`)).toBe(true);
  for (const host of [
    "wwwXexample.com",
    "shop.example.com",
    "www.example.com.other",
    "www.www.example.com",
  ])
    expect(both.test(`https://${host}/path`)).toBe(false);
  expect(
    (await run("search_console.query", { ...payload, hostAliases: binding.aliases })).status,
  ).toBe(400);
  search.siteUrl = "https://example.com/";
  expect((await filter()).test("https://www.example.com/")).toBe(false);
  search.siteUrl = siteUrl;
  binding.projectId = "other";
  expect((await filter()).test("https://www.example.com/")).toBe(false);
});
test("Ads v26 uses OAuth without a developer token and stays on fixed read-only endpoints", async () => {
  const run = await fixture(ADS_SCOPE);
  expect(
    (await run("google_ads.keyword_volume", { ...ads, developerToken: "unauthorized" })).status,
  ).toBe(400);
  expect((await run("google_ads.keyword_ideas", { ...ads, customerId: "0000000000" })).status).toBe(
    403,
  );
  expect(
    (await run("google_ads.keyword_ideas", { ...ads, keywords: ["x".repeat(81)] })).status,
  ).toBe(400);
  expect((await run("google_ads.keyword_ideas", { ...ads, loginCustomerId })).status).toBe(400);
  expect((await run("google_ads.create_campaign_budget", ads)).status).toBe(403);
  expect(calls.length).toBe(0);
  for (const op of ["google_ads.keyword_ideas", "google_ads.keyword_volume"]) {
    const result = await run(op, ads);
    expect(result.status).toBe(200);
    expect(dataOf(result.json)).toEqual({ measured: true, body: { results: [{ text: "test" }] } });
    assertSecretFree(result.text + JSON.stringify(logs), [
      "fixture-oauth-access",
      "fixture-oauth-refresh",
      "do-not-expose",
    ]);
    const call = calls.at(-1);
    expect(call?.url).toBe(
      "https://googleads.googleapis.com/v26/customers/" +
        customerId +
        ":" +
        (op.endsWith("ideas") ? "generateKeywordIdeas" : "generateKeywordHistoricalMetrics"),
    );
    expect(call?.headers.has("developer-token")).toBe(false);
    expect(call?.headers.has("authorization")).toBe(true);
    expect(call?.headers.get("login-customer-id")).toBe(loginCustomerId);
    expect(call?.body.language).toBe("languageConstants/1000");
    expect(call?.body.geoTargetConstants).toEqual(["geoTargetConstants/2840"]);
  }
});
test("A GA4-only consent cannot read Search Console, and missing bindings fail closed", async () => {
  const run = await fixture("https://www.googleapis.com/auth/analytics.readonly");
  const b = deps.config.intelligenceBindings?.[0];
  if (!b) throw Error("missing fixture");
  deps.config.intelligenceBindings = [
    { projectId: b.projectId, connectionId: b.connectionId, siteUrl, hostname },
  ];
  expect((await run("search_console.query", payload)).status).toBe(403);
  deps.config.intelligenceBindings = [];
  expect((await run("search_console.query", payload)).status).toBe(403);
  expect(calls.length).toBe(0);
});
test("Bindings reject wrong resources, ambiguous and mixed profiles", () => {
  const base = { projectId: "abc", connectionId: "123", siteUrl, hostname };
  for (const body of [
    [{ ...base, siteUrl: "sc-domain:wrong.com" }],
    [base, base],
    [base, { projectId: "abc2", connectionId: "123", customerId }],
    [{ ...base, extra: true }],
  ])
    expect(() => parseIntelligenceBindings(JSON.stringify(body))).toThrow("invalid configuration");
});

test("Ads maps Cloud project access denials without exposing Google errors", async () => {
  const run = await fixture(ADS_SCOPE);
  for (const [code, expected] of [
    ["CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION", "google_ads_basic_keyword_research_required"],
    ["DEVELOPER_TOKEN_NOT_APPROVED", "google_ads_basic_keyword_research_required"],
    ["SERVICE_ACCESS_DENIED", "google_ads_basic_keyword_research_required"],
    ["USER_PERMISSION_DENIED", "upstream_forbidden"],
    ["SERVICE_DISABLED", "google_ads_api_disabled"],
  ]) {
    denial =
      code === "SERVICE_DISABLED"
        ? { reason: code }
        : { errors: [{ errorCode: { authorizationError: code } }] };
    const r = await run("google_ads.keyword_volume", ads);
    expect(r.status).toBe(403);
    expect(JSON.parse(r.text).error.code).toBe(expected);
    assertSecretFree(r.text + JSON.stringify(logs), [
      "private-provider-details",
      "fixture-oauth-access",
    ]);
  }
});
test("Search Console errors are never mapped to Ads permissions", async () => {
  const run = await fixture(SEARCH_SCOPE);
  denial = { reason: "SERVICE_DISABLED" };
  const r = await run("search_console.query", payload);
  expect(r.status).toBe(403);
  expect(JSON.parse(r.text).error.code).toBe("upstream_forbidden");
});

test("secondary issuer only reads bound reports and follows grant revocation", async () => {
  const run = await fixture(SEARCH_SCOPE);
  const extra = reportIssuer(deps.config);
  const token = serviceToken("marketing", extra);
  const op = "search_console.query";
  expect((await run(op, payload, token)).status).toBe(200);
  expect((await run(op, payload)).status).toBe(200);
  expect((await run(op, { ...payload, expectedHostname: "other.example" }, token)).status).toBe(
    403,
  );
  expect(
    (await run(op, payload, serviceToken("marketing", { ...extra, actor: "staff" }))).status,
  ).toBe(403);
  expect((await run(op, payload, serviceToken("marketing", { ...extra, scopes: [] }))).status).toBe(
    403,
  );
  expect(
    (
      await run(
        op,
        payload,
        serviceToken("marketing", { ...extra, scopes: ["operations.execute", "projects.read"] }),
      )
    ).status,
  ).toBe(403);
  expect((await run(op, payload, serviceToken("post", extra))).status).toBe(401);
  expect(
    (
      await run(
        op,
        payload,
        serviceToken("marketing", { issuer: extra.issuer, scopes: extra.scopes }),
      )
    ).status,
  ).toBe(401);
  expect((await run(op, payload, serviceToken("marketing", { secret: extra.secret }))).status).toBe(
    401,
  );
  for (const other of [
    "ga4.discover_portfolio",
    "ga4.create_property",
    "google_ads.keyword_volume",
    "google_ads.list_accessible_customers",
    "x.publish_tweet",
    "search_console.query.extra",
    "unknown",
  ]) {
    expect((await run(other, {}, token)).status).toBe(403);
  }
  for (const path of ["operations", "control/overview", "connections", "projects"]) {
    expect((await send(app, `/api/v1/${path}`, { token })).status).toBe(403);
  }
  for (const path of [
    "grants",
    "connections/oauth/start",
    "connections/any/forward",
    "connections/any/refresh",
    "actions/check",
  ]) {
    expect((await send(app, `/api/v1/${path}`, { token, body: {} })).status).toBe(403);
  }
  await database.sql`delete from service_grants where service_id='marketing'`;
  expect((await run(op, payload, token)).status).toBe(403);
  expect((await run(op, payload)).status).toBe(403);
  expect(calls).toHaveLength(2);
}, 20000);
