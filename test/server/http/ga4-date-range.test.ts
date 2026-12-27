import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { serviceToken } from "../fixtures.js";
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

const schema = "test_ga4_dates";
const propertyId = "987654321";
const accessToken = "ga4-date-access-fixture";
const refreshToken = "ga4-date-refresh-fixture";
const clientSecret = "ga4-date-secret-fixture";
const secrets = [accessToken, refreshToken, clientSecret];

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: Array<{ url: string; method: string; body: string }> = [];

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  calls = [];
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    log: () => undefined,
    fetchImpl: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
      });
      return Response.json({ rows: [] });
    },
  });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

function codeOf(payload: unknown): string {
  return String(asRecord(asRecord(payload).error).code);
}

async function ga4Connection(
  hostFilter?: string,
): Promise<{ token: string; projectId: string; id: string }> {
  const token = serviceToken("marketing");
  const created = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: `tenant-${crypto.randomUUID()}`, displayName: "GA4 dates" },
  });
  expect(created.status).toBe(200);
  const projectId = String(dataOf(created.json).id);
  const connection = await send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider: "ga4",
      authKind: "authorized_user",
      boundResources: {
        propertyId,
        accountId: "100",
        ...(hostFilter ? { hostFilter } : {}),
      },
      credentials: { clientId: "ga4-client", clientSecret, refreshToken, accessToken },
    },
  });
  expect(connection.status).toBe(200);
  assertSecretFree(connection.text, secrets);
  return { token, projectId, id: String(dataOf(connection.json).id) };
}

function operate(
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

function providerBody(): Record<string, unknown> {
  const call = calls[0];
  if (!call) throw new Error("missing provider call");
  return JSON.parse(call.body) as Record<string, unknown>;
}

describe("ga4.run_report date ranges", () => {
  test("combines the granted hostname with an exact manual campaign", async () => {
    const bound = await ga4Connection("meadow.example");
    calls = [];
    const report = await operate(bound.token, bound.projectId, bound.id, "ga4.run_report", {
      metrics: ["sessions"],
      campaign: "november",
      expectedHostname: "meadow.example",
      dateRanges: [{ startDate: "2026-11-06", endDate: "2026-12-05" }],
    });
    expect(report.status).toBe(200);
    expect(providerBody().dateRanges).toEqual([{ startDate: "2026-11-06", endDate: "2026-12-05" }]);
    expect(providerBody().dimensionFilter).toEqual({
      andGroup: {
        expressions: [
          {
            filter: {
              fieldName: "hostName",
              stringFilter: { value: "meadow.example", matchType: "EXACT" },
            },
          },
          {
            filter: {
              fieldName: "sessionManualCampaignName",
              stringFilter: { value: "november", matchType: "EXACT", caseSensitive: true },
            },
          },
        ],
      },
    });
  });

  test("rejects campaign filters without a granted hostname or with an invalid campaign", async () => {
    const open = await ga4Connection();
    const bound = await ga4Connection("meadow.example");
    calls = [];
    for (const [connection, campaign] of [
      [open, "november"],
      [bound, "invalid campaign"],
    ] as const) {
      const response = await operate(
        connection.token,
        connection.projectId,
        connection.id,
        "ga4.run_report",
        {
          metrics: ["sessions"],
          campaign,
        },
      );
      expect(response.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  test("rejects a campaign when the caller's expected host differs from the connection grant", async () => {
    const bound = await ga4Connection("meadow.example");
    calls = [];
    const response = await operate(bound.token, bound.projectId, bound.id, "ga4.run_report", {
      metrics: ["sessions"],
      campaign: "november",
      expectedHostname: "orchard.example",
      dateRanges: [{ startDate: "2026-11-06", endDate: "2026-12-05" }],
    });
    expect(response.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test("rejects invalid campaign dates before a provider request", async () => {
    const bound = await ga4Connection("meadow.example");
    calls = [];
    for (const [startDate, endDate] of [
      ["2026-02-30", "2026-03-02"],
      ["2026-12-06", "2026-12-05"],
      ["2026-01-01", "2026-04-03"],
    ]) {
      const result = await operate(bound.token, bound.projectId, bound.id, "ga4.run_report", {
        metrics: ["sessions"],
        campaign: "november",
        expectedHostname: "meadow.example",
        dateRanges: [{ startDate, endDate }],
      });
      expect(result.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  test("rejects campaign reports without a date range", async () => {
    const bound = await ga4Connection("meadow.example");
    calls = [];
    const result = await operate(bound.token, bound.projectId, bound.id, "ga4.run_report", {
      metrics: ["sessions"],
      campaign: "november",
      expectedHostname: "meadow.example",
    });
    expect(result.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("scopes portfolio reports to hostname even for minute ranges", async () => {
    const bound = await ga4Connection("meadow.example");
    calls = [];
    const report = await operate(bound.token, bound.projectId, bound.id, "ga4.run_report", {
      metrics: ["sessions"],
      portfolioView: "analytics_v1",
      minutes: ["202612210000", "202612212359"],
      dateRanges: [{ startDate: "2026-12-21", endDate: "2026-12-21" }],
    });
    expect(report.status).toBe(200);
    expect(JSON.stringify(calls)).toContain("dateHourMinute");
    expect(JSON.stringify(calls)).toContain("202612211230");
    expect(JSON.stringify(calls)).toContain("meadow.example");
  });
  test("sends each accepted range and keeps an omitted range unlabeled", async () => {
    const bound = await ga4Connection("meadow.example");
    for (const [startDate, endDate] of [
      ["7daysAgo", "yesterday"],
      ["28daysAgo", "yesterday"],
    ] as const) {
      calls = [];
      const report = await operate(bound.token, bound.projectId, bound.id, "ga4.run_report", {
        metrics: ["activeUsers", "sessions", "screenPageViews"],
        dateRanges: [{ startDate, endDate }],
      });
      expect(report.status).toBe(200);
      assertSecretFree(report.text, secrets);
      expect(dataOf(report.json).body).toEqual({ rows: [] });
      expect(JSON.stringify(dataOf(report.json))).not.toContain(startDate);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe("POST");
      expect(calls[0]?.url).toBe(
        `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`,
      );
      expect(providerBody()).toEqual({
        metrics: [{ name: "activeUsers" }, { name: "sessions" }, { name: "screenPageViews" }],
        dimensions: [],
        dateRanges: [{ startDate, endDate }],
        dimensionFilter: {
          filter: {
            fieldName: "hostName",
            stringFilter: { value: "meadow.example", matchType: "EXACT" },
          },
        },
      });
    }

    calls = [];
    const omitted = await operate(bound.token, bound.projectId, bound.id, "ga4.run_report", {
      metrics: ["activeUsers"],
      dimensions: ["hostName"],
    });
    expect(omitted.status).toBe(200);
    expect(calls).toHaveLength(1);
    const omittedBody = providerBody();
    expect(omittedBody).not.toHaveProperty("dateRanges");
    expect(JSON.stringify(omittedBody)).not.toContain("7daysAgo");
    expect(JSON.stringify(omittedBody)).not.toContain("28daysAgo");
    expect(JSON.stringify(omittedBody)).not.toContain("yesterday");
    expect(omittedBody.dimensionFilter).toEqual({
      filter: {
        fieldName: "hostName",
        stringFilter: { value: "meadow.example", matchType: "EXACT" },
      },
    });
    expect(JSON.stringify(dataOf(omitted.json))).not.toContain("7d");
    expect(JSON.stringify(dataOf(omitted.json))).not.toContain("28d");

    const open = await ga4Connection();
    calls = [];
    const unbound = await operate(open.token, open.projectId, open.id, "ga4.run_report", {
      metrics: ["sessions"],
      dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
    });
    expect(unbound.status).toBe(200);
    expect(providerBody()).toEqual({
      metrics: [{ name: "sessions" }],
      dimensions: [],
      dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
    });
    expect(providerBody()).not.toHaveProperty("dimensionFilter");
  });

  test("rejects invalid ranges before any provider request", async () => {
    const bound = await ga4Connection("meadow.example");
    const rejected: Record<string, unknown>[] = [
      { metrics: ["activeUsers"], dateRanges: [{ startDate: "today", endDate: "today" }] },
      { metrics: ["activeUsers"], dateRanges: [{ startDate: "7daysAgo", endDate: "today" }] },
      {
        metrics: ["activeUsers"],
        dateRanges: [{ startDate: "2026-10-01", endDate: "2026-10-10" }],
      },
      {
        metrics: ["activeUsers"],
        dateRanges: [
          { startDate: "7daysAgo", endDate: "yesterday" },
          { startDate: "28daysAgo", endDate: "yesterday" },
        ],
      },
      {
        metrics: ["activeUsers"],
        dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday", extra: true }],
      },
      { metrics: ["activeUsers"], dateRanges: [] },
      { metrics: ["activeUsers"], dateRanges: "7daysAgo" },
      { metrics: ["activeUsers"], dateRanges: [{ startDate: "7daysAgo" }] },
      {
        metrics: ["activeUsers"],
        dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
        hostFilter: "other.example",
      },
      {
        propertyId: "1",
        metrics: ["activeUsers"],
        dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
      },
    ];
    for (const payload of rejected) {
      calls = [];
      const result = await operate(
        bound.token,
        bound.projectId,
        bound.id,
        "ga4.run_report",
        payload,
      );
      expect(calls).toHaveLength(0);
      if (payload.propertyId === "1") {
        expect(result.status).toBe(403);
        expect(codeOf(result.json)).toBe("resource_not_granted");
      } else {
        expect(result.status).toBe(400);
        expect(codeOf(result.json)).toBe("invalid_payload");
      }
      assertSecretFree(result.text, secrets);
    }

    calls = [];
    const realtime = await operate(
      bound.token,
      bound.projectId,
      bound.id,
      "ga4.run_realtime_report",
      {
        metrics: ["activeUsers"],
        dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
      },
    );
    expect(realtime.status).toBe(400);
    expect(codeOf(realtime.json)).toBe("invalid_payload");
    expect(calls).toHaveLength(0);

    for (const operation of ["ga4.run_funnel_report", "ga4.run_conversions_report"] as const) {
      calls = [];
      const result = await operate(bound.token, bound.projectId, bound.id, operation, {
        metrics: ["activeUsers"],
        dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
      });
      expect(result.status).toBe(400);
      expect(codeOf(result.json)).toBe("invalid_payload");
      expect(calls).toHaveLength(0);
    }

    calls = [];
    const plainRealtime = await operate(
      bound.token,
      bound.projectId,
      bound.id,
      "ga4.run_realtime_report",
      { metrics: ["activeUsers"] },
    );
    expect(plainRealtime.status).toBe(200);
    expect(calls[0]?.url).toContain(":runRealtimeReport");
    expect(providerBody()).not.toHaveProperty("dateRanges");
    expect(providerBody().dimensionFilter).toEqual({
      filter: {
        fieldName: "hostName",
        stringFilter: { value: "meadow.example", matchType: "EXACT" },
      },
    });
  });
});
